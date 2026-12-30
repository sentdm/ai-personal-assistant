import "server-only";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { enqueueAgentCheck } from "@/lib/agent-health";
import type { App } from "@/lib/app";
import { endCall, recordCall } from "@/lib/calls";
import { settleReply } from "@/lib/approvals/settle";
import { consentKeyword, recordOptIn, recordOptOut } from "@/lib/consent";
import type { Tx } from "@/lib/db/client";
import { agents, tenants, users, webhookEvents } from "@/lib/db/schema";
import { enqueueStop } from "@/lib/jobs/queue";
import { recordStrangerCooldown } from "@/lib/mcp/owner-check";
import { enqueueReopen } from "@/lib/owner-conversation";
import { handleSentWebhook } from "@/lib/sent/webhook-handler";
import type { SentEvent } from "@/lib/sent/webhooks";
import { addressesIn, rememberAddresses } from "@/lib/web/provenance";

const uuid = z.uuid();

/** Binds a stored webhook secret to its agent. */
export function webhookSecretFor(connectionId: string): string {
  return `webhook:${connectionId}`;
}

type AgentRow = {
  agent: typeof agents.$inferSelect;
  user: typeof users.$inferSelect;
  active: boolean;
};

/** Receives one agent's events. Each agent has its own address and secret. */
export async function handleAgentWebhook(
  app: App,
  connectionId: string,
  request: Request,
): Promise<Response> {
  const row = uuid.safeParse(connectionId).success
    ? await findAgent(app, connectionId)
    : undefined;
  // The same answer as a bad signature, so this doesn't reveal which addresses exist.
  if (!row)
    return Response.json(
      { error: "invalid_signature" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  const handler = (event: SentEvent, deliveryId: string) =>
    store(app, row, event, deliveryId);
  return handleSentWebhook(request, {
    secrets: [
      app.vault.decrypt(
        row.agent.webhookSecret,
        webhookSecretFor(connectionId),
      ),
    ],
    handlers: { agent: handler, message: handler },
  });
}

async function findAgent(
  app: App,
  connectionId: string,
): Promise<AgentRow | undefined> {
  const [row] = await app.db.system((tx) =>
    tx
      .select({ agent: agents, tenant: tenants, user: users })
      .from(agents)
      .innerJoin(tenants, eq(tenants.id, agents.tenantId))
      .innerJoin(users, eq(users.id, tenants.userId))
      .where(eq(agents.id, connectionId)),
  );
  return (
    row && {
      agent: row.agent,
      user: row.user,
      active: [row.agent, row.tenant, row.user].every(
        (r) => r.status === "active",
      ),
    }
  );
}

const payloadSchema = z.looseObject({
  account_id: z.string(),
  agent_id: z.string().nullish(),
  sent_agent_id: z.string().nullish(),
  instance_id: z.string().nullish(),
  sent_instance_id: z.string().nullish(),
});

const receivedSchema = z.looseObject({
  /** Who sent the text. */
  inbound_number: z.string(),
  text: z.string().nullish(),
});

const activitySchema = z.looseObject({
  contact_id: z.string().nullish(),
  data: z.looseObject({
    kind: z.string().nullish(),
    /** The phone call that started or ended. */
    call_id: z.string().nullish(),
    /** Why a conversation ended. */
    outcome: z.string().nullish(),
    started_at: z.string().nullish(),
  }),
});

const statusSchema = z.looseObject({
  data: z.looseObject({ status: z.string() }),
});

/**
 * Record an event and everything that follows from it in one transaction. Sent repeats a
 * delivery until it gets a 2xx, so a repeat must change nothing.
 */
async function store(
  app: App,
  row: AgentRow,
  event: SentEvent,
  deliveryId: string,
): Promise<void> {
  const { agent } = row;
  const payload = payloadSchema.safeParse(event.payload);
  // The signature is right, but this isn't about our agent. Retrying wouldn't change that.
  if (
    !payload.success ||
    payload.data.account_id !== agent.sentAccountId ||
    (payload.data.sent_agent_id ?? payload.data.agent_id) !== agent.sentAgentId
  )
    return;
  const instanceId = payload.data.sent_instance_id ?? payload.data.instance_id;

  await app.db.tenant(agent.tenantId, async (tx) => {
    const added = await tx
      .insert(webhookEvents)
      .values({
        agentId: agent.id,
        deliveryId,
        event: event.event,
        instanceId,
        receivedAt: app.now(),
      })
      .onConflictDoNothing()
      .returning({ event: webhookEvents.event });
    if (added.length === 0) return;
    if (event.event === "message.received" && instanceId)
      await received(app, tx, row, event, instanceId);
    if (event.event === "agent.activity" && instanceId)
      await activity(app, tx, row, event, instanceId);
    if (event.event === "agent.status" && row.active) {
      const status = statusSchema.safeParse(event.payload);
      // The event doesn't say why an agent was paused, so the job reads that from Sent.
      if (status.success && status.data.data.status !== "live")
        await enqueueAgentCheck(
          tx,
          { connectionId: agent.id, tenantId: agent.tenantId },
          { key: deliveryId, runAt: app.now() },
        );
    }
  });
}

/**
 * A phone call started or ended, or a conversation did. One that ended was a stranger's, or it
 * was the owner's and they need a new one.
 */
async function activity(
  app: App,
  tx: Tx,
  { agent, user, active }: AgentRow,
  event: SentEvent,
  instanceId: string,
): Promise<void> {
  const parsed = activitySchema.safeParse(event.payload);
  const { contact_id, data } = parsed.data ?? {};
  if (!data || !["calling", "call_ended", "ended"].includes(data.kind ?? ""))
    return;
  const now = app.now();
  const { id: connectionId, tenantId, sentAgentId: agentId } = agent;
  const current = instanceId === agent.ownerInstanceId;
  const isOwner = contact_id ? contact_id === agent.ownerContactId : current;
  if (!isOwner) {
    await recordStrangerCooldown(tx, connectionId, now);
    // A caller sends no text, so nothing else would stop them.
    if (data.kind === "calling" && !current)
      await enqueueStop(
        tx,
        { connectionId, tenantId, agentId },
        instanceId,
        now,
      );
    return;
  }
  if (data.kind !== "ended") {
    if (!data.call_id) return;
    const call = { tenantId, instanceId, callId: data.call_id, now };
    const save = data.kind === "calling" ? recordCall : endCall;
    await save(tx, { ...call, timeZone: user.timeZone });
    return;
  }
  if (data.outcome === "opted_out")
    return recordOptOut(tx, agent.tenantId, timeOf(event, app));
  if (!current || !active) return;
  const startedAt = new Date(data.started_at ?? NaN);
  await enqueueReopen(
    tx,
    { connectionId: agent.id, tenantId: agent.tenantId },
    instanceId,
    app.now(),
    Number.isNaN(startedAt.getTime()) ? undefined : startedAt,
  );
}

/** When it happened. A delivery can be hours late. */
function timeOf(event: SentEvent, app: App): Date {
  const at = new Date(event.timestamp);
  return Number.isNaN(at.getTime()) ? app.now() : at;
}

async function received(
  app: App,
  tx: Tx,
  { agent, user, active }: AgentRow,
  event: SentEvent,
  instanceId: string,
): Promise<void> {
  const { inbound_number, text } = receivedSchema.parse(event.payload);
  const now = app.now();
  const { id: connectionId, tenantId, sentAgentId: agentId } = agent;

  if (inbound_number !== user.phone) {
    // Never the saved conversation, whatever the number says: stopping it silences the owner.
    if (instanceId !== agent.ownerInstanceId) {
      await recordStrangerCooldown(tx, connectionId, now);
      await enqueueStop(
        tx,
        { connectionId, tenantId, agentId },
        instanceId,
        now,
      );
    }
    return;
  }
  const keyword = consentKeyword(text ?? "");
  if (keyword === "opt_out")
    return recordOptOut(tx, tenantId, timeOf(event, app));
  if (!active) return;

  // The first text links the owner. A later new instance means theirs was replaced.
  if (agent.linkedAt || instanceId === agent.ownerInstanceId)
    await tx
      .update(agents)
      .set({
        linkedAt: agent.linkedAt ?? now,
        ownerInstanceId: instanceId,
        // Each conversation has its own event log.
        ...(instanceId !== agent.ownerInstanceId && { eventsCursor: null }),
      })
      .where(eq(agents.id, connectionId));
  if (keyword === "opt_in") {
    await recordOptIn(tx, tenantId, timeOf(event, app));
    // Opting out ended their conversation. This finds it, or opens another.
    return enqueueReopen(tx, { connectionId, tenantId }, instanceId, now);
  }
  if (!text) return;
  await rememberAddresses(
    tx,
    { tenantId, instanceId, source: "owner", now },
    addressesIn(text, { typed: true }),
  );
  await settleReply(tx, { connectionId, tenantId, instanceId, text, now });
}
