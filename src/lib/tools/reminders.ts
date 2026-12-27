import "server-only";
import { asc, count, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { reminders } from "@/lib/db/schema";
import { nextCron, parseCron } from "@/lib/instinct";
import { readTool, ToolError, writeTool } from "@/lib/mcp/registry";
import { scheduleReminder } from "@/lib/reminders";
import { formatTime, fromLocal } from "@/lib/time";
import { localTime } from "./fields";

const MAX_ACTIVE = 50;

function firstRun(
  args: { at?: string; cron?: string },
  now: Date,
  timeZone: string,
): Date {
  if ((args.at === undefined) === (args.cron === undefined))
    throw new ToolError("Give either at or cron, not both.");
  if (args.at) {
    const at = fromLocal(args.at, timeZone);
    if (at <= now)
      throw new ToolError(
        `That time has passed. It is now ${formatTime(now, timeZone)}.`,
      );
    return at;
  }
  let spec;
  try {
    spec = parseCron(args.cron!);
  } catch (error) {
    throw new ToolError(error instanceof Error ? error.message : "Bad cron.");
  }
  // Every run costs the owner a turn and a text.
  if (spec.minute.size > 1)
    throw new ToolError("A reminder can't repeat more than once an hour.");
  const next = nextCron(spec, now, timeZone);
  if (!next) throw new ToolError("That schedule never comes around.");
  return next;
}

export const reminderCreate = writeTool({
  name: "reminder_create",
  description:
    "Set something to happen later, once or repeatedly. You will be woken then with the text, so write it as an instruction to yourself, such as: Remind them to call Ana. Or: Send the daily brief.",
  input: z.strictObject({
    text: z.string().trim().min(1).max(500),
    at: localTime.optional(),
    cron: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe(
        "For repeats, five fields in the owner's local time. 0 8 * * 1-5 is 8 AM on weekdays.",
      ),
  }),
  prepare({ app, connection }, args) {
    firstRun(args, app.now(), connection.owner.timeZone);
    return { capabilities: ["schedule.manage"], summary: "Set a reminder." };
  },
  async write({ app, connection, writeId }, { text, at, cron }) {
    const { tenantId, connectionId, owner } = connection;
    const now = app.now();
    const nextRunAt = firstRun({ at, cron }, now, owner.timeZone);
    await app.db.tenant(tenantId, async (tx) => {
      const [active] = await tx
        .select({ n: count() })
        .from(reminders)
        .where(isNotNull(reminders.nextRunAt));
      if (active!.n >= MAX_ACTIVE)
        throw new ToolError(
          `There are already ${MAX_ACTIVE} reminders. Cancel one first.`,
        );
      await tx
        .insert(reminders)
        .values({
          id: writeId,
          tenantId,
          text,
          cron,
          timeZone: owner.timeZone,
          nextRunAt,
          createdAt: now,
        })
        .onConflictDoNothing();
      await scheduleReminder(tx, {
        id: writeId,
        tenantId,
        connectionId,
        at: nextRunAt,
      });
    });
    return {
      text: `Set for ${formatTime(nextRunAt, owner.timeZone)}${cron ? ", then repeating" : ""} (id ${writeId}).`,
    };
  },
});

export const reminderList = readTool({
  name: "reminder_list",
  description: "List the reminders that are still to come, with their ids.",
  input: z.strictObject({}),
  prepare: () => ({
    capabilities: ["schedule.manage"],
    summary: "List reminders.",
  }),
  async read({ app, connection }) {
    const rows = await app.db.tenant(connection.tenantId, (tx) =>
      tx
        .select()
        .from(reminders)
        .where(isNotNull(reminders.nextRunAt))
        .orderBy(asc(reminders.nextRunAt)),
    );
    if (rows.length === 0) return "No reminders are set.";
    return rows
      .map(
        (r) =>
          `- ${formatTime(r.nextRunAt!, r.timeZone)}${r.cron ? ` and repeating (${r.cron})` : ""}: ${r.text} (id ${r.id})`,
      )
      .join("\n");
  },
});

export const reminderCancel = writeTool({
  name: "reminder_cancel",
  description: "Cancel a reminder. Find its id with reminder_list first.",
  input: z.strictObject({ id: z.uuid() }),
  prepare: (_context, { id }) => ({
    capabilities: ["schedule.manage"],
    summary: "Cancel a reminder.",
    target: id,
  }),
  async write({ app, connection }, { id }) {
    const gone = await app.db.tenant(connection.tenantId, (tx) =>
      tx.delete(reminders).where(eq(reminders.id, id)).returning(),
    );
    if (!gone[0]) throw new ToolError("There is no reminder with that id.");
    return { text: `Cancelled: ${gone[0].text}` };
  },
});
