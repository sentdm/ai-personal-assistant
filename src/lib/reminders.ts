import "server-only";
import { eq } from "drizzle-orm";
import type { App } from "@/lib/app";
import type { Tx } from "@/lib/db/client";
import { reminders } from "@/lib/db/schema";
import { nextCron, parseCron } from "@/lib/instinct";
import { enqueue } from "@/lib/jobs/queue";
import type { McpConnection } from "@/lib/mcp/auth";
import { formatTime } from "@/lib/time";
import { requestWake } from "@/lib/wakes";

/** Queue one run. The job names the time it is for, so a changed reminder ignores it. */
export function scheduleReminder(
  tx: Tx,
  reminder: { id: string; tenantId: string; connectionId: string; at: Date },
): Promise<void> {
  const { id, tenantId, connectionId, at } = reminder;
  const time = at.toISOString();
  return enqueue(tx, {
    kind: "fire_reminder",
    tenantId,
    payload: { connectionId, reminderId: id, at: time },
    runAt: at,
    dedupeKey: `reminder:${id}:${time}`,
  });
}

/**
 * Wake the agent for a reminder that is due and queue the next run, in one transaction. With
 * no `connection`, access has ended: the schedule moves on but nothing is sent.
 */
export async function fireReminder(
  app: App,
  tenantId: string,
  connection: McpConnection | undefined,
  run: { connectionId: string; reminderId: string; at: string },
): Promise<void> {
  const now = app.now();
  await app.db.tenant(tenantId, async (tx) => {
    const [reminder] = await tx
      .select()
      .from(reminders)
      .where(eq(reminders.id, run.reminderId))
      .for("update");
    // It was cancelled, or this run already happened.
    if (reminder?.nextRunAt?.toISOString() !== run.at) return;
    const { id, text, cron, timeZone, nextRunAt } = reminder;

    // Counted from now, so runs missed while the worker was down don't all arrive at once.
    const next = cron ? nextCron(parseCron(cron), now, timeZone) : undefined;
    await tx
      .update(reminders)
      .set({ lastRunAt: now, nextRunAt: next ?? null })
      .where(eq(reminders.id, id));
    if (next)
      await scheduleReminder(tx, {
        id,
        tenantId,
        connectionId: run.connectionId,
        at: next,
      });
    if (connection)
      await requestWake(tx, connection, {
        instruction: `The owner asked for this at ${formatTime(nextRunAt!, timeZone)}: "${text}" Do it now and text them once.`,
        reminderId: id,
        now,
      });
  });
}
