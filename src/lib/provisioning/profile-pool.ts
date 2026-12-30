import "server-only";
/**
 * The pool of ready-made Sender Profiles. Each has its own key and one number, and goes to one
 * tenant. Operator scripts (scripts/phase4) create and delete them, because that takes a key the
 * server must never hold. Here they are only reserved, assigned and given up.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Database, Tx } from "@/lib/db/client";
import { senderProfiles, waitlist } from "@/lib/db/schema";
import { enqueue } from "@/lib/jobs/queue";
import type { Vault } from "@/lib/vault";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a departed tenant's profile is kept before it may be deleted. */
export const COOLING_OFF_MS = DAY_MS;

const HELD = ["reserved", "assigned"] as const;

/** Binds a profile's key to its row, so a copied one can't be read. */
export const profileKeyFor = (rowId: string) => `sender-profile:${rowId}`;

export interface TenantProfile {
  sentProfileId: string;
  phone: string;
}

/** Any row that is available or held has both. The table checks it. */
const asProfile = (row: {
  sentProfileId: string | null;
  phone: string | null;
}): TenantProfile => ({
  sentProfileId: row.sentProfileId!,
  phone: row.phone!,
});

const lockPool = (tx: Tx) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('sender_profiles', 0))`,
  );

const columns = {
  id: senderProfiles.id,
  sentProfileId: senderProfiles.sentProfileId,
  phone: senderProfiles.phone,
};

/** What this tenant holds now. */
async function heldBy(tx: Tx, tenantId: string) {
  const [row] = await tx
    .select(columns)
    .from(senderProfiles)
    .where(
      and(
        eq(senderProfiles.tenantId, tenantId),
        inArray(senderProfiles.status, [...HELD]),
      ),
    );
  return row;
}

/**
 * Take one free profile for the tenant, or the one they already hold. Undefined means none is
 * left. One that was given up is never handed out again.
 */
export async function reserveProfileInTx(
  tx: Tx,
  { tenantId, now }: { tenantId: string; now: Date },
): Promise<TenantProfile | undefined> {
  await lockPool(tx);
  const held = await heldBy(tx, tenantId);
  if (held) return asProfile(held);
  const [free] = await tx
    .select(columns)
    .from(senderProfiles)
    .where(eq(senderProfiles.status, "available"))
    .orderBy(asc(senderProfiles.createdAt), asc(senderProfiles.id))
    .limit(1);
  if (!free) return undefined;
  await tx
    .update(senderProfiles)
    .set({ status: "reserved", tenantId, reservedAt: now })
    .where(eq(senderProfiles.id, free.id));
  return asProfile(free);
}

export async function profileOfTenant(
  db: Database,
  tenantId: string,
): Promise<TenantProfile | undefined> {
  const row = await db.system((tx) => heldBy(tx, tenantId));
  return row && asProfile(row);
}

/** Their agent is live. */
export async function markProfileAssigned(
  db: Database,
  tenantId: string,
): Promise<void> {
  await db.system((tx) =>
    tx
      .update(senderProfiles)
      .set({ status: "assigned" })
      .where(
        and(
          eq(senderProfiles.tenantId, tenantId),
          eq(senderProfiles.status, "reserved"),
        ),
      ),
  );
}

/**
 * Give up a departed tenant's profile. It cools off, then an operator deletes it. A job reminds
 * them, because the server can't do it. Returns the number it still has.
 */
export async function releaseProfile(
  db: Database,
  options: { tenantId: string; now: Date; coolingMs?: number },
): Promise<string | undefined> {
  const { tenantId, now, coolingMs = COOLING_OFF_MS } = options;
  const coolingUntil = new Date(now.getTime() + coolingMs);
  return db.system(async (tx) => {
    await lockPool(tx);
    const held = await heldBy(tx, tenantId);
    if (!held) return undefined;
    await tx
      .update(senderProfiles)
      .set({ status: "cooling", tenantId: null, coolingUntil })
      .where(eq(senderProfiles.id, held.id));
    await remindToDelete(tx, tenantId, held.id, coolingUntil, 0);
    return held.phone ?? undefined;
  });
}

/** One reminder a day until the profile is gone. */
export async function remindToDelete(
  tx: Tx,
  tenantId: string,
  profileRowId: string,
  runAt: Date,
  daysOverdue: number,
): Promise<void> {
  await enqueue(tx, {
    kind: "profile_deletion_due",
    tenantId,
    payload: { profileRowId, daysOverdue },
    runAt,
    dedupeKey: `profile-due:${profileRowId}:${daysOverdue}`,
  });
}

/** Whether this profile still waits to be deleted. If so, asks again tomorrow. */
export async function isDeletionDue(
  db: Database,
  job: { tenantId: string; profileRowId: string; daysOverdue: number },
  now: Date,
): Promise<boolean> {
  const { tenantId, profileRowId, daysOverdue } = job;
  return db.system(async (tx) => {
    const [row] = await tx
      .select({ status: senderProfiles.status })
      .from(senderProfiles)
      .where(eq(senderProfiles.id, profileRowId));
    if (row?.status !== "cooling") return false;
    const tomorrow = new Date(now.getTime() + DAY_MS);
    await remindToDelete(tx, tenantId, profileRowId, tomorrow, daysOverdue + 1);
    return true;
  });
}

/**
 * The key for a profile a tenant holds or has just given up. Undefined for any other, so nothing
 * on the server can act as a profile that isn't in use.
 */
export async function readProfileKey(
  { db, vault }: { db: Database; vault: Vault },
  sentProfileId: string,
): Promise<string | undefined> {
  const [row] = await db.system((tx) =>
    tx
      .select({ id: senderProfiles.id, apiKey: senderProfiles.apiKey })
      .from(senderProfiles)
      .where(
        and(
          eq(senderProfiles.sentProfileId, sentProfileId),
          inArray(senderProfiles.status, [...HELD, "cooling"]),
        ),
      ),
  );
  return row?.apiKey
    ? vault.decrypt(row.apiKey, profileKeyFor(row.id))
    : undefined;
}

export async function addToWaitlist(
  db: Database,
  entry: {
    phone: string;
    name: string;
    timeZone: string;
    now: Date;
    consentVersion: string;
  },
): Promise<void> {
  await db.system((tx) =>
    tx
      .insert(waitlist)
      .values({
        phone: entry.phone,
        name: entry.name,
        timeZone: entry.timeZone,
        consentSmsAt: entry.now,
        consentVersion: entry.consentVersion,
      })
      .onConflictDoUpdate({
        target: waitlist.phone,
        set: {
          name: entry.name,
          timeZone: entry.timeZone,
          consentSmsAt: entry.now,
          consentVersion: entry.consentVersion,
        },
      }),
  );
}
