import "server-only";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { App } from "@/lib/app";
import { audit } from "@/lib/audit";
import { actions, approvals, receipts } from "@/lib/db/schema";
import { hashArguments, PolicyEngine, v1Policy } from "@/lib/instinct";
import type { Capability } from "@/lib/instinct";
import { enqueue } from "@/lib/jobs/queue";
import type { McpConnection } from "@/lib/mcp/auth";
import { ownerOf } from "@/lib/mcp/principal";
import { ToolError, type Written } from "@/lib/mcp/registry";
import { requestWake } from "@/lib/wakes";

/** The agent normally asks for the result within seconds. After this we wake it instead. */
const REPORT_AFTER_MS = 30_000;
/** Shorter than a job's lease, so a second worker can't start while this one still runs. */
const EXECUTE_MS = 45_000;

/**
 * Run an approved action once. It may be called again after a crash: the action's ID is the
 * write's idempotency key, so the second run finds the first one's work.
 *
 * `connection` is undefined when the owner lost access after approving.
 */
export async function executeAction(
  app: App,
  tenantId: string,
  actionId: string,
  connection: McpConnection | undefined,
): Promise<void> {
  const now = app.now();
  const started = await app.db.tenant(tenantId, async (tx) => {
    const [row] = await tx
      .select({ action: actions, approval: approvals })
      .from(actions)
      .innerJoin(approvals, eq(approvals.id, actions.id))
      .where(eq(actions.id, actionId))
      .for("update");
    if (!row || !["approved", "running"].includes(row.action.status))
      return undefined;
    const problem = problemWith(row, connection, now);
    if (problem) return { ...row, problem };
    await tx
      .update(actions)
      .set({ status: "running", updatedAt: now })
      .where(eq(actions.id, actionId));
    return { ...row, problem: undefined };
  });
  if (!started) return;
  const { action, approval, problem } = started;
  // `running` was set by an earlier try that never finished, so it may have written.
  const failed = (why: string) =>
    action.status === "running"
      ? `It may not have happened. Check before trying again. ${why}`
      : `It did not happen. ${why}`;
  if (problem || !connection)
    return settleAction(app, tenantId, connection, actionId, {
      failed: failed(problem ?? "Access ended."),
    });

  const tool = app.tools.get(action.tool);
  const parsed = tool?.parse(action.args);
  if (tool?.kind !== "write" || !parsed?.ok)
    return settleAction(app, tenantId, connection, actionId, {
      failed: failed("This action is no longer supported."),
    });
  try {
    const written = await tool.write(
      {
        app,
        connection,
        instanceId: approval.instanceId,
        signal: AbortSignal.timeout(EXECUTE_MS),
        writeId: actionId,
        targetVersion: action.targetVersion ?? undefined,
      },
      parsed.args,
    );
    await settleAction(app, tenantId, connection, actionId, { written });
  } catch (error) {
    // Anything but a ToolError may be temporary, so the job tries again.
    if (!(error instanceof ToolError)) throw error;
    await settleAction(app, tenantId, connection, actionId, {
      failed: failed(error.message),
    });
  }
}

function problemWith(
  row: {
    action: typeof actions.$inferSelect;
    approval: typeof approvals.$inferSelect;
  },
  connection: McpConnection | undefined,
  now: Date,
): string | undefined {
  const { action, approval } = row;
  if (!connection) return "Access ended.";
  if (approval.status !== "approved") return "It was not approved.";
  const hash = hashArguments(action.tool, action.args);
  if (hash !== action.argsHash || hash !== approval.argsHash)
    return "It changed after it was approved.";
  // A first run must start while the approval lasts. A run that started may finish.
  if (action.status === "approved" && approval.expiresAt <= now)
    return "The approval expired first.";
  const decision = new PolicyEngine(v1Policy(), { now: () => now }).evaluate(
    ownerOf(connection),
    { capabilities: approval.capabilities as Capability[] },
    action.args,
  );
  return decision.outcome === "deny"
    ? "The owner's settings no longer allow it."
    : undefined;
}

/** Record how an action ended. Does nothing if that was already recorded. */
export async function settleAction(
  app: App,
  tenantId: string,
  connection: McpConnection | undefined,
  actionId: string,
  end: { written: Written } | { failed: string },
): Promise<void> {
  const now = app.now();
  const failed = "failed" in end ? end.failed : undefined;
  await app.db.tenant(tenantId, async (tx) => {
    const [action] = await tx
      .update(actions)
      .set({
        status: failed === undefined ? "done" : "failed",
        result: "written" in end ? end.written.text : failed,
        updatedAt: now,
      })
      .where(
        and(
          eq(actions.id, actionId),
          inArray(actions.status, ["approved", "running"]),
        ),
      )
      .returning();
    if (!action) return;
    if ("written" in end)
      await tx
        .insert(receipts)
        .values({
          id: actionId,
          tenantId,
          tool: action.tool,
          argsHash: action.argsHash,
          target: action.target ?? actionId,
          result: end.written.text,
          undo: end.written.undo ?? null,
          createdAt: now,
        })
        .onConflictDoNothing();
    await audit(tx, {
      tenantId,
      at: now,
      event: action.tool,
      outcome: failed === undefined ? "done" : "failed",
      actionId,
    });
    if (connection)
      await enqueue(tx, {
        kind: "report_action",
        tenantId,
        payload: { connectionId: connection.connectionId, actionId },
        runAt: new Date(now.getTime() + REPORT_AFTER_MS),
        dedupeKey: `report:${actionId}`,
      });
  });
}

/** Have the agent tell the owner how an action ended, unless action_status already told it. */
export async function reportAction(
  app: App,
  connection: McpConnection,
  actionId: string,
): Promise<void> {
  const now = app.now();
  await app.db.tenant(connection.tenantId, async (tx) => {
    const [action] = await tx
      .update(actions)
      .set({ reportedAt: now })
      .where(and(eq(actions.id, actionId), isNull(actions.reportedAt)))
      .returning();
    if (!action) return;
    await requestWake(tx, connection, {
      instruction: `Tell the owner how this ended. What they approved: ${action.summary} Result: ${action.result}`,
      now,
    });
  });
}
