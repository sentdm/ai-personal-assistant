import "server-only";
import { checkAgent, enqueueNextCheck } from "@/lib/agent-health";
import type { App } from "@/lib/app";
import {
  executeAction,
  reportAction,
  settleAction,
} from "@/lib/approvals/execute";
import { audit } from "@/lib/audit";
import { refreshContext } from "@/lib/context";
import { accountOfAgent, connectionById } from "@/lib/mcp/connections";
import { recordStrangerCooldown } from "@/lib/mcp/owner-check";
import { emitOpsAlert } from "@/lib/ops/alerts";
import { reopenOwner, sortConversations } from "@/lib/owner-conversation";
import { isDeletionDue } from "@/lib/provisioning/profile-pool";
import { runProvisionJob } from "@/lib/provisioning/signup";
import { turnOnCalls } from "@/lib/provisioning/voice";
import { fireReminder } from "@/lib/reminders";
import { checkWake, endWake, sendWake } from "@/lib/wakes";
import { claim, finish, type Job } from "./queue";

/**
 * Run every job that is due, one at a time, and return how many ran. A loop calls this
 * locally (dev/worker.ts). A scheduled route could call it just as well.
 */
export async function runDueJobs(app: App, limit = 100): Promise<number> {
  for (let count = 0; count < limit; count++) {
    const job = await claim(app.db, app.now());
    if (!job) return count;
    try {
      // The job was taken over from a worker that died on its last try.
      if (job.attempts > job.maxAttempts) throw new Error("Out of attempts.");
      await runJob(app, job);
      await finish(app.db, job, app.now());
    } catch (error) {
      const retry = job.attempts < job.maxAttempts;
      const name = error instanceof Error ? error.name : "unknown";
      if (!retry) {
        await giveUp(app, job);
        emitOpsAlert(app, {
          kind: "job_failed",
          jobId: job.id,
          jobKind: job.kind,
          tenantId: job.tenantId,
          attempts: job.attempts,
          errorName: name,
        });
      }
      await finish(app.db, job, app.now(), { name, retry });
    }
  }
  return limit;
}

/** Access is looked up again for each job, because it may have ended since it was queued. */
async function runJob(app: App, job: Job): Promise<void> {
  if (job.kind === "provision_agent") return runProvisionJob(app, job.payload);
  if (job.kind === "profile_deletion_due") {
    const { tenantId, payload } = job;
    if (await isDeletionDue(app.db, { tenantId, ...payload }, app.now()))
      emitOpsAlert(app, { kind: job.kind, tenantId, ...payload });
    return;
  }
  const connection = await connectionById(app.db, job.payload.connectionId);
  switch (job.kind) {
    // Runs even if the owner's access ended. A stranger shouldn't stay connected.
    case "stop_instance": {
      const accountId = await accountOfAgent(app.db, job.payload.connectionId);
      // Teardown removes our row only after the agent, with its conversations, is gone from Sent.
      if (!accountId) return;
      const sent = await app.sentFor(accountId);
      await sent.instances.end(job.payload.agentId, job.payload.instanceId);
      await app.db.tenant(job.tenantId, async (tx) => {
        await recordStrangerCooldown(tx, job.payload.connectionId, app.now());
        await audit(tx, {
          tenantId: job.tenantId,
          at: app.now(),
          event: "stop_instance",
          outcome: "ok",
          instanceId: job.payload.instanceId,
        });
      });
      return;
    }
    case "sort_conversations":
      return connection && sortConversations(app, connection);
    case "execute_action":
      return executeAction(app, job.tenantId, job.payload.actionId, connection);
    case "report_action":
      return connection && reportAction(app, connection, job.payload.actionId);
    case "refresh_context":
      return connection && refreshContext(app, connection, job.payload.key);
    // A wake that never ends would hold up the tenant's other wakes, if access comes back.
    case "send_wake":
      return connection
        ? sendWake(app, connection, job.payload)
        : endWake(app, job, { status: "failed", reason: "access_ended" });
    case "check_wake":
      return connection
        ? checkWake(app, connection, job.payload)
        : endWake(app, job, { status: "failed", reason: "access_ended" });
    case "fire_reminder":
      return fireReminder(app, job.tenantId, connection, job.payload);
    case "check_agent":
      return connection && checkAgent(app, connection, job.id, job.payload);
    case "turn_on_calls":
      if (connection)
        await turnOnCalls(
          await app.sentFor(connection.accountId),
          connection.agentId,
        );
      return;
    case "reopen_owner":
      if (connection)
        await reopenOwner(app, connection, job.payload.instanceId);
      return;
  }
}

/** Leave a clear end state behind when a job will not be tried again. */
async function giveUp(app: App, job: Job): Promise<void> {
  if (job.kind === "execute_action")
    await settleAction(
      app,
      job.tenantId,
      await connectionById(app.db, job.payload.connectionId),
      job.payload.actionId,
      {
        failed:
          "It kept failing, and it may have partly gone through. Check before trying again.",
      },
    );
  if (job.kind === "send_wake" || job.kind === "check_wake")
    await endWake(app, job, { status: "failed", reason: "gave_up" });
  // Without this, one bad minute at Sent would leave a paused agent paused for good.
  if (job.kind === "check_agent")
    await app.db.tenant(job.tenantId, (tx) =>
      enqueueNextCheck(
        tx,
        { connectionId: job.payload.connectionId, tenantId: job.tenantId },
        app.now(),
        job.payload.alerted,
      ),
    );
}
