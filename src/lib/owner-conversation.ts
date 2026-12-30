import "server-only";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { App } from "@/lib/app";
import { audit } from "@/lib/audit";
import { smsConsent } from "@/lib/consent";
import { renderContext } from "@/lib/context";
import type { Tx } from "@/lib/db/client";
import { agents, users } from "@/lib/db/schema";
import { enqueue, enqueueStop } from "@/lib/jobs/queue";
import type { McpConnection } from "@/lib/mcp/auth";
import { recordStrangerCooldown } from "@/lib/mcp/owner-check";
import type { SentClient } from "@/lib/sent/client";
import type { CreatedInstances, Instance } from "@/lib/sent/schemas";
import type { CreateInstancesRequest } from "@/lib/sent/types";

/** A conversation that keeps ending at once is reopened no more often than this. */
const REOPEN_EVERY_MS = 10 * 60_000;
/** The states of an open conversation, seen live on 2026-12-26. Asking for `open` finds nothing. */
const OPEN_STATES = ["pending", "active", "waiting"];

/** What to ask Sent for. Our agent only answers, so this sends no text. */
export async function ownerConversation(
  app: App,
  connection: McpConnection,
): Promise<CreateInstancesRequest> {
  const [user] = await app.db.system((tx) =>
    tx
      .select({ phone: users.phone })
      .from(users)
      .where(eq(users.id, connection.userId)),
  );
  const context = await renderContext(app, connection);
  return { instances: [{ phone_number: user!.phone, context }] };
}

/** The owner as Sent now knows them. It returns a conversation that is already open. */
export function ownerIn({ created, existing }: CreatedInstances) {
  const [owner] = [...created, ...existing];
  if (!owner?.contact_id) throw new Error("Sent named no owner contact.");
  return {
    ownerContactId: owner.contact_id,
    ownerInstanceId: owner.instance_id,
  };
}

/** Queue a new conversation in place of one that ended. */
export function enqueueReopen(
  tx: Tx,
  { connectionId, tenantId }: Pick<McpConnection, "connectionId" | "tenantId">,
  instanceId: string,
  now: Date,
  /** When the one that ended had started. */
  startedAt?: Date,
): Promise<void> {
  const earliest = (startedAt?.getTime() ?? 0) + REOPEN_EVERY_MS;
  return enqueue(tx, {
    kind: "reopen_owner",
    tenantId,
    payload: { connectionId, instanceId },
    runAt: new Date(Math.max(now.getTime(), earliest)),
    dedupeKey: `reopen:${instanceId}`,
    // An opt-in may have run it while the conversation was still open.
    again: true,
  });
}

/**
 * Open a new conversation when Sent ended the owner's. Without one, reminders and results have
 * nowhere to go until the owner texts again. Returns the one to use, or undefined if they
 * opted out.
 */
export async function reopenOwner(
  app: App,
  connection: McpConnection,
  endedId: string,
): Promise<string | undefined> {
  const { tenantId, connectionId, accountId, agentId } = connection;
  // The owner texted first, so they already have a new one.
  if (connection.ownerInstanceId !== endedId)
    return connection.ownerInstanceId ?? undefined;
  if ((await app.db.tenant(tenantId, smsConsent)) === "revoked")
    return undefined;

  const body = await ownerConversation(app, connection);
  const sent = await app.sentFor(accountId);
  const owner = ownerIn(
    await sent.instances.create(agentId, body, {
      // If the answer was lost, the same bytes replay it. Other bytes find the open one.
      idempotencyKey: `reopen-${endedId}-${hash(body)}`,
    }),
  );
  if (owner.ownerInstanceId === endedId) return endedId;
  return app.db.tenant(tenantId, async (tx) => {
    const moved = await tx
      .update(agents)
      // Each conversation has its own event log.
      .set({ ...owner, eventsCursor: null })
      .where(
        and(eq(agents.id, connectionId), eq(agents.ownerInstanceId, endedId)),
      )
      .returning({ id: agents.id });
    if (moved.length > 0) {
      await audit(tx, {
        tenantId,
        at: app.now(),
        event: "reopen_owner",
        outcome: "ok",
        instanceId: owner.ownerInstanceId,
      });
      return owner.ownerInstanceId;
    }
    const [row] = await tx
      .select({ id: agents.ownerInstanceId })
      .from(agents)
      .where(eq(agents.id, connectionId));
    return row?.id ?? undefined;
  });
}

/**
 * List who is connected, stop everyone but the owner, and save the owner's conversation if it
 * isn't the one we know. The owner check queues this when it had to refuse.
 */
export async function sortConversations(
  app: App,
  connection: McpConnection,
): Promise<void> {
  const { connectionId, accountId, agentId } = connection;
  const { ownerContactId, ownerInstanceId } = connection;
  if (!ownerContactId || !ownerInstanceId) return;
  const sent = await app.sentFor(accountId);
  const signal = AbortSignal.timeout(20_000);
  const open = (
    await Promise.all(
      OPEN_STATES.map((state) => everyoneIn(sent, agentId, state, signal)),
    )
  ).flat();
  const strangers = open.filter((i) => i.contact_id !== ownerContactId);
  const theirs = open.find((i) => i.contact_id === ownerContactId);
  const now = app.now();
  await app.db.system(async (tx) => {
    if (strangers.length > 0)
      await recordStrangerCooldown(tx, connectionId, now);
    for (const { id } of strangers)
      await enqueueStop(tx, connection, id, now, { again: true });
    if (theirs && theirs.id !== ownerInstanceId)
      await tx
        .update(agents)
        .set({ ownerInstanceId: theirs.id, eventsCursor: null })
        .where(
          and(
            eq(agents.id, connectionId),
            eq(agents.ownerInstanceId, ownerInstanceId),
          ),
        );
  });
}

async function everyoneIn(
  sent: SentClient,
  agentId: string,
  state: string,
  signal: AbortSignal,
): Promise<Instance[]> {
  const found: Instance[] = [];
  let cursor: string | undefined;
  do {
    const query = { state, cursor, limit: 200 };
    const page = await sent.instances.list(agentId, query, { signal });
    found.push(...page.items);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return found;
}

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
