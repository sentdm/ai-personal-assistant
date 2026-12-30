import "server-only";
import { eq, sql } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Tx } from "@/lib/db/client";
import { agents } from "@/lib/db/schema";
import { enqueueStop } from "@/lib/jobs/queue";
import type { SentClient } from "@/lib/sent/client";
import type { Instance } from "@/lib/sent/schemas";
import type { McpConnection } from "./auth";

/** How long a stopped stranger's turn could still be running (L1 verified stop doesn't cancel turns). */
export const STRANGER_COOLDOWN_MS = 5 * 60 * 1000;
/** Exact non-ended states verified in L4 (2026-12-26). Querying these skips historical ended rows. */
export const OPEN_INSTANCE_STATES = ["pending", "active", "waiting"] as const;

const PAGE_SIZE = 200;
const MAX_PAGES = 20;

export type OwnerCheck =
  | { ok: true; instanceId: string }
  | {
      ok: false;
      reason:
        | "not_linked"
        | "list_failed"
        /** Too many open instances to page through within the check budget. */
        | "list_too_long"
        | "owner_not_open"
        | "other_contact";
    };

/**
 * Record the post-stranger 5-minute cooldown durably in Postgres. Never shortens an existing
 * cooldown if events or retries arrive out of order.
 */
export async function recordStrangerCooldown(
  tx: Tx,
  connectionId: string,
  now: Date,
): Promise<void> {
  const until = new Date(now.getTime() + STRANGER_COOLDOWN_MS);
  await tx
    .update(agents)
    .set({
      strangerCooldownUntil: sql`greatest(coalesce(${agents.strangerCooldownUntil}, '-infinity'::timestamptz), ${until.toISOString()}::timestamptz)`,
    })
    .where(eq(agents.id, connectionId));
}

/**
 * Whether only the owner can be behind this tool call.
 *
 * Sent never says who is texting, so this queries Sent's open instance states (`pending`,
 * `active`, `waiting`) in parallel and reads the durable post-stranger cooldown from Postgres.
 * It passes only when exactly one open instance exists, it belongs to the owner, and no
 * post-stranger cooldown is active. Any failure or timeout fails closed.
 *
 * It trusts the open-state lists to be complete. If Sent left a stranger's conversation out,
 * this would pass, which is why we need Sent's written answer before real users join.
 */
export async function checkOwner(
  app: App,
  connection: McpConnection,
): Promise<OwnerCheck> {
  const { ownerContactId } = connection;
  if (!ownerContactId) return { ok: false, reason: "not_linked" };

  const [instances, cooldown] = await Promise.all([
    listOpenInstances(app, connection),
    readCooldown(app, connection.connectionId),
  ]);
  if (typeof instances === "string") return { ok: false, reason: instances };
  if (cooldown === "failed") return { ok: false, reason: "list_failed" };
  if (cooldown === "missing") return { ok: false, reason: "not_linked" };

  const openOthers = instances.filter((i) => i.contact_id !== ownerContactId);
  if (openOthers.length > 0) {
    // The webhook handler normally does this first. Here it covers a late or lost webhook.
    const now = app.now();
    await app.db.system(async (tx) => {
      await recordStrangerCooldown(tx, connection.connectionId, now);
      for (const { id } of openOthers)
        await enqueueStop(tx, connection, id, now, { again: true });
    });
    return { ok: false, reason: "other_contact" };
  }

  // Written as "not before now" so an exact-boundary or invalid timestamp still refuses.
  if (cooldown && !(cooldown.getTime() < app.now().getTime()))
    return { ok: false, reason: "other_contact" };

  const [only] = instances;
  return only && instances.length === 1
    ? { ok: true, instanceId: only.id }
    : { ok: false, reason: "owner_not_open" };
}

async function readCooldown(
  app: App,
  connectionId: string,
): Promise<Date | null | "missing" | "failed"> {
  try {
    const [row] = await app.db.system((tx) =>
      tx
        .select({ strangerCooldownUntil: agents.strangerCooldownUntil })
        .from(agents)
        .where(eq(agents.id, connectionId))
        .limit(1),
    );
    return row ? row.strangerCooldownUntil : "missing";
  } catch {
    return "failed";
  }
}

async function listOpenInstances(
  app: App,
  { accountId, agentId }: McpConnection,
): Promise<Instance[] | "list_failed" | "list_too_long"> {
  const sent = await app.sentFor(accountId).catch(() => undefined);
  if (!sent) return "list_failed";
  // Starts here, so a slow database doesn't use up the time Sent gets to answer.
  const signal = AbortSignal.timeout(app.limits.ownerCheckMs);
  const results = await Promise.all(
    OPEN_INSTANCE_STATES.map((state) =>
      listInstancesInState(sent, agentId, state, signal),
    ),
  );
  if (results.some((r) => r === "list_too_long")) return "list_too_long";
  if (results.some((r) => typeof r === "string")) return "list_failed";

  // Deduplicate by ID in case an instance transitions between open states mid-query.
  const open = new Map<string, Instance>();
  for (const group of results) {
    if (typeof group === "string") return group;
    for (const item of group) {
      if (item.state !== "ended") open.set(item.id, item);
    }
  }
  return [...open.values()];
}

async function listInstancesInState(
  sent: SentClient,
  agentId: string,
  state: (typeof OPEN_INSTANCE_STATES)[number],
  signal: AbortSignal,
): Promise<Instance[] | "list_failed" | "list_too_long"> {
  const instances: Instance[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    try {
      const { items, next_cursor } = await sent.instances.list(
        agentId,
        { limit: PAGE_SIZE, cursor, state },
        { signal },
      );
      instances.push(...items);
      if (!next_cursor) return instances;
      if (next_cursor === cursor) return "list_failed";
      cursor = next_cursor;
    } catch {
      return page > 0 && signal.aborted ? "list_too_long" : "list_failed";
    }
  }
  return "list_too_long";
}
