import "server-only";
/**
 * Give agents that already run a new goal, skills, models and tools, a few at a time.
 *
 * Signup reads config/agent-v1 once for each agent, so an agent keeps what it started with until
 * a release reaches it. All of it goes into one draft and one deploy, so an agent never runs half
 * a release. An operator runs this with `npm run agents:upgrade`, after the server that offers the
 * tools is deployed. It can stop at any point: the next run carries on.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, ne, notInArray } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Database } from "@/lib/db/client";
import { agentReleases, agentRollouts, agents } from "@/lib/db/schema";
import type { SentClient } from "@/lib/sent/client";
import { shortReason } from "@/lib/sent/errors";
import type { AgentConfig } from "@/lib/sent/schemas";
import type { AgentDefinition } from "@/lib/sent/types";
import { TOOLS } from "@/lib/tools";
import {
  holds,
  loadAgentDefinition,
  sameList,
  skillTexts,
  tidy,
} from "./agent-definition";
import { answersCalls, turnOffCalls, turnOnCalls } from "./voice";

/** Everything a release sets. A rollback restores exactly these. */
export interface ReleaseDefinition extends Pick<AgentDefinition, "models"> {
  basics: NonNullable<AgentDefinition["basics"]>;
  skills: NonNullable<AgentDefinition["skills"]>;
  /** What the agent may call on our MCP server. */
  tools: string[];
  /** Whether its number takes phone calls. Left out in releases from before calls existed. */
  calls?: boolean;
}

type Upgrader = Pick<App, "db" | "sentFor" | "now">;

/** A reason of our own, safe to store and print. */
class UpgradeError extends Error {
  override readonly name = "UpgradeError";
}

const reasonOf = (error: unknown) =>
  error instanceof UpgradeError ? error.message : shortReason(error);

const newKey = () => ({ idempotencyKey: `upgrade-${randomUUID()}` });

const target = {
  id: agents.id,
  accountId: agents.sentAccountId,
  sentAgentId: agents.sentAgentId,
};

// Releases ---------------------------------------------------------------

/**
 * What this checkout gives an agent, for the tools the deployed server offers. Those depend on
 * the server's settings, so ask Sent what one agent sees and not this machine.
 */
export async function currentRelease(
  app: Upgrader,
): Promise<ReleaseDefinition | undefined> {
  const [first] = await app.db.system((tx) =>
    tx
      .select(target)
      .from(agents)
      .where(eq(agents.status, "active"))
      .orderBy(asc(agents.createdAt))
      .limit(1),
  );
  if (!first) return undefined;
  const sent = await app.sentFor(first.accountId);
  const { serverId } = await readRunning(sent, first.sentAgentId);
  const tools = await offeredTools(sent, first.sentAgentId, serverId);
  const unknown = tools.filter((name) => !TOOLS.has(name));
  if (unknown.length > 0)
    throw new Error(
      `The server offers ${unknown.join(", ")}, which this checkout doesn't have. Use the version that is deployed.`,
    );
  const definition = loadAgentDefinition(new Set(tools));
  return { ...definition, tools, calls: Boolean(definition.models?.voice) };
}

/** Save a release under its tag. The same tag and contents give the same release again. */
export async function createAgentRelease(
  db: Database,
  {
    versionTag,
    definition,
  }: { versionTag: string; definition: ReleaseDefinition },
): Promise<{ id: string }> {
  const definitionHash = createHash("sha256")
    .update(JSON.stringify(definition))
    .digest("hex")
    .slice(0, 24);
  return db.system(async (tx) => {
    await tx
      .insert(agentReleases)
      .values({ versionTag, definitionHash, definition })
      .onConflictDoNothing({ target: agentReleases.versionTag });
    const [row] = await tx
      .select({ id: agentReleases.id, hash: agentReleases.definitionHash })
      .from(agentReleases)
      .where(eq(agentReleases.versionTag, versionTag));
    if (row!.hash !== definitionHash)
      throw new Error(
        `${versionTag} was released with other contents. Choose a new tag.`,
      );
    return { id: row!.id };
  });
}

export async function findRelease(
  db: Database,
  versionTag: string,
): Promise<{ id: string } | undefined> {
  const [row] = await db.system((tx) =>
    tx
      .select({ id: agentReleases.id })
      .from(agentReleases)
      .where(eq(agentReleases.versionTag, versionTag)),
  );
  return row;
}

/** How many agents run this release, and how many there are. */
export async function countUpgraded(
  db: Database,
  releaseId: string | undefined,
): Promise<{ upgraded: number; agents: number }> {
  return db.system(async (tx) => ({
    agents: await tx.$count(agents, eq(agents.status, "active")),
    upgraded: releaseId
      ? await tx.$count(
          agentRollouts,
          and(
            eq(agentRollouts.releaseId, releaseId),
            eq(agentRollouts.status, "upgraded"),
          ),
        )
      : 0,
  }));
}

// Rolling out ------------------------------------------------------------

export interface RolloutResult {
  done: string[];
  /** Left as they were, or partly prepared in a draft that doesn't run. */
  failed: { agentId: string; why: string }[];
}

/**
 * Bring agents to a release, oldest first. With `canary`, stop once that many run it. An agent
 * that isn't live is left alone, because deploying would also resume it. Run it again later.
 */
export async function rolloutRelease(
  app: Upgrader,
  releaseId: string,
  { canary }: { canary?: number } = {},
): Promise<RolloutResult> {
  const { release, upgraded } = await app.db.system(async (tx) => {
    const [release] = await tx
      .select()
      .from(agentReleases)
      .where(eq(agentReleases.id, releaseId));
    const upgraded = await tx
      .select({ id: agentRollouts.agentId })
      .from(agentRollouts)
      .where(
        and(
          eq(agentRollouts.releaseId, releaseId),
          eq(agentRollouts.status, "upgraded"),
        ),
      );
    return { release, upgraded: upgraded.map((r) => r.id) };
  });
  if (!release) throw new Error("There is no such release.");
  if (release.status === "rolled_back")
    throw new Error("This release was rolled back. Make a new one.");

  const left = await app.db.system((tx) => {
    const rows = tx
      .select(target)
      .from(agents)
      .where(and(eq(agents.status, "active"), notInArray(agents.id, upgraded)))
      .orderBy(asc(agents.createdAt));
    return canary === undefined
      ? rows
      : rows.limit(Math.max(0, canary - upgraded.length));
  });

  const wanted = release.definition as ReleaseDefinition;
  const result: RolloutResult = { done: [], failed: [] };
  for (const agent of left) {
    // Somebody may have started a rollback in the meantime.
    if (await isRolledBack(app, releaseId)) break;
    const save = (set: Partial<typeof agentRollouts.$inferInsert>) =>
      saveRollout(app, releaseId, agent.id, set);
    try {
      const sent = await app.sentFor(agent.accountId);
      const running = await readRunning(sent, agent.sentAgentId);
      await saveSnapshot(app, releaseId, agent.id, running);
      const newVersion = await bringTo(sent, running, wanted, {
        label: release.versionTag,
      });
      await save({ status: "upgraded", newVersion, lastError: null });
      result.done.push(agent.id);
    } catch (error) {
      const why = reasonOf(error);
      await save({ status: "failed", lastError: why });
      result.failed.push({ agentId: agent.id, why });
    }
  }
  await setStatus(
    app,
    releaseId,
    canary === undefined && result.failed.length === 0
      ? "completed"
      : "rolling",
  );
  return result;
}

/**
 * Give every agent this release reached what it ran before. Tools that the server no longer
 * offers stay gone. If some fail, run it again.
 */
export async function rollbackRelease(
  app: Upgrader,
  releaseId: string,
): Promise<RolloutResult> {
  // First, so a rollout that is still going stops.
  await setStatus(app, releaseId, "rolled_back");
  const rows = await app.db.system((tx) =>
    tx
      .select({ ...target, previous: agentRollouts.previousDefinition })
      .from(agentRollouts)
      .innerJoin(agents, eq(agents.id, agentRollouts.agentId))
      .where(
        and(
          eq(agentRollouts.releaseId, releaseId),
          // One that failed may still have deployed, if only the answer was lost.
          inArray(agentRollouts.status, ["pending", "upgraded", "failed"]),
          isNotNull(agentRollouts.previousDefinition),
          eq(agents.status, "active"),
        ),
      ),
  );
  const result: RolloutResult = { done: [], failed: [] };
  for (const { previous, ...agent } of rows) {
    try {
      const sent = await app.sentFor(agent.accountId);
      const running = await readRunning(sent, agent.sentAgentId);
      await bringTo(sent, running, previous as ReleaseDefinition, {
        label: `rollback-${releaseId.slice(0, 8)}`,
        onlyOffered: true,
      });
      await saveRollout(app, releaseId, agent.id, { status: "rolled_back" });
      result.done.push(agent.id);
    } catch (error) {
      result.failed.push({ agentId: agent.id, why: reasonOf(error) });
    }
  }
  return result;
}

// One agent --------------------------------------------------------------

/** Make one agent run this, unless it does already. Returns the version that runs. */
async function bringTo(
  sent: SentClient,
  running: Running,
  release: ReleaseDefinition,
  { label, onlyOffered = false }: { label: string; onlyOffered?: boolean },
): Promise<number> {
  const { agents: api } = sent;
  const { agentId } = running;
  const offered = await offeredTools(sent, agentId, running.serverId);
  const wanted = onlyOffered
    ? { ...release, tools: release.tools.filter((t) => offered.includes(t)) }
    : release;
  if (!onlyOffered && !sameList(offered, wanted.tools))
    throw new UpgradeError("Sent lists other tools than the release has.");
  // An earlier try may have deployed without us hearing of it.
  const version =
    differences(running.config, wanted).length === 0
      ? running.version
      : await deployTo(sent, running, wanted, label);
  // After the deploy, so the first call already gets the new instructions.
  if (wanted.calls === undefined || wanted.calls === running.calls)
    return version;
  if (!wanted.calls) await turnOffCalls(sent);
  else await turnOnCalls(sent, agentId);
  return (await api.get(agentId)).version?.number ?? version;
}

async function deployTo(
  { agents: api }: SentClient,
  { agentId, serverId }: Running,
  wanted: ReleaseDefinition,
  label: string,
): Promise<number> {
  const { basics, skills, models, tools } = wanted;
  await api.updateDraft(
    agentId,
    {
      ...{ basics, skills, models },
      connected_mcp_servers: [{ server_id: serverId, tools }],
      label,
    },
    newKey(),
  );
  const wrong = differences(await api.getDraft(agentId), wanted);
  if (wrong.length > 0)
    throw new UpgradeError(`The draft has the wrong ${wrong.join(", ")}.`);
  const { ready, errors } = await api.getReadiness(agentId);
  if (!ready)
    throw new UpgradeError(
      `The draft isn't ready: ${JSON.stringify(errors ?? [])}`,
    );
  const { version } = await api.deploy(agentId, { label }, newKey());
  if (!version) throw new UpgradeError("Sent named no new version.");
  return version.number;
}

type Running = Awaited<ReturnType<typeof readRunning>>;

/** What a live agent runs now. GET /v3/agents/{id} leaves out the skills' text. */
async function readRunning(sent: SentClient, agentId: string) {
  const { status, version, connected_mcp_servers } =
    await sent.agents.get(agentId);
  if (status !== "live" || !version)
    throw new UpgradeError(`The agent is ${status}, not live.`);
  const [server, ...others] = connected_mcp_servers ?? [];
  if (!server || others.length > 0)
    throw new UpgradeError("The agent doesn't have exactly one MCP server.");
  return {
    agentId,
    version: version.number,
    serverId: server.server_id,
    config: await sent.agents.getVersion(agentId, version.number),
    calls: await answersCalls(sent),
  };
}

/** Our server's tools as Sent sees them now. It can only grant the ones it has listed. */
async function offeredTools(
  sent: SentClient,
  agentId: string,
  serverId: string,
): Promise<string[]> {
  const { status, tools } = await sent.mcpServers.refresh(
    agentId,
    serverId,
    newKey(),
  );
  if (status !== "connected")
    throw new UpgradeError(`The MCP server is ${status}.`);
  return (tools ?? []).map((t) => t.name).sort();
}

const grantedTools = ({ connected_mcp_servers }: AgentConfig) =>
  (connected_mcp_servers ?? []).flatMap((s) => s.tools ?? []).sort();

/** The sections in which a version or a draft isn't what we want. */
function differences(seen: AgentConfig, wanted: ReleaseDefinition): string[] {
  const { basics, skills, models, tools } = wanted;
  const model = seen.models?.orchestrator;
  return [
    ...(tidy(seen.basics?.goal) === tidy(basics.goal) ? [] : ["goal"]),
    ...(["mode", "decisions"] as const).filter(
      (f) => (seen.basics?.[f] ?? null) !== (basics[f] ?? null),
    ),
    ...(sameList(skillTexts(seen.skills), skillTexts(skills))
      ? []
      : ["skills"]),
    ...(!models?.orchestrator ||
    (model?.model === models.orchestrator.model &&
      model.provider === models.orchestrator.provider)
      ? []
      : ["model"]),
    ...(!models?.voice || holds(seen.models?.voice, models.voice)
      ? []
      : ["voice"]),
    ...(sameList(grantedTools(seen), [...tools].sort()) ? [] : ["tools"]),
  ];
}

// Saving -----------------------------------------------------------------

/**
 * Save what the agent runs before anything changes it. A retry keeps the first snapshot, because
 * by then the agent may already run the release.
 */
async function saveSnapshot(
  app: Upgrader,
  releaseId: string,
  agentId: string,
  { config, version, calls }: Running,
): Promise<void> {
  const [saved] = await app.db.system((tx) =>
    tx
      .select({ previous: agentRollouts.previousDefinition })
      .from(agentRollouts)
      .where(
        and(
          eq(agentRollouts.releaseId, releaseId),
          eq(agentRollouts.agentId, agentId),
        ),
      ),
  );
  if (saved?.previous) return;
  await saveRollout(app, releaseId, agentId, {
    status: "pending",
    previousDefinition: { ...releaseFrom(config), calls },
    previousVersion: version,
  });
}

/** The parts of a version that a release sets, in the form a draft accepts. */
function releaseFrom(config: AgentConfig): ReleaseDefinition {
  const { goal, mode, decisions } = config.basics ?? {};
  const { orchestrator, voice } = config.models ?? {};
  const { provider, model, key_source } = orchestrator ?? {};
  // Sent also reports IDs here, which a draft doesn't take.
  const spoken = Object.entries(voice ?? {}).filter(([field]) =>
    ["provider", "model", "voice", "language", "key_source", "call"].includes(
      field,
    ),
  );
  return {
    // Null clears a field that wasn't set. Leaving it out would keep the release's.
    basics: {
      goal: goal ?? null,
      mode: mode ?? null,
      decisions: decisions ?? null,
    } as ReleaseDefinition["basics"],
    skills: (config.skills ?? []).map((s) => ({
      ...{ id: s.id ?? s.name, name: s.name, markdown: s.markdown },
      ...(s.description && { description: s.description }),
    })),
    ...(provider &&
      model && {
        models: {
          orchestrator: { provider, model, ...(key_source && { key_source }) },
          ...(voice && { voice: Object.fromEntries(spoken) }),
        } as ReleaseDefinition["models"],
      }),
    tools: grantedTools(config),
  };
}

async function saveRollout(
  app: Upgrader,
  releaseId: string,
  agentId: string,
  change: Partial<typeof agentRollouts.$inferInsert>,
): Promise<void> {
  const set = { ...change, updatedAt: app.now() };
  await app.db.system((tx) =>
    tx
      .insert(agentRollouts)
      .values({ releaseId, agentId, ...set })
      .onConflictDoUpdate({
        target: [agentRollouts.releaseId, agentRollouts.agentId],
        set,
      }),
  );
}

async function isRolledBack(
  app: Upgrader,
  releaseId: string,
): Promise<boolean> {
  const [row] = await app.db.system((tx) =>
    tx
      .select({ status: agentReleases.status })
      .from(agentReleases)
      .where(eq(agentReleases.id, releaseId)),
  );
  return row?.status === "rolled_back";
}

/** Rolled back is final. */
async function setStatus(
  app: Upgrader,
  releaseId: string,
  status: (typeof agentReleases.$inferSelect)["status"],
): Promise<void> {
  await app.db.system((tx) =>
    tx
      .update(agentReleases)
      .set({ status, updatedAt: app.now() })
      .where(
        and(
          eq(agentReleases.id, releaseId),
          ne(agentReleases.status, "rolled_back"),
        ),
      ),
  );
}
