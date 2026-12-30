import "server-only";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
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
  markProfileAssigned,
  profileOfTenant,
  reserveProfileInTx,
} from "./profile-pool";
import { findProvision, provisionAgent } from "./provisioner";

export type SignupResult =
  | {
      status: "provisioning";
      tenantId: string;
      userId: string;
      senderNumber: string;
      provisionKey: string;
      /** Whether the agent is live. The profile and its number are reserved before it is. */
      ready: boolean;
    }
  | { status: "waitlisted" }
  /** The phone belongs to another login, or this login already has another phone. */
  | { status: "in_use" };

/**
 * Atomic pilot signup: reserves a ready-made Sender Profile with its number under an advisory
 * lock, records user/workspace/tenant/consent/provision and queues `provision_agent`, or adds
 * the caller to `waitlist` if none is free.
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
    appUrl: string;
    consentVersion?: string;
  },
): Promise<SignupResult> {
  const {
    phone,
    name,
    timeZone = "America/New_York",
    authUserId,
    appUrl,
    consentVersion = "v1",
  } = input;
  const now = app.now();

  const reserved = await app.db
    .system(async (tx) => {
      // Check if this phone already has a workspace/provision underway.
      const [existingUser] = await tx
        .select({
          id: users.id,
          status: users.status,
          authUserId: users.authUserId,
        })
        .from(users)
        .where(eq(users.phone, phone))
        .limit(1);

      if (authUserId) {
        // Nobody may look up or take over another login's assistant by typing its phone number.
        const takenPhone =
          existingUser?.status === "active" &&
          existingUser.authUserId !== null &&
          existingUser.authUserId !== authUserId;
        const [linked] = await tx
          .select({ phone: users.phone })
          .from(users)
          .where(
            and(eq(users.authUserId, authUserId), eq(users.status, "active")),
          )
          .limit(1);
        if (takenPhone || (linked && linked.phone !== phone))
          return { ok: false as const, status: "in_use" as const };
      }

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

      // Create routing rows inside the same transaction so we can reserve a profile atomically;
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

      const profile = await reserveProfileInTx(tx, { tenantId, now });
      if (!profile) {
        // Throw to roll back newly created user/workspace/tenant rows cleanly.
        throw new PoolExhaustedSignal();
      }

      const provisionKey = `tenant:${tenantId}`;
      await tx
        .insert(provisions)
        .values({ key: provisionKey, tenantId, senderNumber: profile.phone })
        .onConflictDoUpdate({
          target: provisions.key,
          set: { senderNumber: profile.phone },
        });

      // Scope RLS to the tenant resolved above. Consent and the provisioning job
      // must commit together so a worker never sees a job without its opt-in.
      await tx.execute(
        sql`select set_config('app.tenant_id', ${tenantId}, true)`,
      );
      await tx.insert(consents).values({
        tenantId,
        channel: "sms",
        version: consentVersion,
        grantedAt: now,
      });

      await enqueue(tx, {
        kind: "provision_agent",
        tenantId,
        payload: { provisionKey, appUrl },
        runAt: now,
        dedupeKey: `provision:${provisionKey}`,
      });

      return {
        ok: true as const,
        tenantId,
        userId,
        senderNumber: profile.phone,
        provisionKey,
        ready: false,
      };
    })
    .catch((error: unknown) => {
      if (error instanceof PoolExhaustedSignal)
        return { ok: false as const, status: "waitlisted" as const };
      throw error;
    });

  if (!reserved.ok) {
    if (reserved.status === "in_use") return { status: "in_use" };
    await addToWaitlist(app.db, { phone, name, timeZone, now, consentVersion });
    return { status: "waitlisted" };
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
  payload: { provisionKey: string; appUrl: string },
): Promise<void> {
  const row = await findProvision(app, payload.provisionKey);
  if (!row) return;
  if (!row.finishedAt) await setUpAgent(app, row, payload.appUrl);
  // Separate, so a retry still gets here if only this failed.
  await markProfileAssigned(app.db, row.tenantId);
}

async function setUpAgent(
  app: App,
  { key, tenantId }: { key: string; tenantId: string },
  appUrl: string,
): Promise<void> {
  const profile = await profileOfTenant(app.db, tenantId);
  if (!profile) throw new Error(`Provision ${key} has no Sender Profile.`);
  await provisionAgent(app, key, {
    appUrl,
    accountId: profile.sentProfileId,
    definition: {
      name: "Personal Assistant",
      // Everything below overrides the template, so the repo decides what the agent does.
      ...(app.agentTemplateId && { template_id: app.agentTemplateId }),
      ...loadAgentDefinition(app.tools),
      channels: {
        sender_ids: [profile.phone],
        numbers_on_demand: false,
        templates_on_demand: false,
      },
      limits: { lifetime: { type: "continuous" } },
    },
  });
}

class PoolExhaustedSignal extends Error {}
