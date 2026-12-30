import "server-only";
import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Tx } from "@/lib/db/client";
import { actions, approvals, receipts } from "@/lib/db/schema";
import { ApprovalService } from "@/lib/instinct";
import type { McpConnection } from "@/lib/mcp/auth";
import { lockWrites, repeatCutoff, writtenSince } from "@/lib/mcp/receipts";
import type { Prepared, WriteTool } from "@/lib/mcp/registry";
import { approvalRepository } from "./repository";

export interface Proposal {
  actionId: string;
  status: (typeof actions.$inferSelect)["status"];
  code: string;
  summary: string;
  expiresAt: Date;
}

/**
 * Save an exact action for the owner to approve. Asking for the same one again returns the
 * one already waiting, so a repeated call doesn't produce a second code.
 */
export async function propose(
  app: App,
  connection: McpConnection,
  instanceId: string,
  request: {
    tool: WriteTool;
    args: unknown;
    argsHash: string;
    prepared: Prepared;
  },
): Promise<Proposal> {
  const { tenantId } = connection;
  const { tool, args, argsHash, prepared } = request;
  const now = app.now();
  return app.db.tenant(tenantId, async (tx) => {
    await lockWrites(tx, tenantId);
    // The same request is one that is still open and would do the same thing, or one that was
    // just carried out and nothing has written over since.
    const [same] = await tx
      .select({ action: actions, approval: approvals, receipt: receipts })
      .from(actions)
      .innerJoin(approvals, eq(approvals.id, actions.id))
      .leftJoin(receipts, eq(receipts.id, actions.id))
      .where(
        and(
          eq(actions.tool, tool.name),
          eq(actions.argsHash, argsHash),
          eq(approvals.instanceId, instanceId),
          or(
            and(
              eq(actions.status, "pending"),
              gt(approvals.expiresAt, now),
              sql`${actions.targetVersion} is not distinct from ${prepared.targetVersion ?? null}`,
            ),
            inArray(actions.status, ["approved", "running"]),
            and(
              eq(actions.status, "done"),
              gt(actions.updatedAt, repeatCutoff(now)),
              isNull(receipts.undoneAt),
            ),
          ),
        ),
      )
      .orderBy(desc(actions.createdAt))
      .limit(1);
    if (same && !(same.receipt && (await writtenSince(tx, same.receipt))))
      return {
        actionId: same.action.id,
        status: same.action.status,
        code: same.approval.code,
        summary: same.approval.summary,
        expiresAt: same.approval.expiresAt,
      };

    return saveProposal(tx, {
      ...{ tenantId, instanceId, now, args, argsHash, prepared },
      toolName: tool.name,
    });
  });
}

/** Save a new action with a code of its own. The caller has looked for the same one first. */
export async function saveProposal(
  tx: Tx,
  request: {
    tenantId: string;
    instanceId: string;
    now: Date;
    toolName: string;
    args: unknown;
    argsHash: string;
    prepared: Prepared;
  },
): Promise<Proposal> {
  const { tenantId, instanceId, now, toolName, args, argsHash } = request;
  const { summary, capabilities, target, targetVersion } = request.prepared;
  const id = crypto.randomUUID();
  await tx.insert(actions).values({
    ...{ id, tenantId, tool: toolName, args, argsHash, summary },
    ...{ target, targetVersion, createdAt: now, updatedAt: now },
  });
  const service = new ApprovalService(approvalRepository(tx), {
    now: () => now,
  });
  const approval = await service.create({
    ...{ id, tenantId, instanceId, toolName, argsHash },
    ...{ summary, capabilities },
  });
  // No signed-in page exists yet, so an action that needs one can't be approved at all.
  if (approval.method !== "reply_code")
    throw new Error("This action needs a signed-in approval page.");
  return {
    ...{ actionId: id, status: "pending", summary },
    ...{ code: approval.code, expiresAt: approval.expiresAt },
  };
}
