import "server-only";
import { and, eq, gt, isNull, lte } from "drizzle-orm";
import { audit } from "@/lib/audit";
import type { Tx } from "@/lib/db/client";
import { consents } from "@/lib/db/schema";

/**
 * Sent acts on these words by itself, on every channel. An agent's webhook can't subscribe to
 * the contact events that report it, so we read the text the way Sent does: the whole message,
 * trimmed, in any case.
 */
const OPT_OUT = new Set(["STOP", "CANCEL", "UNSUBSCRIBE", "QUIT", "END"]);
const OPT_IN = new Set(["START", "UNSTOP", "SUBSCRIBE"]);

export function consentKeyword(text: string): "opt_out" | "opt_in" | undefined {
  const word = text.trim().toUpperCase();
  if (OPT_OUT.has(word)) return "opt_out";
  return OPT_IN.has(word) ? "opt_in" : undefined;
}

/** Record that the owner opted out at this time. Consent they gave later stays. */
export async function recordOptOut(
  tx: Tx,
  tenantId: string,
  at: Date,
): Promise<void> {
  const revoked = await tx
    .update(consents)
    .set({ revokedAt: at })
    .where(and(isNull(consents.revokedAt), lte(consents.grantedAt, at)))
    .returning({ id: consents.id });
  if (revoked.length > 0)
    await audit(tx, { tenantId, at, event: "consent", outcome: "revoked" });
}

/**
 * Record that they opted in again. Events can arrive in any order: a late one can't undo a newer
 * opt-out, and this row outlives an older opt-out that arrives after it.
 */
export async function recordOptIn(
  tx: Tx,
  tenantId: string,
  at: Date,
): Promise<void> {
  const [newer] = await tx
    .select({ id: consents.id })
    .from(consents)
    .where(gt(consents.revokedAt, at))
    .limit(1);
  if (newer) return;
  await tx
    .insert(consents)
    .values({ tenantId, channel: "sms", version: "keyword", grantedAt: at });
  await audit(tx, { tenantId, at, event: "consent", outcome: "granted" });
}

/** The tenant's consent to be texted. An agent set up by hand may have none recorded. */
export async function smsConsent(
  tx: Tx,
): Promise<"given" | "revoked" | "not_recorded"> {
  const rows = await tx
    .select({ revokedAt: consents.revokedAt })
    .from(consents)
    .where(eq(consents.channel, "sms"));
  if (rows.length === 0) return "not_recorded";
  return rows.some((row) => row.revokedAt === null) ? "given" : "revoked";
}
