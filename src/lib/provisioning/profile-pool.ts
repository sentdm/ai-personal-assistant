import "server-only";
/**
 * The pool of ready-made Sender Profiles. Each has its own key and one number, and goes to one
 * tenant. Operator scripts (scripts/phase4) create and delete them, because that takes a key the
 * server must never hold. Here they are checked, reserved, assigned and given up.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Database, Tx } from "@/lib/db/client";
import { senderProfiles, waitlist } from "@/lib/db/schema";
import { enqueue } from "@/lib/jobs/queue";
import type { SentClient } from "@/lib/sent/client";
import { SentApiError } from "@/lib/sent/errors";
import { isProtectedNumber } from "@/lib/sent/guard";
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

export interface PoolCheck {
  /** How many became ready for a tenant. */
  ready: number;
  waiting: { rowId: string; why: string }[];
}

/**
 * Hand new profiles to signup once Sent has given them a number. That can take hours, so the
 * server asks every minute, about a few at a time. Each answers for itself with its own key.
 */
export async function checkWaitingProfiles(
  app: Pick<App, "db" | "sentFor">,
  {
    limit,
    timeoutMs = 10_000,
    isProtected = isProtectedNumber,
  }: {
    limit?: number;
    timeoutMs?: number;
    isProtected?: (number: string) => boolean;
  } = {},
): Promise<PoolCheck> {
  const waiting = app.db.system((tx) => {
    const rows = tx
      .select(columns)
      .from(senderProfiles)
      .where(eq(senderProfiles.status, "provisioning"))
      // One that never gets a number must not keep the others from being asked about.
      .orderBy(sql`random()`);
    return limit === undefined ? rows : rows.limit(limit);
  });
  const signal = AbortSignal.timeout(timeoutMs);
  const result: PoolCheck = { ready: 0, waiting: [] };
  await Promise.all(
    (await waiting).map(async ({ id, sentProfileId }) => {
      const found = await numberOf(app, sentProfileId!, isProtected, signal)
        // A failed read says nothing about the profile. The next check asks again.
        .catch((error: unknown) => ({ why: reasonOf(error) }));
      if ("why" in found) {
        result.waiting.push({ rowId: id, why: found.why });
        return;
      }
      const updated = await app.db.system((tx) =>
        tx
          .update(senderProfiles)
          .set({ status: "available", phone: found.phone })
          .where(
            and(
              eq(senderProfiles.id, id),
              eq(senderProfiles.status, "provisioning"),
            ),
          )
          .returning({ id: senderProfiles.id }),
      );
      result.ready += updated.length;
    }),
  );
  return result;
}

/** The profile's one number, once it works and the profile may run agents. */
async function numberOf(
  app: Pick<App, "sentFor">,
  sentProfileId: string,
  isProtected: (number: string) => boolean,
  signal: AbortSignal,
): Promise<{ phone: string } | { why: string }> {
  const sent: SentClient = await app.sentFor(sentProfileId);
  const channels = await sent.channels.list({ signal });
  // One wrong key here would set up an agent on somebody else's account.
  if (channels.customer_id !== sentProfileId)
    return { why: "The key belongs to another profile." };
  const markets = channels.sms ?? [];
  const [only, ...others] = markets.flatMap((m) => m.numbers ?? []);
  if (only?.status !== "ACTIVE" || !only.sender_value) {
    const code = markets[0]?.reason_code ?? "";
    return {
      why: `Its number is ${only?.status ?? "missing"}. ${code}`.trim(),
    };
  }
  if (others.length > 0) return { why: "It has more than one number." };
  if (isProtected(only.sender_value))
    return { why: "It has a protected number." };
  const { ready, account_items } = await sent.agents.getPrerequisites({
    signal,
  });
  if (ready) return { phone: only.sender_value };
  const missing = (account_items ?? []).map((i) => i.name).join(", ");
  return { why: `It can't run agents yet: ${missing}.` };
}

/** Never the message, which can quote what was sent. */
const reasonOf = (error: unknown) =>
  error instanceof SentApiError
    ? `Sent refused: ${error.status} ${error.code ?? ""}`.trim()
    : `Couldn't ask Sent: ${error instanceof Error ? error.name : "error"}.`;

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
 * The key for a profile that waits for its number, or that a tenant holds or has just given up.
 * Undefined for any other, so nothing on the server can act as one that is free or deleted.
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
          inArray(senderProfiles.status, [
            ...["provisioning" as const, ...HELD, "cooling" as const],
          ]),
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
