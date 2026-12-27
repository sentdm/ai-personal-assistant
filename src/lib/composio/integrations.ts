import "server-only";
import { and, eq, inArray, like } from "drizzle-orm";
import type { App } from "@/lib/app";
import { audit } from "@/lib/audit";
import {
  actions,
  approvals,
  integrations,
  jobs,
  providerWrites,
} from "@/lib/db/schema";
import type { ComposioClient, ComposioToolkit } from "./client";

export interface ComposioRuntime {
  client: ComposioClient;
  authConfigs: Partial<Record<ComposioToolkit, string>>;
  integrationsUrl: string;
}

export interface IntegrationStatus {
  toolkit: ComposioToolkit;
  configured: boolean;
  status: "disconnected" | "pending" | "active" | "expired" | "revoked";
  connectedAccountId: string | null;
  connectedAt: string | null;
}

const TOOL_PREFIX: Record<ComposioToolkit, string> = {
  googlecalendar: "calendar_%",
  gmail: "email_%",
};

export function toolkitLabel(toolkit: ComposioToolkit): string {
  return toolkit === "googlecalendar" ? "Google Calendar" : "Gmail";
}

export async function listTenantIntegrations(
  app: App,
  tenantId: string,
  options: { syncPending?: boolean } = {},
): Promise<IntegrationStatus[]> {
  const rows = await app.db.tenant(tenantId, (tx) =>
    tx.select().from(integrations),
  );
  const byToolkit = new Map(rows.map((r) => [r.toolkit, r]));

  if (options.syncPending && app.composio) {
    for (const row of rows) {
      if (row.status !== "pending") continue;
      try {
        const remote = await app.composio.client.getConnectedAccount(
          row.connectedAccountId,
        );
        if (!remote) continue;
        const mapped = mapRemoteStatus(remote.status);
        if (mapped && mapped !== row.status) {
          const now = app.now();
          const [updated] = await app.db.tenant(tenantId, (tx) =>
            tx
              .update(integrations)
              .set({
                status: mapped,
                ...(mapped === "active" && { connectedAt: now }),
                updatedAt: now,
              })
              .where(eq(integrations.id, row.id))
              .returning(),
          );
          if (updated) byToolkit.set(updated.toolkit, updated);
        }
      } catch {
        // Keep current DB status if Composio lookup fails transiently.
      }
    }
  }

  return (["googlecalendar", "gmail"] as const).map((toolkit) => {
    const row = byToolkit.get(toolkit);
    return {
      toolkit,
      configured: Boolean(app.composio?.authConfigs[toolkit]),
      status: row?.status ?? "disconnected",
      connectedAccountId: row?.connectedAccountId ?? null,
      connectedAt: row?.connectedAt?.toISOString() ?? null,
    };
  });
}

export async function startIntegrationConnect(
  app: App,
  input: { tenantId: string; toolkit: ComposioToolkit; callbackUrl: string },
): Promise<{ redirectUrl: string; connectedAccountId: string }> {
  const { tenantId, toolkit, callbackUrl } = input;
  const authConfigId = app.composio?.authConfigs[toolkit];
  if (!app.composio || !authConfigId) {
    throw new Error(`${toolkitLabel(toolkit)} integration is not configured.`);
  }

  // If replacing an existing connection for this toolkit, revoke the old one first.
  const [existing] = await app.db.tenant(tenantId, (tx) =>
    tx
      .select()
      .from(integrations)
      .where(eq(integrations.toolkit, toolkit))
      .limit(1),
  );
  if (existing) {
    await app.composio.client
      .deleteConnectedAccount(existing.connectedAccountId)
      .catch(() => undefined);
  }

  const link = await app.composio.client.createLink({
    authConfigId,
    userId: tenantId,
    callbackUrl,
  });

  const now = app.now();
  await app.db.tenant(tenantId, async (tx) => {
    await tx
      .insert(integrations)
      .values({
        tenantId,
        toolkit,
        authConfigId,
        connectedAccountId: link.connected_account_id,
        status: "pending",
        connectedAt: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [integrations.tenantId, integrations.toolkit],
        set: {
          authConfigId,
          connectedAccountId: link.connected_account_id,
          status: "pending",
          connectedAt: null,
          updatedAt: now,
        },
      });
    await audit(tx, {
      tenantId,
      at: now,
      event: "integration.connect_started",
      outcome: "ok",
      reason: toolkit,
    });
  });

  return {
    redirectUrl: link.redirect_url,
    connectedAccountId: link.connected_account_id,
  };
}

export type CompleteConnectResult =
  | { ok: true; status: "active" | "pending" }
  | {
      ok: false;
      reason: "not_configured" | "not_found" | "mismatch" | "failed";
    };

/**
 * Verifies the tenant's own pending Composio connected account server-side.
 * Never accepts a `connected_account_id` from callback query parameters.
 */
export async function completeIntegrationConnect(
  app: App,
  input: { tenantId: string; toolkit: ComposioToolkit },
): Promise<CompleteConnectResult> {
  const { tenantId, toolkit } = input;
  const authConfigId = app.composio?.authConfigs[toolkit];
  if (!app.composio || !authConfigId)
    return { ok: false, reason: "not_configured" };

  const [row] = await app.db.tenant(tenantId, (tx) =>
    tx
      .select()
      .from(integrations)
      .where(eq(integrations.toolkit, toolkit))
      .limit(1),
  );
  if (!row) return { ok: false, reason: "not_found" };

  const remote = await app.composio.client.getConnectedAccount(
    row.connectedAccountId,
  );
  if (!remote) return { ok: false, reason: "not_found" };

  // Enforce strict tenant isolation: verify Composio's user_id and auth_config match our tenant row.
  if (remote.user_id && remote.user_id !== tenantId) {
    return { ok: false, reason: "mismatch" };
  }
  if (remote.auth_config?.id && remote.auth_config.id !== authConfigId) {
    return { ok: false, reason: "mismatch" };
  }

  const mapped = mapRemoteStatus(remote.status);
  const now = app.now();
  if (mapped === "active") {
    await app.db.tenant(tenantId, async (tx) => {
      await tx
        .update(integrations)
        .set({ status: "active", connectedAt: now, updatedAt: now })
        .where(eq(integrations.id, row.id));
      await audit(tx, {
        tenantId,
        at: now,
        event: "integration.connected",
        outcome: "ok",
        reason: toolkit,
      });
    });
    return { ok: true, status: "active" };
  }

  if (mapped === "pending") return { ok: true, status: "pending" };

  await app.db.tenant(tenantId, (tx) =>
    tx
      .update(integrations)
      .set({ status: mapped ?? "expired", updatedAt: now })
      .where(eq(integrations.id, row.id)),
  );
  return { ok: false, reason: "failed" };
}

/**
 * Disconnects one toolkit for the authenticated tenant:
 * 1. Revokes/deletes the Composio connected account via API.
 * 2. Removes local integration + write-journal rows under forced RLS.
 * 3. Denies pending approvals/actions and cancels queued jobs for that provider.
 */
export async function disconnectIntegration(
  app: App,
  input: { tenantId: string; toolkit: ComposioToolkit },
): Promise<{ disconnected: boolean; cancelledActions: number }> {
  const { tenantId, toolkit } = input;
  const now = app.now();

  const [existing] = await app.db.tenant(tenantId, (tx) =>
    tx
      .select()
      .from(integrations)
      .where(eq(integrations.toolkit, toolkit))
      .limit(1),
  );

  if (existing && app.composio) {
    await app.composio.client.deleteConnectedAccount(
      existing.connectedAccountId,
    );
  }

  const cancelledIds = await app.db.tenant(tenantId, async (tx) => {
    await tx.delete(integrations).where(eq(integrations.toolkit, toolkit));
    await tx.delete(providerWrites).where(eq(providerWrites.provider, toolkit));

    const cancelled = await tx
      .update(actions)
      .set({
        status: "denied",
        result: `Cancelled because ${toolkitLabel(toolkit)} was disconnected.`,
        updatedAt: now,
      })
      .where(
        and(
          like(actions.tool, TOOL_PREFIX[toolkit]),
          inArray(actions.status, ["pending", "approved"]),
        ),
      )
      .returning({ id: actions.id });

    if (cancelled.length > 0) {
      const ids = cancelled.map((c) => c.id);
      await tx
        .update(approvals)
        .set({ status: "denied" })
        .where(
          and(inArray(approvals.id, ids), eq(approvals.status, "pending")),
        );
    }

    await audit(tx, {
      tenantId,
      at: now,
      event: "integration.disconnected",
      outcome: "ok",
      reason: toolkit,
    });
    return cancelled.map((c) => c.id);
  });

  if (cancelledIds.length > 0) {
    const dedupeKeys = cancelledIds.flatMap((id) => [
      `action:${id}`,
      `report:${id}`,
    ]);
    await app.db.system((tx) =>
      tx
        .update(jobs)
        .set({
          status: "failed",
          lastError: "integration_disconnected",
          finishedAt: now,
        })
        .where(
          and(
            eq(jobs.tenantId, tenantId),
            inArray(jobs.dedupeKey, dedupeKeys),
            inArray(jobs.status, ["queued", "running"]),
          ),
        ),
    );
  }

  return {
    disconnected: Boolean(existing),
    cancelledActions: cancelledIds.length,
  };
}

/** Revokes every Composio connected account held by a tenant during `/account` teardown. */
export async function revokeAllTenantIntegrations(
  app: App,
  tenantId: string,
): Promise<string[]> {
  const rows = await app.db.tenant(tenantId, (tx) =>
    tx.select().from(integrations),
  );
  const revoked: string[] = [];
  if (app.composio) {
    for (const row of rows) {
      await app.composio.client.deleteConnectedAccount(row.connectedAccountId);
      revoked.push(row.connectedAccountId);
    }
  }
  await app.db.tenant(tenantId, async (tx) => {
    await tx.delete(integrations);
    await tx.delete(providerWrites);
  });
  return revoked;
}

function mapRemoteStatus(
  status: string,
): "pending" | "active" | "expired" | "revoked" | undefined {
  switch (status.toUpperCase()) {
    case "ACTIVE":
      return "active";
    case "INITIALIZING":
    case "INITIATED":
    case "PENDING":
      return "pending";
    case "EXPIRED":
    case "FAILED":
      return "expired";
    case "REVOKED":
    case "INACTIVE":
      return "revoked";
    default:
      return undefined;
  }
}
