import "server-only";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { App } from "@/lib/app";
import { audit } from "@/lib/audit";
import { revokeAllTenantIntegrations } from "@/lib/composio/integrations";
import {
  actions,
  agents,
  approvals,
  authSession,
  consents,
  contacts,
  credentials,
  fakeEmails,
  fakeEvents,
  fileLinks,
  generatedFiles,
  integrations,
  jobs,
  memories,
  providerWrites,
  provisions,
  receipts,
  reminders,
  seenAddresses,
  sessions,
  tenants,
  users,
  wakes,
} from "@/lib/db/schema";
import { SentApiError } from "@/lib/sent/errors";
import { profileOfTenant, releaseProfile } from "./profile-pool";

export interface TeardownResult {
  tenantId: string;
  deletedAgentId: string | null;
  /** Still on their Sender Profile, which an operator deletes after it cools off. */
  coolingNumber: string | null;
}

/**
 * Retire one tenant cleanly in architecture-plan order:
 * 1. Immediately disable agent/tenant/user and revoke web sessions so no credential works.
 * 2. Cancel queued jobs, deny pending approvals, and delete encrypted external credentials.
 * 3. Revoke/delete MCP server, stop and delete the Sent agent (which removes its webhook).
 * 4. Let the tenant's Sender Profile cool off. An operator script deletes it later.
 * 5. Erase private tenant data (keeping immutable audit_log rows).
 */
export async function teardownTenant(
  app: App,
  options: { tenantId: string; now?: Date; coolingMs?: number },
): Promise<TeardownResult> {
  const { tenantId, coolingMs } = options;
  const now = options.now ?? app.now();

  // 1. Fail-closed immediately: disable routing records and sessions.
  const target = await app.db.system(async (tx) => {
    const [tenant] = await tx
      .select({ id: tenants.id, userId: tenants.userId })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    if (!tenant) return undefined;

    await tx
      .update(tenants)
      .set({ status: "revoked" })
      .where(eq(tenants.id, tenantId));

    const agentRows = await tx
      .update(agents)
      .set({ status: "disabled" })
      .where(eq(agents.tenantId, tenantId))
      .returning({
        accountId: agents.sentAccountId,
        sentAgentId: agents.sentAgentId,
      });

    const [prov] = await tx
      .select({
        sentAgentId: provisions.sentAgentId,
        mcpServerId: provisions.mcpServerId,
      })
      .from(provisions)
      .where(eq(provisions.tenantId, tenantId));

    // Disable the user only if they have no other active workspace memberships.
    const otherActive = await tx
      .select({ id: tenants.id })
      .from(tenants)
      .where(
        and(
          eq(tenants.userId, tenant.userId),
          ne(tenants.id, tenantId),
          eq(tenants.status, "active"),
        ),
      )
      .limit(1);
    if (otherActive.length === 0) {
      const [disabledUser] = await tx
        .update(users)
        .set({ status: "disabled" })
        .where(eq(users.id, tenant.userId))
        .returning({ authUserId: users.authUserId });
      await tx
        .update(sessions)
        .set({ revokedAt: now })
        .where(eq(sessions.userId, tenant.userId));
      if (disabledUser?.authUserId) {
        await tx
          .delete(authSession)
          .where(eq(authSession.userId, disabledUser.authUserId));
      }
    }

    // Cancel every queued or running job for this tenant.
    await tx
      .update(jobs)
      .set({ status: "failed", lastError: "tenant_deleted", finishedAt: now })
      .where(
        and(
          eq(jobs.tenantId, tenantId),
          // Running this again must not lose the reminder to delete their profile.
          ne(jobs.kind, "profile_deletion_due"),
          inArray(jobs.status, ["queued", "running"]),
        ),
      );

    return {
      accountId: agentRows[0]?.accountId,
      sentAgentId: agentRows[0]?.sentAgentId ?? prov?.sentAgentId ?? null,
      mcpServerId: prov?.mcpServerId ?? null,
    };
  });

  if (!target) return { tenantId, deletedAgentId: null, coolingNumber: null };

  // 2. Deny pending approvals/actions, revoke Composio connected accounts, and wipe credentials.
  await revokeAllTenantIntegrations(app, tenantId);
  await app.db.tenant(tenantId, async (tx) => {
    await tx
      .update(approvals)
      .set({ status: "denied" })
      .where(eq(approvals.status, "pending"));
    await tx
      .update(actions)
      .set({ status: "denied", updatedAt: now })
      .where(eq(actions.status, "pending"));
    await tx.delete(credentials);
  });

  // 3. Remove MCP server, stop agent, and delete agent on Sent (cascade deletes webhook).
  let deletedAgentId: string | null = null;
  if (target.sentAgentId) {
    const agentId = target.sentAgentId;
    // Setup may have stopped before our own row for the agent existed.
    const accountId =
      target.accountId ??
      (await profileOfTenant(app.db, tenantId))?.sentProfileId;
    if (!accountId) throw new Error("The agent has no Sender Profile.");
    const sent = await app.sentFor(accountId);
    try {
      const live = await sent.agents.get(agentId);
      const serverIds = new Set(
        (live.connected_mcp_servers ?? []).map((s) => s.server_id),
      );
      if (target.mcpServerId) serverIds.add(target.mcpServerId);
      for (const serverId of serverIds) {
        // L7 proved empty-grant applies immediately before server deletion.
        await sent.mcpServers
          .setGrant(
            agentId,
            serverId,
            { tools: [] },
            {
              idempotencyKey: `td-revoke-${tenantId.slice(0, 8)}-${serverId.slice(0, 8)}`,
            },
          )
          .catch(ignoreNotFound);
        await sent.mcpServers.delete(agentId, serverId).catch(ignoreNotFound);
      }
      if (live.status === "live" || live.status === "paused") {
        await sent.agents
          .stop(agentId, { idempotencyKey: `td-stop-${tenantId}` })
          .catch(ignoreNotFound);
      }
      await sent.agents.delete(agentId).catch(ignoreNotFound);
      deletedAgentId = agentId;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  // 4. The agent is gone, so nothing uses the profile any more.
  const coolingNumber =
    (await releaseProfile(app.db, { tenantId, now, coolingMs })) ?? null;

  // 5. Erase tenant private data while keeping immutable audit_log trail.
  await app.db.tenant(tenantId, async (tx) => {
    await tx.delete(memories);
    await tx.delete(contacts);
    await tx.delete(approvals);
    await tx.delete(actions);
    await tx.delete(receipts);
    await tx.delete(reminders);
    await tx.delete(wakes);
    await tx.delete(seenAddresses);
    await tx.delete(consents);
    await tx.delete(generatedFiles);
    await tx.delete(integrations);
    await tx.delete(providerWrites);
    await tx.delete(fakeEvents);
    await tx.delete(fakeEmails);
    await audit(tx, {
      tenantId,
      at: now,
      event: "tenant.teardown",
      outcome: "ok",
    });
  });

  await app.db.system(async (tx) => {
    await tx.delete(fileLinks).where(eq(fileLinks.tenantId, tenantId));
    await tx.delete(provisions).where(eq(provisions.tenantId, tenantId));
    await tx.delete(agents).where(eq(agents.tenantId, tenantId));
  });

  return { tenantId, deletedAgentId, coolingNumber };
}

function isNotFound(error: unknown): boolean {
  return error instanceof SentApiError && error.status === 404;
}

function ignoreNotFound(error: unknown): void {
  if (!isNotFound(error)) throw error;
}
