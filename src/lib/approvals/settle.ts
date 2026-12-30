import "server-only";
import { eq } from "drizzle-orm";
import { audit } from "@/lib/audit";
import { CALL_ACTION } from "@/lib/calls";
import type { Tx } from "@/lib/db/client";
import { actions } from "@/lib/db/schema";
import { ApprovalService } from "@/lib/instinct";
import { enqueue } from "@/lib/jobs/queue";
import { approvalRepository } from "./repository";

/**
 * Read a text for "YES A7K3" and settle the approval it names. The caller has checked the
 * webhook's signature and that the text came from the owner's phone, in `instanceId`.
 */
export async function settleReply(
  tx: Tx,
  reply: {
    connectionId: string;
    tenantId: string;
    instanceId: string;
    text: string;
    now: Date;
  },
): Promise<void> {
  const { connectionId, tenantId, instanceId, text, now } = reply;
  const service = new ApprovalService(approvalRepository(tx), {
    now: () => now,
  });
  const settled = await service.settleReply({ tenantId, instanceId, text });
  if (!settled) return;

  const { approval, approved } = settled;
  await tx
    .update(actions)
    .set({ status: approved ? "approved" : "denied", updatedAt: now })
    .where(eq(actions.id, approval.id));
  // A yes to a phone call unlocks it at once. There is nothing to carry out.
  if (approved && approval.toolName !== CALL_ACTION)
    await enqueue(tx, {
      kind: "execute_action",
      tenantId,
      payload: { connectionId, actionId: approval.id },
      runAt: now,
      dedupeKey: `action:${approval.id}`,
    });
  await audit(tx, {
    tenantId,
    at: now,
    event: approval.toolName,
    outcome: approved ? "approved" : "denied",
    reason: "reply_code",
    actionId: approval.id,
    instanceId,
  });
}
