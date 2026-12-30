import "server-only";
import { eq, sql } from "drizzle-orm";
import type { App } from "@/lib/app";
import { callsSince } from "@/lib/calls";
import type { Tx } from "@/lib/db/client";
import { agents } from "@/lib/db/schema";
import { enqueueSorting } from "@/lib/jobs/queue";
import type { Instance, VoiceCall } from "@/lib/sent/schemas";
import type { McpConnection } from "./auth";

/** How long a stopped stranger's turn could still be running (L1 verified stop doesn't cancel turns). */
export const STRANGER_COOLDOWN_MS = 5 * 60 * 1000;

export type OwnerCheck =
  | {
      ok: true;
      instanceId: string;
      /** What Sent says about recent phone calls. The caller has to check them. */
      calls: VoiceCall[];
    }
  | {
      ok: false;
      reason: "not_linked" | "read_failed" | "owner_not_open" | "other_contact";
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
 * Sent never says who is texting. So this passes only when Sent counts exactly one open
 * conversation, the owner's saved one is still open, and no stranger was here in the last five
 * minutes. A conversation that ended never opens again, so the one it counts is the owner's.
 * Anything else, a failure or a timeout refuses.
 *
 * It trusts Sent's count. Both reads were current right after every change we made on
 * 2026-12-30, but all those conversations were opened through the API, not by a text.
 */
export async function checkOwner(
  app: App,
  connection: McpConnection,
): Promise<OwnerCheck> {
  const { ownerContactId, ownerInstanceId } = connection;
  if (!ownerContactId || !ownerInstanceId)
    return { ok: false, reason: "not_linked" };

  const [sent, cooldown] = await Promise.all([
    readConversations(app, connection, ownerInstanceId),
    readCooldown(app, connection.connectionId),
  ]);
  if (cooldown === "missing") return { ok: false, reason: "not_linked" };
  if (!sent || cooldown === "failed")
    return { ok: false, reason: "read_failed" };

  const { open, owner } = sent;
  const ownerOpen =
    owner.state !== "ended" && owner.contact_id === ownerContactId;
  if (open !== 1 || !ownerOpen) {
    // The webhook handler normally does this first. Here it covers a late or lost webhook.
    const now = app.now();
    await app.db.system(async (tx) => {
      if (open > 1)
        await recordStrangerCooldown(tx, connection.connectionId, now);
      if (open > 0) await enqueueSorting(tx, connection, now);
    });
    return { ok: false, reason: open > 1 ? "other_contact" : "owner_not_open" };
  }

  // Written as "not before now" so an exact-boundary or invalid timestamp still refuses.
  if (cooldown && !(cooldown.getTime() < app.now().getTime()))
    return { ok: false, reason: "other_contact" };
  return { ok: true, instanceId: ownerInstanceId, calls: sent.calls };
}

/** How many conversations are open, the owner's, and recent calls. Undefined if any is unreadable. */
async function readConversations(
  app: App,
  { accountId, agentId }: McpConnection,
  ownerInstanceId: string,
): Promise<{ open: number; owner: Instance; calls: VoiceCall[] } | undefined> {
  try {
    const sent = await app.sentFor(accountId);
    // Starts here, so a slow database doesn't use up the time Sent gets to answer.
    const signal = AbortSignal.timeout(app.limits.ownerCheckMs);
    const from = callsSince(app.now()).toISOString();
    const [{ instances }, owner, { calls, pagination }] = await Promise.all([
      sent.agents.get(agentId, { signal }),
      sent.instances.get(agentId, ownerInstanceId, { signal }),
      sent.voiceCalls.list({ page: 1, page_size: 100, from }, { signal }),
    ]);
    // Counted this way, a state we don't know is open.
    return instances && !pagination?.has_more
      ? { open: instances.total - instances.ended, owner, calls }
      : undefined;
  } catch {
    return undefined;
  }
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
