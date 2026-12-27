import "server-only";
import type { Tx } from "@/lib/db/client";
import { auditLog } from "@/lib/db/schema";

/**
 * Append one audit row. `reason` is a policy reason, a code or an error name. Never pass
 * arguments, message text or a phone number.
 */
export async function audit(
  tx: Tx,
  entry: Omit<typeof auditLog.$inferInsert, "id">,
): Promise<void> {
  await tx.insert(auditLog).values(entry);
}
