import "server-only";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { Database, Tx } from "@/lib/db/client";
import { phoneNumbers, waitlist } from "@/lib/db/schema";
import { getEnv } from "@/lib/env";

/** Hard pilot cap on one 10DLC campaign (includes protected/existing numbers). */
export const PILOT_NUMBER_CAP = 49;
/** Returned numbers rest before reuse so prior-owner texts taper off. */
export const COOLING_OFF_MS = 7 * 24 * 60 * 60 * 1000;

const lockPool = (tx: Tx) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('number_pool', 0))`,
  );

/** Add numbers on the Sent profile into the pool without disturbing active assignments. */
export async function seedPoolNumbers(
  db: Database,
  accountId: string,
  numbers: { phone: string; protected?: boolean }[],
  protectedNumbers: readonly string[] = getEnv().SENT_PROTECTED_NUMBERS ?? [],
): Promise<void> {
  if (numbers.length === 0) return;
  const protectedSet = new Set(protectedNumbers);
  await db.system(async (tx) => {
    await lockPool(tx);
    for (const item of numbers) {
      const status =
        item.protected || protectedSet.has(item.phone)
          ? "protected"
          : "available";
      await tx
        .insert(phoneNumbers)
        .values({ phone: item.phone, sentAccountId: accountId, status })
        .onConflictDoNothing({ target: phoneNumbers.phone });
    }
  });
}

export type ReserveResult =
  { ok: true; phone: string } | { ok: false; reason: "pool_exhausted" };

/**
 * Atomically reserve one free number for `tenantId`, enforcing the 49-number campaign cap
 * across concurrent signups. Idempotent if `tenantId` already holds a number.
 */
export async function reserveNumber(
  db: Database,
  options: {
    accountId: string;
    tenantId: string;
    now: Date;
    cap?: number;
  },
): Promise<ReserveResult> {
  const { accountId, tenantId, now, cap = PILOT_NUMBER_CAP } = options;
  return db.system((tx) =>
    reserveNumberInTx(tx, { accountId, tenantId, now, cap }),
  );
}

export async function reserveNumberInTx(
  tx: Tx,
  options: {
    accountId: string;
    tenantId: string;
    now: Date;
    cap?: number;
  },
): Promise<ReserveResult> {
  const { accountId, tenantId, now, cap = PILOT_NUMBER_CAP } = options;
  await lockPool(tx);

  // Release any numbers whose cooling-off window has elapsed.
  await tx
    .update(phoneNumbers)
    .set({ status: "available", coolingUntil: null, reservedAt: null })
    .where(
      and(
        eq(phoneNumbers.sentAccountId, accountId),
        eq(phoneNumbers.status, "cooling"),
        lte(phoneNumbers.coolingUntil, now),
      ),
    );

  // Idempotent: return the number if this tenant already holds one.
  const [existing] = await tx
    .select({ phone: phoneNumbers.phone })
    .from(phoneNumbers)
    .where(
      and(
        eq(phoneNumbers.sentAccountId, accountId),
        eq(phoneNumbers.tenantId, tenantId),
        inArray(phoneNumbers.status, ["reserved", "assigned"]),
      ),
    )
    .limit(1);
  if (existing) return { ok: true, phone: existing.phone };

  // Enforce the pilot cap including protected, assigned, and reserved numbers.
  const [allocated] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(phoneNumbers)
    .where(
      and(
        eq(phoneNumbers.sentAccountId, accountId),
        inArray(phoneNumbers.status, ["protected", "reserved", "assigned"]),
      ),
    );
  if ((allocated?.count ?? 0) >= cap)
    return { ok: false, reason: "pool_exhausted" };

  const [free] = await tx
    .select({ phone: phoneNumbers.phone })
    .from(phoneNumbers)
    .where(
      and(
        eq(phoneNumbers.sentAccountId, accountId),
        eq(phoneNumbers.status, "available"),
      ),
    )
    .orderBy(asc(phoneNumbers.createdAt), asc(phoneNumbers.phone))
    .limit(1);
  if (!free) return { ok: false, reason: "pool_exhausted" };

  await tx
    .update(phoneNumbers)
    .set({ status: "reserved", tenantId, reservedAt: now, coolingUntil: null })
    .where(eq(phoneNumbers.phone, free.phone));
  return { ok: true, phone: free.phone };
}

export async function markNumberAssigned(
  db: Database,
  phone: string,
  tenantId: string,
): Promise<void> {
  await db.system(async (tx) => {
    await lockPool(tx);
    await tx
      .update(phoneNumbers)
      .set({ status: "assigned" })
      .where(
        and(
          eq(phoneNumbers.phone, phone),
          eq(phoneNumbers.tenantId, tenantId),
          eq(phoneNumbers.status, "reserved"),
        ),
      );
  });
}

/** Return a departed tenant's number to cooling-off. Never touches protected numbers. */
export async function releaseNumber(
  db: Database,
  options: { tenantId: string; now: Date; coolingMs?: number },
): Promise<string | undefined> {
  const { tenantId, now, coolingMs = COOLING_OFF_MS } = options;
  const coolingUntil = new Date(now.getTime() + coolingMs);
  return db.system(async (tx) => {
    await lockPool(tx);
    const [released] = await tx
      .update(phoneNumbers)
      .set({
        status: "cooling",
        tenantId: null,
        reservedAt: null,
        coolingUntil,
      })
      .where(
        and(
          eq(phoneNumbers.tenantId, tenantId),
          inArray(phoneNumbers.status, ["reserved", "assigned"]),
        ),
      )
      .returning({ phone: phoneNumbers.phone });
    return released?.phone;
  });
}

export async function addToWaitlist(
  db: Database,
  entry: { phone: string; name: string; timeZone: string; now: Date },
): Promise<void> {
  await db.system((tx) =>
    tx
      .insert(waitlist)
      .values({
        phone: entry.phone,
        name: entry.name,
        timeZone: entry.timeZone,
        consentSmsAt: entry.now,
      })
      .onConflictDoUpdate({
        target: waitlist.phone,
        set: { name: entry.name, timeZone: entry.timeZone },
      }),
  );
}
