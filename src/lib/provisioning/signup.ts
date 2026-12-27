import "server-only";
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import type { App } from "@/lib/app";
import {
  consents,
  provisions,
  tenants,
  users,
  workspaces,
} from "@/lib/db/schema";
import { enqueue } from "@/lib/jobs/queue";
import { loadAgentDefinition } from "./agent-definition";
import {
  addToWaitlist,
  markNumberAssigned,
  PILOT_NUMBER_CAP,
  reserveNumberInTx,
} from "./number-pool";
import { findProvision, provisionAgent } from "./provisioner";

export type SignupResult =
  | {
      status: "provisioning";
      tenantId: string;
      userId: string;
      senderNumber: string;
      provisionKey: string;
      /** Whether the agent is live. The number is reserved before it is. */
      ready: boolean;
    }
  | { status: "waitlisted" };

/**
 * Atomic pilot signup: reserves a number from the 49-number campaign pool under an advisory
 * lock, records user/workspace/tenant/consent/provision and queues `provision_agent`, or adds
 * the caller to `waitlist` if no slot is free.
 *
 * Someone who deleted their account gets a new tenant. The old one stays revoked, and its
 * finished `provision_agent` job would keep a new one from being queued.
 */
export async function signupForPilot(
  app: App,
  input: {
    phone: string;
    name: string;
    timeZone?: string;
    authUserId?: string;
    accountId: string;
    appUrl: string;
    consentVersion?: string;
    cap?: number;
  },
): Promise<SignupResult> {
  const {
    phone,
    name,
    timeZone = "America/New_York",
    authUserId,
    accountId,
    appUrl,
    consentVersion = "v1",
    cap = PILOT_NUMBER_CAP,
  } = input;
  const now = app.now();

  const reserved = await app.db
    .system(async (tx) => {
      // Check if this phone already has a workspace/provision underway.
      const [existingUser] = await tx
        .select({ id: users.id, status: users.status })
        .from(users)
        .where(eq(users.phone, phone))
        .limit(1);

      let userId = existingUser?.id;
      let tenantId: string | undefined;
      if (userId) {
        const [existingTenant] = await tx
          .select({ id: tenants.id })
          .from(tenants)
          .where(and(eq(tenants.userId, userId), eq(tenants.status, "active")))
          .limit(1);
        tenantId = existingTenant?.id;
      }

      if (tenantId) {
        const key = `tenant:${tenantId}`;
        const [existingProv] = await tx
          .select({
            senderNumber: provisions.senderNumber,
            finishedAt: provisions.finishedAt,
          })
          .from(provisions)
          .where(eq(provisions.key, key));
        if (existingProv?.senderNumber) {
          return {
            ok: true as const,
            tenantId,
            userId: userId!,
            senderNumber: existingProv.senderNumber,
            provisionKey: key,
            ready: Boolean(existingProv.finishedAt),
            alreadyCreated: true,
          };
        }
      }

      // A login can point to one user only, so take it off the one that was deleted.
      if (authUserId)
        await tx
          .update(users)
          .set({ authUserId: null })
          .where(
            and(
              eq(users.authUserId, authUserId),
              eq(users.status, "disabled"),
              ...(userId ? [ne(users.id, userId)] : []),
            ),
          );

      // Create routing rows inside the same transaction so we can reserve a number atomically;
      // if the pool is full we throw a sentinel to roll back the new rows cleanly.
      if (!userId) {
        const [u] = await tx
          .insert(users)
          .values({
            name,
            phone,
            timeZone,
            ...(authUserId && { authUserId }),
          })
          .returning({ id: users.id });
        userId = u!.id;
      } else if (existingUser?.status === "disabled") {
        await tx
          .update(users)
          .set({
            status: "active",
            name,
            timeZone,
            authUserId: authUserId ?? null,
          })
          .where(eq(users.id, userId));
      } else if (authUserId) {
        await tx.update(users).set({ authUserId }).where(eq(users.id, userId));
      }
      if (!tenantId) {
        const [ws] = await tx
          .insert(workspaces)
          .values({ name: `${name}'s workspace` })
          .returning({ id: workspaces.id });
        const [t] = await tx
          .insert(tenants)
          .values({ userId, workspaceId: ws!.id })
          .returning({ id: tenants.id });
        tenantId = t!.id;
      }

      const slot = await reserveNumberInTx(tx, {
        accountId,
        tenantId,
        now,
        cap,
      });
      if (!slot.ok) {
        // Throw to roll back newly created user/workspace/tenant rows cleanly.
        throw new PoolExhaustedSignal();
      }

      const provisionKey = `tenant:${tenantId}`;
      await tx
        .insert(provisions)
        .values({ key: provisionKey, tenantId, senderNumber: slot.phone })
        .onConflictDoUpdate({
          target: provisions.key,
          set: { senderNumber: slot.phone },
        });

      await enqueue(tx, {
        kind: "provision_agent",
        tenantId,
        payload: { provisionKey, accountId, appUrl },
        runAt: now,
        dedupeKey: `provision:${provisionKey}`,
      });

      return {
        ok: true as const,
        tenantId,
        userId,
        senderNumber: slot.phone,
        provisionKey,
        ready: false,
        alreadyCreated: false,
      };
    })
    .catch((error: unknown) => {
      if (error instanceof PoolExhaustedSignal) return { ok: false as const };
      throw error;
    });

  if (!reserved.ok) {
    await addToWaitlist(app.db, { phone, name, timeZone, now });
    return { status: "waitlisted" };
  }

  if (!reserved.alreadyCreated) {
    await app.db.tenant(reserved.tenantId, (tx) =>
      tx.insert(consents).values({
        tenantId: reserved.tenantId,
        channel: "sms",
        version: consentVersion,
        grantedAt: now,
      }),
    );
  }

  return {
    status: "provisioning",
    tenantId: reserved.tenantId,
    userId: reserved.userId,
    senderNumber: reserved.senderNumber,
    provisionKey: reserved.provisionKey,
    ready: reserved.ready,
  };
}

/** Whether one of these tenants has a live agent. Pass only the caller's own tenants. */
export async function isAgentReady(
  app: App,
  tenantIds: string[],
): Promise<boolean> {
  if (tenantIds.length === 0) return false;
  const rows = await app.db.system((tx) =>
    tx
      .select({ key: provisions.key })
      .from(provisions)
      .where(
        and(
          inArray(provisions.tenantId, tenantIds),
          isNotNull(provisions.finishedAt),
        ),
      )
      .limit(1),
  );
  return rows.length > 0;
}

/** Resumable worker job handler for `provision_agent`. */
export async function runProvisionJob(
  app: App,
  payload: { provisionKey: string; accountId: string; appUrl: string },
): Promise<void> {
  const row = await findProvision(app, payload.provisionKey);
  if (!row || row.finishedAt) return;
  if (!row.senderNumber)
    throw new Error(`Provision ${payload.provisionKey} has no sender number.`);

  await provisionAgent(app, payload.provisionKey, {
    appUrl: payload.appUrl,
    accountId: payload.accountId,
    definition: {
      name: "Personal Assistant",
      ...loadAgentDefinition(app.tools),
      channels: {
        sender_ids: [row.senderNumber],
        numbers_on_demand: false,
        templates_on_demand: false,
      },
      models: {
        orchestrator: {
          provider: "anthropic",
          model: "claude-sonnet-5-6",
          key_source: "sent",
        },
      },
      limits: { lifetime: { type: "continuous" } },
    },
  });
  await markNumberAssigned(app.db, row.senderNumber, row.tenantId);
}

class PoolExhaustedSignal extends Error {}
