import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { enqueueAgentCheck } from "@/lib/agent-health";
import type { App } from "@/lib/app";
import { audit } from "@/lib/audit";
import { recordOptOut, smsConsent } from "@/lib/consent";
import { renderContext } from "@/lib/context";
import type { Tx } from "@/lib/db/client";
import { agents, wakes } from "@/lib/db/schema";
import { enqueue, type Job, type JobPayloads } from "@/lib/jobs/queue";
import type { McpConnection } from "@/lib/mcp/auth";
import { emitOpsAlert } from "@/lib/ops/alerts";
import { reopenOwner } from "@/lib/owner-conversation";
import { isRefusal } from "@/lib/sent/errors";
import type { Instance } from "@/lib/sent/schemas";

const CHECK_EVERY_MS = 10_000;
/** Long enough for a turn with a few slow tool calls to end. */
const GIVE_UP_AFTER_MS = 60_000;
/** Sent's clock and ours can differ a little. */
const CLOCK_SKEW_MS = 2_000;
const MAX_ATTEMPTS = 2;
const EVENT_PAGES_PER_CHECK = 10;

type Wake = typeof wakes.$inferSelect;
type WakeJob = Extract<Job, { kind: "send_wake" | "check_wake" }>;
/** One try of one wake. A job that names an older try does nothing. */
type Try = { wakeId: string; attempt: number };
type Owner = Pick<McpConnection, "connectionId" | "tenantId">;

/**
 * Ask for a turn, in the caller's transaction. The agent does the instruction once.
 *
 * A tenant's wakes take turns. The context holds one job at a time, and Sent's log doesn't
 * say which wake a turn belongs to, so two at once couldn't be told apart.
 *
 * queued -> sending -> woken -> messaged, silent or failed
 */
export async function requestWake(
  tx: Tx,
  { connectionId, tenantId }: Owner,
  wake: { instruction: string; reminderId?: string; now: Date },
): Promise<void> {
  const { instruction, reminderId, now } = wake;
  const [row] = await tx
    .insert(wakes)
    .values({ tenantId, instruction, reminderId, createdAt: now })
    .returning({ id: wakes.id });
  const next = { wakeId: row!.id, attempt: 1 };
  await enqueueSend(tx, { connectionId, tenantId }, next, now);
}

function enqueueSend(
  tx: Tx,
  { connectionId, tenantId }: Owner,
  { wakeId, attempt }: Try,
  now: Date,
  /** The wake it had to wait for. Its first job for this try has already run. */
  after?: Try,
): Promise<void> {
  return enqueue(tx, {
    kind: "send_wake",
    tenantId,
    payload: { connectionId, wakeId, attempt },
    runAt: now,
    dedupeKey: `wake:${wakeId}:${attempt}${after ? `:after:${after.wakeId}:${after.attempt}` : ""}`,
  });
}

function enqueueCheck(
  tx: Tx,
  { connectionId, tenantId }: Owner,
  { wakeId, attempt }: Try,
  runAt: Date,
  { until, instanceId }: { until: string; instanceId: string },
): Promise<void> {
  return enqueue(tx, {
    kind: "check_wake",
    tenantId,
    payload: { connectionId, wakeId, attempt, until, instanceId },
    runAt,
    dedupeKey: `check:${wakeId}:${attempt}:${runAt.toISOString()}`,
  });
}

/** Whether a job is still the one that moves this wake on. */
function isDue(
  wake: Wake | undefined,
  kind: WakeJob["kind"],
  attempt: number,
): wake is Wake {
  if (!wake) return false;
  const { status, attempts } = wake;
  if (kind === "check_wake") return status === "woken" && attempts === attempt;
  return (
    (status === "queued" && attempts === attempt - 1) ||
    // An earlier run of the same job stopped before it heard back from Sent.
    (status === "sending" && attempts === attempt)
  );
}

/** Read a wake and hold every change to the tenant's wakes until the transaction ends. */
async function lockWake(tx: Tx, tenantId: string, wakeId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`wakes:${tenantId}`}, 0))`,
  );
  const [wake] = await tx.select().from(wakes).where(eq(wakes.id, wakeId));
  return wake;
}

/** Put the job in the agent's context and ask Sent for a turn. */
export async function sendWake(
  app: App,
  connection: McpConnection,
  { wakeId, attempt }: Try,
): Promise<void> {
  const { tenantId, connectionId, agentId, ownerInstanceId } = connection;
  const job = {
    kind: "send_wake" as const,
    tenantId,
    payload: { connectionId, wakeId, attempt },
  };
  const started = await app.db.tenant(tenantId, async (tx) => {
    const wake = await lockWake(tx, tenantId, wakeId);
    if (!isDue(wake, job.kind, attempt)) return false;
    if (wake.status === "sending") return true;
    const [other] = await tx
      .select({ id: wakes.id })
      .from(wakes)
      .where(inArray(wakes.status, ["sending", "woken"]))
      .limit(1);
    // When that one ends, it queues this one again.
    if (other) return false;
    // Saved before calling Sent, because the turn can start before Sent answers us.
    await tx
      .update(wakes)
      .set({ status: "sending", attempts: attempt, wokenAt: app.now() })
      .where(eq(wakes.id, wakeId));
    return true;
  });
  if (!started) return;
  if (!ownerInstanceId)
    return endWake(app, job, { status: "failed", reason: "not_linked" });

  const context = await renderContext(app, connection);
  const sent = await app.sentFor(connection.accountId);
  const ask = (id: string) =>
    sent.instances.update(
      agentId,
      id,
      { context, wake: true },
      // A lost answer is retried under the same key, so it can't wake the agent twice. If a
      // memory changed in between, the bytes differ and Sent requires a new key.
      { idempotencyKey: `wake-${wakeId}-${attempt}-${hash([id, context])}` },
    );
  let instanceId = ownerInstanceId;
  try {
    let updated = await ask(instanceId);
    // L3 showed PATCH on an ended instance returns 200 with state "ended" and starts no turn.
    if (updated.state === "ended") {
      const reopened = (await stillOptedOut(app, tenantId, updated))
        ? undefined
        : await reopenOwner(app, connection, instanceId);
      if (!reopened)
        return endWake(app, job, { status: "failed", reason: "opted_out" });
      instanceId = reopened;
      updated = await ask(instanceId);
    }
    if (updated.state === "ended")
      return endWake(app, job, { status: "failed", reason: "instance_ended" });
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return endWake(app, job, { status: "failed", reason: error.code });
  }
  await app.db.tenant(tenantId, async (tx) => {
    const wake = await lockWake(tx, tenantId, wakeId);
    if (!isDue(wake, job.kind, attempt)) return;
    await tx.update(wakes).set({ status: "woken" }).where(eq(wakes.id, wakeId));
    const now = app.now().getTime();
    await enqueueCheck(
      tx,
      connection,
      { wakeId, attempt },
      new Date(now + CHECK_EVERY_MS),
      { until: new Date(now + GIVE_UP_AFTER_MS).toISOString(), instanceId },
    );
  });
}

/** Whether opting out ended this conversation, and the owner hasn't opted in again since. */
function stillOptedOut(
  app: App,
  tenantId: string,
  { outcome, ended_at }: Instance,
): Promise<boolean> {
  return app.db.tenant(tenantId, async (tx) => {
    if (outcome !== "opted_out") return false;
    // The webhook normally records this. Here it covers a late or lost one.
    await recordOptOut(tx, tenantId, ended_at ? new Date(ended_at) : app.now());
    return (await smsConsent(tx)) !== "given";
  });
}

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** Read Sent's event log for what the turn did. Try once more if it sent nothing. */
export async function checkWake(
  app: App,
  connection: McpConnection,
  { wakeId, attempt, until, ...woken }: JobPayloads["check_wake"],
): Promise<void> {
  const { tenantId, connectionId } = connection;
  const instanceId = woken.instanceId ?? connection.ownerInstanceId;
  const job = {
    kind: "check_wake" as const,
    tenantId,
    payload: { connectionId, wakeId, attempt },
  };
  const [wake] = await app.db.tenant(tenantId, (tx) =>
    tx.select().from(wakes).where(eq(wakes.id, wakeId)),
  );
  if (!isDue(wake, job.kind, attempt) || !wake.wokenAt) return;
  if (!instanceId)
    return endWake(app, job, { status: "failed", reason: "not_linked" });

  const since = wake.wokenAt.getTime() - CLOCK_SKEW_MS;
  const log = await readEvents(app, connection, instanceId);
  const recent = log.events.filter(
    (e) =>
      e.payload.wake === "context_updated" &&
      Date.parse(e.occurred_at) >= since,
  );
  const counted = await countedTurns(
    app,
    tenantId,
    recent.flatMap((e) => e.payload.turn_id ?? []),
  );
  const events = recent.filter((e) => !counted.has(e.payload.turn_id));
  const messaged = events.find((e) => e.payload.decision === "to_message");
  if (messaged)
    return endWake(app, job, {
      status: "messaged",
      turnId: messaged.payload.turn_id,
    });

  const now = app.now();
  const waiting = now.getTime() < Date.parse(until);
  if (waiting || !log.complete) {
    const next = new Date(now.getTime() + (log.complete ? CHECK_EVERY_MS : 1));
    return app.db.tenant(tenantId, (tx) =>
      enqueueCheck(tx, connection, { wakeId, attempt }, next, {
        ...{ until, instanceId },
      }),
    );
  }

  const last = events.at(-1)?.payload;
  const reason = last?.reason ?? last?.decision ?? "no_turn";
  const turnId = last?.turn_id;
  if (attempt >= MAX_ATTEMPTS) {
    // A paused agent takes a wake and runs no turn. Sent's event about the pause may be lost.
    if (reason === "no_turn")
      await app.db.tenant(tenantId, (tx) =>
        enqueueAgentCheck(tx, connection, { key: wakeId, runAt: now }),
      );
    return endWake(app, job, { status: "silent", reason, turnId });
  }
  await app.db.tenant(tenantId, async (tx) => {
    if (!isDue(await lockWake(tx, tenantId, wakeId), job.kind, attempt)) return;
    await tx
      .update(wakes)
      .set({ status: "queued", reason, turnId })
      .where(eq(wakes.id, wakeId));
    await enqueueSend(tx, connection, { wakeId, attempt: attempt + 1 }, now);
  });
}

/** Turns that already ended an earlier wake, or an earlier try of this one. */
async function countedTurns(
  app: App,
  tenantId: string,
  turnIds: string[],
): Promise<Set<string | null | undefined>> {
  if (turnIds.length === 0) return new Set();
  const rows = await app.db.tenant(tenantId, (tx) =>
    tx
      .select({ turnId: wakes.turnId })
      .from(wakes)
      .where(inArray(wakes.turnId, turnIds)),
  );
  return new Set(rows.map((r) => r.turnId));
}

/**
 * The owner's event log from the page where we last stopped. It lists the oldest first and
 * only grows, so starting over each time would one day never reach the newest events.
 */
async function readEvents(
  app: App,
  { connectionId, accountId, agentId }: McpConnection,
  instanceId: string,
) {
  const sent = await app.sentFor(accountId);
  const here = and(
    eq(agents.id, connectionId),
    eq(agents.ownerInstanceId, instanceId),
  );
  const saveCursor = (eventsCursor: string | null) =>
    app.db.system((tx) => tx.update(agents).set({ eventsCursor }).where(here));

  const [saved] = await app.db.system((tx) =>
    tx.select({ cursor: agents.eventsCursor }).from(agents).where(here),
  );
  const start = saved?.cursor ?? undefined;
  let cursor = start;
  const events = [];
  let complete = false;
  for (let page = 0; page < EVENT_PAGES_PER_CHECK && !complete; page++) {
    const { items, next_cursor } = await sent.instances
      .listEvents(agentId, instanceId, { limit: 500, cursor })
      .catch(async (error: unknown) => {
        // We don't know how long Sent honors a cursor. The retry starts from the beginning.
        if (start && isRefusal(error)) await saveCursor(null);
        throw error;
      });
    events.push(...items);
    if (next_cursor && next_cursor !== cursor) cursor = next_cursor;
    else complete = true;
  }
  if (cursor && cursor !== start) await saveCursor(cursor);
  return { events, complete };
}

/** Record how a wake ended, and let the tenant's next one start. */
export async function endWake(
  app: App,
  job: {
    kind: WakeJob["kind"];
    tenantId: string;
    payload: Try & { connectionId: string };
  },
  end: {
    status: "messaged" | "silent" | "failed";
    turnId?: string | null;
    reason?: string;
  },
): Promise<void> {
  const { kind, tenantId, payload } = job;
  const { connectionId, wakeId, attempt } = payload;
  const now = app.now();
  let ended = false;
  await app.db.tenant(tenantId, async (tx) => {
    if (!isDue(await lockWake(tx, tenantId, wakeId), kind, attempt)) return;
    ended = true;
    await tx.update(wakes).set(end).where(eq(wakes.id, wakeId));
    await audit(tx, {
      tenantId,
      at: now,
      event: "wake",
      outcome: end.status,
      reason: end.reason,
    });
    const [next] = await tx
      .select({ wakeId: wakes.id, attempts: wakes.attempts })
      .from(wakes)
      .where(eq(wakes.status, "queued"))
      .orderBy(asc(wakes.createdAt))
      .limit(1);
    if (next)
      await enqueueSend(
        tx,
        { connectionId, tenantId },
        { wakeId: next.wakeId, attempt: next.attempts + 1 },
        now,
        { wakeId, attempt },
      );
  });
  // Someone who opted out isn't missing a reminder.
  if (end.reason === "opted_out") return;
  if (ended && (end.status === "silent" || end.status === "failed")) {
    emitOpsAlert(app, {
      kind: "silent_reminder",
      tenantId,
      wakeId,
      status: end.status,
      reason: end.reason ?? "unknown",
    });
  }
}
