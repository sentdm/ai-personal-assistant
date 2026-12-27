import type { Approval, ApprovalRepository } from "@/lib/instinct";

/** Test double. Real storage is Postgres, where `settle` is one conditional UPDATE. */
export class InMemoryApprovalRepository implements ApprovalRepository {
  readonly rows: Approval[] = [];

  async insertPending(approval: Approval): Promise<boolean> {
    const taken = this.rows.some(
      (r) =>
        r.tenantId === approval.tenantId &&
        r.code === approval.code &&
        r.status === "pending",
    );
    if (!taken) this.rows.push({ ...approval });
    return !taken;
  }

  async findById(tenantId: string, id: string): Promise<Approval | undefined> {
    const row = this.rows.find((r) => r.tenantId === tenantId && r.id === id);
    return row && { ...row };
  }

  async listPending(tenantId: string, now: Date): Promise<Approval[]> {
    return this.rows
      .filter(
        (r) =>
          r.tenantId === tenantId &&
          r.status === "pending" &&
          r.expiresAt > now,
      )
      .map((r) => ({ ...r }));
  }

  async settle(
    tenantId: string,
    id: string,
    status: "approved" | "denied",
    now: Date,
  ) {
    const row = this.rows.find((r) => r.tenantId === tenantId && r.id === id);
    if (!row || row.status !== "pending" || row.expiresAt <= now)
      return undefined;
    row.status = status;
    return { ...row };
  }
}
