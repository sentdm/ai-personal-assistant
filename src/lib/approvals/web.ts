import "server-only";
import { and, desc, eq, gt } from "drizzle-orm";
import type { App } from "@/lib/app";
import { audit } from "@/lib/audit";
import { CALL_ACTION } from "@/lib/calls";
import { actions, agents, approvals } from "@/lib/db/schema";
import { enqueue } from "@/lib/jobs/queue";
import { approvalRepository } from "./repository";

export interface PendingWebApproval {
  actionId: string;
  tenantId: string;
  tool: string;
  summary: string;
  args: unknown;
  expiresAt: string;
  createdAt: string;
}

/**
 * Lists pending approvals straight from Postgres `actions` + `approvals` so the owner inspects
 * the exact saved action rather than the agent's text description (D6).
 */
export async function listPendingWebApprovals(
  app: App,
  tenantId: string,
): Promise<PendingWebApproval[]> {
  const now = app.now();
  return app.db.tenant(tenantId, async (tx) => {
    const rows = await tx
      .select({
        actionId: actions.id,
        tenantId: actions.tenantId,
        tool: actions.tool,
        summary: actions.summary,
        args: actions.args,
        expiresAt: approvals.expiresAt,
        createdAt: actions.createdAt,
      })
      .from(approvals)
      .innerJoin(actions, eq(actions.id, approvals.id))
      .where(
        and(
          eq(approvals.status, "pending"),
          eq(actions.status, "pending"),
          gt(approvals.expiresAt, now),
        ),
      )
      .orderBy(desc(actions.createdAt));
    return rows.map((r) => ({
      ...r,
      expiresAt: r.expiresAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
    }));
  });
}

export type WebDecisionResult =
  | { ok: true; status: "approved" | "denied" }
  | { ok: false; reason: "not_found_or_settled" | "no_active_agent" };

/**
 * Settles a pending approval from the signed-in web UI. Atomic conditional update guarantees
 * double-clicks or racing SMS/web approvals execute at most once.
 */
export async function decideWebApproval(
  app: App,
  input: {
    tenantId: string;
    actionId: string;
    decision: "approve" | "deny";
  },
): Promise<WebDecisionResult> {
  const { tenantId, actionId, decision } = input;
  const now = app.now();
  const approved = decision === "approve";
  const nextStatus = approved ? "approved" : "denied";

  const [agent] = await app.db.system((tx) =>
    tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.tenantId, tenantId), eq(agents.status, "active")))
      .limit(1),
  );
  if (!agent) return { ok: false, reason: "no_active_agent" };

  return app.db.tenant(tenantId, async (tx) => {
    const repo = approvalRepository(tx);
    const settled = await repo.settle(tenantId, actionId, nextStatus, now);
    if (!settled) return { ok: false, reason: "not_found_or_settled" };

    await tx
      .update(actions)
      .set({ status: nextStatus, updatedAt: now })
      .where(eq(actions.id, actionId));

    // A yes to a phone call unlocks it at once. There is nothing to carry out.
    if (approved && settled.toolName !== CALL_ACTION) {
      await enqueue(tx, {
        kind: "execute_action",
        tenantId,
        payload: { connectionId: agent.id, actionId },
        runAt: now,
        dedupeKey: `action:${actionId}`,
      });
    }

    await audit(tx, {
      tenantId,
      at: now,
      event: settled.toolName,
      outcome: nextStatus,
      reason: "web_approval",
      actionId,
      instanceId: settled.instanceId,
    });
    return { ok: true, status: nextStatus };
  });
}
