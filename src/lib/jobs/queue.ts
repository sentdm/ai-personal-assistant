import "server-only";
import { eq, sql } from "drizzle-orm";
import type { Database, Tx } from "@/lib/db/client";
import { jobs } from "@/lib/db/schema";

/** What each kind of job carries. IDs and times only: this table isn't tenant-protected. */
export interface JobPayloads {
  stop_instance: { connectionId: string; agentId: string; instanceId: string };
  /** Find out who is connected, when the owner check couldn't. */
  sort_conversations: { connectionId: string };
  execute_action: { connectionId: string; actionId: string };
  report_action: { connectionId: string; actionId: string };
  fire_reminder: { connectionId: string; reminderId: string; at: string };
  /** `key` is the ID of the change that made the context out of date. */
  refresh_context: { connectionId: string; key: string };
  send_wake: { connectionId: string; wakeId: string; attempt: number };
  /**
   * `until` is when to stop waiting for the turn. `instanceId` is the conversation that was
   * woken, which may have ended and been replaced since.
   */
  check_wake: {
    connectionId: string;
    wakeId: string;
    attempt: number;
    until: string;
    instanceId?: string;
  };
  /** `alerted` means the operator already knows that this agent is down. */
  check_agent: { connectionId: string; alerted: boolean };
  /** `instanceId` is the owner's conversation that ended. */
  reopen_owner: { connectionId: string; instanceId: string };
  provision_agent: { provisionKey: string; appUrl: string };
  /** Texts already work by then. */
  turn_on_calls: { connectionId: string };
  /** `profileRowId` is ours, from `sender_profiles`. */
  profile_deletion_due: { profileRowId: string; daysOverdue: number };
}
export type JobKind = keyof JobPayloads;
export type Job = {
  [K in JobKind]: {
    id: string;
    tenantId: string;
    kind: K;
    payload: JobPayloads[K];
    attempts: number;
    maxAttempts: number;
  };
}[JobKind];

/** A worker that dies holding a job loses it after this long. */
const LEASE_MS = 60_000;

/** Queue a job in the caller's transaction, so it exists only if the change it follows does. */
export async function enqueue<K extends JobKind>(
  tx: Tx,
  job: {
    kind: K;
    tenantId: string;
    payload: JobPayloads[K];
    runAt: Date;
    /** Queuing the same key again keeps the first job. */
    dedupeKey: string;
    /** Run a finished job with this key once more. */
    again?: boolean;
  },
): Promise<void> {
  const { again, ...values } = job;
  const insert = tx.insert(jobs).values(values);
  if (!again) {
    await insert.onConflictDoNothing({ target: jobs.dedupeKey });
    return;
  }
  await insert.onConflictDoUpdate({
    target: jobs.dedupeKey,
    set: {
      status: "queued",
      runAt: job.runAt,
      attempts: 0,
      lastError: null,
      finishedAt: null,
    },
    setWhere: sql`${jobs.status} in ('done', 'failed')`,
  });
}

/** End a conversation that isn't the owner's. Sent then ignores that phone. */
export async function enqueueStop(
  tx: Tx,
  agent: { connectionId: string; tenantId: string; agentId: string },
  instanceId: string,
  now: Date,
  options: { again?: boolean } = {},
): Promise<void> {
  const { connectionId, tenantId, agentId } = agent;
  await enqueue(tx, {
    kind: "stop_instance",
    tenantId,
    payload: { connectionId, agentId, instanceId },
    runAt: now,
    dedupeKey: `stop:${instanceId}`,
    ...options,
  });
}

/** Stop everyone but the owner, and find the owner's conversation if we lost track of it. */
export function enqueueSorting(
  tx: Tx,
  { connectionId, tenantId }: { connectionId: string; tenantId: string },
  now: Date,
): Promise<void> {
  return enqueue(tx, {
    kind: "sort_conversations",
    tenantId,
    payload: { connectionId },
    runAt: now,
    dedupeKey: `sort:${connectionId}`,
    again: true,
  });
}

/** Take the next due job. Two workers never get the same one. */
export async function claim(db: Database, now: Date): Promise<Job | undefined> {
  const at = now.toISOString();
  const lease = new Date(now.getTime() + LEASE_MS).toISOString();
  const { rows } = await db.system((tx) =>
    tx.execute<Record<string, unknown>>(sql`
      update jobs set status = 'running', attempts = attempts + 1, lease_until = ${lease}
      where id = (
        select id from jobs
        where (status = 'queued' and run_at <= ${at})
           or (status = 'running' and lease_until < ${at})
        order by run_at
        for update skip locked
        limit 1
      )
      returning id, tenant_id as "tenantId", kind, payload, attempts,
                max_attempts as "maxAttempts"`),
  );
  return rows[0] as unknown as Job | undefined;
}

export async function finish(
  db: Database,
  job: Job,
  now: Date,
  failure?: { name: string; retry: boolean },
): Promise<void> {
  const retry = failure?.retry === true;
  await db.system((tx) =>
    tx
      .update(jobs)
      .set({
        status: retry ? "queued" : failure ? "failed" : "done",
        // 5, 10, 20, 40 seconds.
        ...(retry && {
          runAt: new Date(now.getTime() + 5_000 * 2 ** (job.attempts - 1)),
        }),
        leaseUntil: null,
        lastError: failure?.name ?? null,
        finishedAt: retry ? null : now,
      })
      .where(eq(jobs.id, job.id)),
  );
}
