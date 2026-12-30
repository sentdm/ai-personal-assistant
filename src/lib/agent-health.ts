import "server-only";
import type { App } from "@/lib/app";
import { audit } from "@/lib/audit";
import type { Tx } from "@/lib/db/client";
import { enqueue, type JobPayloads } from "@/lib/jobs/queue";
import type { McpConnection } from "@/lib/mcp/auth";
import { emitOpsAlert } from "@/lib/ops/alerts";
import { isRefusal, SentApiError } from "@/lib/sent/errors";

const HOUR_MS = 60 * 60_000;

type Owner = Pick<McpConnection, "connectionId" | "tenantId">;

/** Look at an agent that may have stopped working. `key` names what made us look. */
export function enqueueAgentCheck(
  tx: Tx,
  { connectionId, tenantId }: Owner,
  {
    key,
    runAt,
    alerted = false,
  }: { key: string; runAt: Date } & Partial<
    Pick<JobPayloads["check_agent"], "alerted">
  >,
): Promise<void> {
  return enqueue(tx, {
    kind: "check_agent",
    tenantId,
    payload: { connectionId, alerted },
    runAt,
    dedupeKey: `agent:${connectionId}:${key}`,
  });
}

/** The next look at an agent that is still at its cap. Several in one hour become one. */
export function enqueueNextCheck(
  tx: Tx,
  owner: Owner,
  now: Date,
  alerted: boolean,
): Promise<void> {
  const runAt = nextCheck(now);
  const key = runAt.toISOString().slice(0, 13);
  return enqueueAgentCheck(tx, owner, { key, runAt, alerted });
}

/**
 * Tomorrow, or just after the month ends in UTC, when Sent starts counting again. A raised cap
 * is found within a day. On the first of the month it looks every hour, in case Sent is late.
 */
export function nextCheck(now: Date): Date {
  if (now.getUTCDate() === 1) return new Date(now.getTime() + HOUR_MS);
  const newMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return new Date(
    Math.min(now.getTime() + 24 * HOUR_MS, newMonth + 5 * 60_000),
  );
}

/**
 * Sent pauses an agent at its spend cap, and a new month doesn't start it again. Resume it once
 * Sent says it may, and tell the operator about every other agent that isn't live.
 */
export async function checkAgent(
  app: App,
  connection: McpConnection,
  jobId: string,
  { alerted }: JobPayloads["check_agent"],
): Promise<void> {
  const { tenantId, accountId, agentId } = connection;
  const sent = await app.sentFor(accountId);
  const seen = await sent.agents
    .getGuardrails(agentId)
    .catch((error: unknown) => {
      if (error instanceof SentApiError && error.status === 404)
        return { status: "missing", pause_reason: null };
      throw error;
    });
  if (!seen.status) throw new Error("Sent didn't say whether the agent runs.");
  if (seen.status === "live") return;

  const atCap = seen.status === "paused" && seen.pause_reason === "spend_cap";
  let reason = seen.pause_reason ?? "unknown";
  if (atCap && "can_resume_spend" in seen && seen.can_resume_spend === true) {
    try {
      await sent.agents.resume(agentId, { idempotencyKey: `resume-${jobId}` });
      await app.db.tenant(tenantId, (tx) =>
        audit(tx, {
          tenantId,
          at: app.now(),
          event: "resume_agent",
          outcome: "ok",
        }),
      );
      return;
    } catch (error) {
      // More spend may have come in since, or the account can't run agents now.
      if (!isRefusal(error)) throw error;
      reason = error.code ?? "refused";
    }
  }
  if (!alerted)
    emitOpsAlert(app, {
      kind: "agent_down",
      tenantId,
      status: seen.status,
      reason,
    });
  // Anyone who paused it by hand starts it by hand.
  if (atCap)
    await app.db.tenant(tenantId, (tx) =>
      enqueueNextCheck(tx, connection, app.now(), true),
    );
}
