import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, notInArray } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Database } from "@/lib/db/client";
import { agentReleases, agentRollouts, agents } from "@/lib/db/schema";
import type { SentClient } from "@/lib/sent/client";
import type { AgentDefinition } from "@/lib/sent/types";

/** What a release may change. A rollback restores exactly these sections. */
type ReleaseDefinition = Pick<AgentDefinition, "basics" | "skills">;

const hashDefinition = (def: ReleaseDefinition) =>
  createHash("sha256").update(JSON.stringify(def)).digest("hex").slice(0, 24);

export async function createAgentRelease(
  db: Database,
  input: {
    versionTag: string;
    definition: ReleaseDefinition;
    canaryCount?: number;
  },
): Promise<{ id: string; versionTag: string; definitionHash: string }> {
  const definitionHash = hashDefinition(input.definition);
  const [row] = await db.system((tx) =>
    tx
      .insert(agentReleases)
      .values({
        versionTag: input.versionTag,
        definitionHash,
        definition: input.definition,
        status: "canary",
        canaryCount: input.canaryCount ?? 2,
      })
      .returning({
        id: agentReleases.id,
        versionTag: agentReleases.versionTag,
        definitionHash: agentReleases.definitionHash,
      }),
  );
  return row!;
}

export async function pauseRelease(
  db: Database,
  releaseId: string,
  now: Date = new Date(),
): Promise<void> {
  await db.system((tx) =>
    tx
      .update(agentReleases)
      .set({ status: "paused", updatedAt: now })
      .where(eq(agentReleases.id, releaseId)),
  );
}

export interface RolloutSummary {
  releaseId: string;
  upgraded: string[];
  failed: string[];
  status: string;
}

/**
 * Roll out a release to a canary batch first (`stage: "canary"`) or to all remaining active
 * agents (`stage: "all"`). Refuses if the release is paused or rolled back. Snapshots each
 * agent's prior definition before updating so rollback can restore it cleanly.
 */
export async function rolloutRelease(
  app: App,
  releaseId: string,
  options: { stage: "canary" | "all" },
): Promise<RolloutSummary> {
  const now = app.now();
  const [release] = await app.db.system((tx) =>
    tx.select().from(agentReleases).where(eq(agentReleases.id, releaseId)),
  );
  if (!release) throw new Error("Release not found.");
  if (release.status === "paused" || release.status === "rolled_back")
    throw new Error(`Release is ${release.status}.`);

  const already = await app.db.system((tx) =>
    tx
      .select({ agentId: agentRollouts.agentId })
      .from(agentRollouts)
      .where(
        and(
          eq(agentRollouts.releaseId, releaseId),
          eq(agentRollouts.status, "upgraded"),
        ),
      ),
  );
  const doneIds = already.map((r) => r.agentId);

  const candidates = await app.db.system((tx) => {
    const where =
      doneIds.length > 0
        ? and(eq(agents.status, "active"), notInArray(agents.id, doneIds))
        : eq(agents.status, "active");
    const query = tx
      .select({
        id: agents.id,
        accountId: agents.sentAccountId,
        sentAgentId: agents.sentAgentId,
      })
      .from(agents)
      .where(where)
      .orderBy(asc(agents.createdAt));
    return options.stage === "canary"
      ? query.limit(Math.max(0, release.canaryCount - doneIds.length))
      : query;
  });

  const targetDef = release.definition as ReleaseDefinition;
  const upgraded: string[] = [];
  const failed: string[] = [];

  for (const target of candidates) {
    try {
      const sent = await app.sentFor(target.accountId);
      const previous = await snapshotOnce(app, sent, releaseId, target);

      await sent.agents.updateDraft(
        target.sentAgentId,
        { ...targetDef, label: release.versionTag },
        {
          idempotencyKey: `rel-draft-${releaseId.slice(0, 8)}-${target.id.slice(0, 8)}`,
        },
      );
      const readiness = await sent.agents.getReadiness(target.sentAgentId);
      if (!readiness.ready) throw new Error("Agent draft not ready.");
      const deployed = await sent.agents.deploy(
        target.sentAgentId,
        { label: release.versionTag },
        {
          idempotencyKey: `rel-deploy-${releaseId.slice(0, 8)}-${target.id.slice(0, 8)}`,
        },
      );

      await app.db.system((tx) =>
        tx
          .insert(agentRollouts)
          .values({
            releaseId,
            agentId: target.id,
            status: "upgraded",
            ...previous,
            newVersion: deployed.version?.number ?? null,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [agentRollouts.releaseId, agentRollouts.agentId],
            set: {
              status: "upgraded",
              newVersion: deployed.version?.number ?? null,
              lastError: null,
              updatedAt: now,
            },
          }),
      );
      upgraded.push(target.id);
    } catch (error) {
      const name = error instanceof Error ? error.name : "error";
      await app.db.system((tx) =>
        tx
          .insert(agentRollouts)
          .values({
            releaseId,
            agentId: target.id,
            status: "failed",
            lastError: name,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [agentRollouts.releaseId, agentRollouts.agentId],
            set: { status: "failed", lastError: name, updatedAt: now },
          }),
      );
      failed.push(target.id);
    }
  }

  const nextStatus =
    options.stage === "all" && failed.length === 0 ? "completed" : "rolling";
  await app.db.system((tx) =>
    tx
      .update(agentReleases)
      .set({ status: nextStatus, updatedAt: now })
      .where(eq(agentReleases.id, releaseId)),
  );
  return { releaseId, upgraded, failed, status: nextStatus };
}

/**
 * Save what the agent runs now, before anything changes it. A retry keeps the first snapshot,
 * because by then the agent may already run the release.
 *
 * GET /v3/agents/{id} lists skills without their text, so this reads the deployed version.
 */
async function snapshotOnce(
  app: App,
  sent: SentClient,
  releaseId: string,
  target: { id: string; sentAgentId: string },
): Promise<{ previousDefinition: ReleaseDefinition; previousVersion: number }> {
  const [saved] = await app.db.system((tx) =>
    tx
      .select({
        previousDefinition: agentRollouts.previousDefinition,
        previousVersion: agentRollouts.previousVersion,
      })
      .from(agentRollouts)
      .where(
        and(
          eq(agentRollouts.releaseId, releaseId),
          eq(agentRollouts.agentId, target.id),
        ),
      ),
  );
  if (saved?.previousDefinition && saved.previousVersion !== null)
    return {
      previousDefinition: saved.previousDefinition as ReleaseDefinition,
      previousVersion: saved.previousVersion,
    };

  const { version } = await sent.agents.get(target.sentAgentId);
  if (!version) throw new Error("The agent has no deployed version.");
  const { basics, skills } = await sent.agents.getVersion(
    target.sentAgentId,
    version.number,
  );
  const { goal, mode, decisions } = basics ?? {};
  const previous = {
    previousDefinition: {
      // Null clears a field that wasn't set. Leaving it out would keep the release's.
      basics: {
        goal: goal ?? null,
        mode: mode ?? null,
        decisions: decisions ?? null,
      },
      skills: (skills ?? []).map((s) => ({
        ...{ id: s.id ?? s.name, name: s.name, markdown: s.markdown },
        ...(s.description && { description: s.description }),
      })),
    } as ReleaseDefinition,
    previousVersion: version.number,
  };
  await app.db.system((tx) =>
    tx
      .insert(agentRollouts)
      .values({ releaseId, agentId: target.id, status: "pending", ...previous })
      .onConflictDoUpdate({
        target: [agentRollouts.releaseId, agentRollouts.agentId],
        set: previous,
      }),
  );
  return previous;
}

/** Restore every upgraded agent in `releaseId` back to its saved pre-upgrade definition. */
export async function rollbackRelease(
  app: App,
  releaseId: string,
): Promise<{ rolledBack: string[]; failed: string[] }> {
  const now = app.now();
  const rows = await app.db.system((tx) =>
    tx
      .select({
        agentId: agentRollouts.agentId,
        accountId: agents.sentAccountId,
        sentAgentId: agents.sentAgentId,
        previousDefinition: agentRollouts.previousDefinition,
      })
      .from(agentRollouts)
      .innerJoin(agents, eq(agents.id, agentRollouts.agentId))
      .where(
        and(
          eq(agentRollouts.releaseId, releaseId),
          eq(agentRollouts.status, "upgraded"),
        ),
      ),
  );

  const rolledBack: string[] = [];
  const failed: string[] = [];

  for (const row of rows) {
    try {
      const previous = row.previousDefinition as ReleaseDefinition | null;
      if (!previous) throw new Error("There is no snapshot to go back to.");
      const sent = await app.sentFor(row.accountId);
      await sent.agents.updateDraft(
        row.sentAgentId,
        { ...previous, label: `rollback-${releaseId.slice(0, 8)}` },
        {
          idempotencyKey: `rb-draft-${releaseId.slice(0, 8)}-${row.agentId.slice(0, 8)}`,
        },
      );
      await sent.agents.deploy(
        row.sentAgentId,
        { label: `rollback-${releaseId.slice(0, 8)}` },
        {
          idempotencyKey: `rb-deploy-${releaseId.slice(0, 8)}-${row.agentId.slice(0, 8)}`,
        },
      );
      await app.db.system((tx) =>
        tx
          .update(agentRollouts)
          .set({ status: "rolled_back", updatedAt: now })
          .where(
            and(
              eq(agentRollouts.releaseId, releaseId),
              eq(agentRollouts.agentId, row.agentId),
            ),
          ),
      );
      rolledBack.push(row.agentId);
    } catch {
      failed.push(row.agentId);
    }
  }

  await app.db.system((tx) =>
    tx
      .update(agentReleases)
      .set({ status: "rolled_back", updatedAt: now })
      .where(eq(agentReleases.id, releaseId)),
  );
  return { rolledBack, failed };
}
