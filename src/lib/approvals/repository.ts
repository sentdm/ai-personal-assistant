import "server-only";
import { and, eq, gt } from "drizzle-orm";
import type { Tx } from "@/lib/db/client";
import { approvals } from "@/lib/db/schema";
import type { Approval, ApprovalRepository, Capability } from "@/lib/instinct";

function toApproval(row: typeof approvals.$inferSelect): Approval {
  const { amountUsd, capabilities, ...rest } = row;
  return {
    ...rest,
    capabilities: capabilities as Capability[],
    ...(amountUsd !== null && { amountUsd }),
  };
}

/** Approvals in Postgres, inside the caller's transaction. */
export function approvalRepository(tx: Tx): ApprovalRepository {
  const one = (tenantId: string, id: string) =>
    and(eq(approvals.tenantId, tenantId), eq(approvals.id, id));
  return {
    async insertPending(approval) {
      const added = await tx
        .insert(approvals)
        .values(approval)
        .onConflictDoNothing()
        .returning({ id: approvals.id });
      return added.length === 1;
    },
    async findById(tenantId, id) {
      const [row] = await tx.select().from(approvals).where(one(tenantId, id));
      return row && toApproval(row);
    },
    async listPending(tenantId, now) {
      const rows = await tx
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.tenantId, tenantId),
            eq(approvals.status, "pending"),
            gt(approvals.expiresAt, now),
          ),
        );
      return rows.map(toApproval);
    },
    // One conditional update, so two replies can't both win.
    async settle(tenantId, id, status, now) {
      const [row] = await tx
        .update(approvals)
        .set({ status })
        .where(
          and(
            one(tenantId, id),
            eq(approvals.status, "pending"),
            gt(approvals.expiresAt, now),
          ),
        )
        .returning();
      return row && toApproval(row);
    },
  };
}
