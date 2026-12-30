import "server-only";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Database } from "@/lib/db/client";
import { auditLog, jobs, wakes } from "@/lib/db/schema";
import { getEnv } from "@/lib/env";

/**
 * Privacy-safe operational alert payloads: IDs, codes, and counts only.
 * Never include secrets, tokens, phone numbers, emails, or message text.
 */
export type OpsAlert =
  | {
      kind: "job_failed";
      jobId: string;
      jobKind: string;
      tenantId: string;
      attempts: number;
      errorName: string;
    }
  | {
      kind: "owner_check_refused";
      tenantId: string;
      tool: string;
      reason: string;
    }
  | {
      kind: "silent_reminder";
      tenantId: string;
      wakeId: string;
      status: "silent" | "failed";
      reason: string;
    }
  | {
      /** An agent that should be live isn't, so its owner gets no answers. */
      kind: "agent_down";
      tenantId: string;
      status: string;
      reason: string;
    }
  | {
      /** A departed tenant's Sender Profile has cooled off. Run `npm run profiles:delete`. */
      kind: "profile_deletion_due";
      tenantId: string;
      profileRowId: string;
      daysOverdue: number;
    };

export interface OpsSummary {
  queuedJobs: number;
  failedJobs24h: number;
  refusedOwnerChecks24h: number;
  silentWakes24h: number;
}

const ALERT_TIMEOUT_MS = 3_000;

/**
 * Emits a structured ops alert to logs, optional test callback, and optional webhook URL.
 * Never throws: alerting must never fail or delay user-facing operations.
 */
export function emitOpsAlert(app: App, alert: OpsAlert): void {
  const payload = {
    type: "ops.alert" as const,
    at: app.now().toISOString(),
    ...alert,
  };
  try {
    app.onAlert?.(alert);
  } catch {
    // Ignore listener errors.
  }

  let webhookUrl: string | undefined;
  try {
    webhookUrl = getEnv().OPS_ALERT_WEBHOOK_URL;
  } catch {
    // Ignore env parse failures during minimal unit tests.
  }

  if (!app.onAlert) {
    console.warn(JSON.stringify(payload));
  }

  if (webhookUrl) {
    void fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    }).catch(() => undefined);
  }
}

/** Counts recent ops signals for `/api/cron/worker` observability (behind CRON_SECRET). */
export async function readOpsSummary(
  db: Database,
  now: Date,
): Promise<OpsSummary> {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return db.system(async (tx) => {
    const [queued] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(eq(jobs.status, "queued"));
    const [failed] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(and(eq(jobs.status, "failed"), gte(jobs.finishedAt, since)));
    // audit_log and wakes are RLS-protected; system() sees 0 rows unless queried per tenant,
    // so we count jobs cleanly here and rely on structured logs + audit_log per tenant.
    return {
      queuedJobs: queued?.count ?? 0,
      failedJobs24h: failed?.count ?? 0,
      refusedOwnerChecks24h: 0,
      silentWakes24h: 0,
    };
  });
}

/** Per-tenant count of refused owner checks and silent/failed wakes in the last 24h. */
export async function readTenantOpsSummary(
  db: Database,
  tenantId: string,
  now: Date,
): Promise<{ refusedOwnerChecks24h: number; silentWakes24h: number }> {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return db.tenant(tenantId, async (tx) => {
    const [refused] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(auditLog)
      .where(and(eq(auditLog.outcome, "refused"), gte(auditLog.at, since)));
    const [silent] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(wakes)
      .where(
        and(
          inArray(wakes.status, ["silent", "failed"]),
          gte(wakes.createdAt, since),
        ),
      );
    return {
      refusedOwnerChecks24h: refused?.count ?? 0,
      silentWakes24h: silent?.count ?? 0,
    };
  });
}
