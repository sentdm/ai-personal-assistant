import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, notInArray } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Database } from "@/lib/db/client";
import { agentReleases, agentRollouts, agents } from "@/lib/db/schema";
import type { AgentDefinition } from "@/lib/sent/types";

const hashDefinition = (def: AgentDefinition) =>
  createHash("sha256").update(JSON.stringify(def)).digest("hex").slice(0, 24);

export async function createAgentRelease(
  db: Database,
  input: {
    versionTag: string;
    definition: AgentDefinition;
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
      .select({ id: agents.id, sentAgentId: agents.sentAgentId })
      .from(agents)
      .where(where)
      .orderBy(asc(agents.createdAt));
    return options.stage === "canary"
      ? query.limit(Math.max(0, release.canaryCount - doneIds.length))
      : query;
  });

  const targetDef = release.definition as AgentDefinition;
  const upgraded: string[] = [];
  const failed: string[] = [];

  for (const target of candidates) {
    try {
      const current = await app.sent.agents.get(target.sentAgentId);
      const currentBasics = current.basics as
        AgentDefinition["basics"] | undefined;
      const previousDefinition: AgentDefinition = {
        basics: {
          ...currentBasics,
          goal: currentBasics?.goal ?? null,
        },
        ...(Array.isArray(current.skills)
          ? { skills: current.skills as AgentDefinition["skills"] }
          : {}),
      };
      const previousVersion = current.version?.number ?? null;

      await app.sent.agents.updateDraft(
        target.sentAgentId,
        { ...targetDef, label: release.versionTag },
        {
          idempotencyKey: `rel-draft-${releaseId.slice(0, 8)}-${target.id.slice(0, 8)}`,
        },
      );
      const readiness = await app.sent.agents.getReadiness(target.sentAgentId);
      if (!readiness.ready) throw new Error("Agent draft not ready.");
      const deployed = await app.sent.agents.deploy(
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
            previousDefinition,
            previousVersion,
            newVersion: deployed.version?.number ?? null,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [agentRollouts.releaseId, agentRollouts.agentId],
            set: {
              status: "upgraded",
              previousDefinition,
              previousVersion,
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
      const previous = (row.previousDefinition ?? {}) as AgentDefinition;
      await app.sent.agents.updateDraft(
        row.sentAgentId,
        { ...previous, label: `rollback-${releaseId.slice(0, 8)}` },
        {
          idempotencyKey: `rb-draft-${releaseId.slice(0, 8)}-${row.agentId.slice(0, 8)}`,
        },
      );
      await app.sent.agents.deploy(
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
