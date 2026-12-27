import "server-only";
import { z } from "zod";
import type { Capability } from "@/lib/instinct";
import { wrapUntrusted } from "@/lib/instinct";
import {
  readTool,
  ToolError,
  writeTool,
  type Prepared,
  type ToolContext,
  type WriteContext,
  type Written,
} from "@/lib/mcp/registry";
import { provider } from "@/lib/providers";
import type { CalendarEvent, EventChanges } from "@/lib/providers/calendar";
import {
  addDays,
  formatClock,
  formatDay,
  formatSpan,
  formatTime,
  fromLocal,
  localDay,
} from "@/lib/time";
import { emailAddress, localDate, localTime } from "./fields";

const MINUTE = 60_000;
const minutes = z
  .int()
  .min(5)
  .max(24 * 60);
const eventId = z.string().min(1).max(1024);
const clock = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be like 09:00");

const zoneOf = (context: ToolContext) => context.connection.owner.timeZone;
const calendarOf = ({ app, connection }: ToolContext) =>
  provider(app.providers, "calendar")(connection.tenantId);

/** The agent may not know the date, so every answer about time starts with it. */
const nowLine = (context: ToolContext) =>
  `It is now ${formatTime(context.app.now(), zoneOf(context))}.`;

function describe(event: CalendarEvent, timeZone: string): string {
  const { title, startsAt, endsAt, location, guests } = event;
  return [
    `"${title}", ${formatSpan(startsAt, endsAt, timeZone)}`,
    location && `at ${location}`,
    guests.length > 0 && `with ${guests.join(", ")}`,
  ]
    .filter(Boolean)
    .join(", ");
}

async function find(context: ToolContext, id: string): Promise<CalendarEvent> {
  const event = await calendarOf(context).get(id);
  if (!event || event.cancelled)
    throw new ToolError("There is no event with that id.");
  return event;
}

/** Changing an event with guests reaches other people, so the owner is asked first. */
function change(event: CalendarEvent, summary: string): Prepared {
  // Say so now, or the owner would approve something that can't happen.
  if (!event.editable)
    throw new ToolError(
      "Someone else organizes that event, so it can't be changed here. The owner has to ask them.",
    );
  const capabilities: Capability[] = ["calendar.write"];
  if (event.guests.length > 0) capabilities.push("plans.commit");
  return {
    capabilities,
    summary,
    target: event.id,
    targetVersion: event.version,
  };
}

async function update(
  context: WriteContext,
  id: string,
  changes: EventChanges,
): Promise<CalendarEvent> {
  if (context.targetVersion === undefined)
    throw new Error("The event's version is missing.");
  return calendarOf(context).update(
    context.writeId,
    id,
    context.targetVersion,
    changes,
  );
}

const undo = {
  capabilities: ["calendar.write"] satisfies Capability[],
  async run(context: WriteContext, data: Record<string, unknown>) {
    const { id, version, startsAt, endsAt, cancelled } = z
      .object({
        id: z.string(),
        version: z.string(),
        startsAt: z.coerce.date().optional(),
        endsAt: z.coerce.date().optional(),
        cancelled: z.boolean().optional(),
      })
      .parse(data);
    const event = await calendarOf(context).update(
      context.writeId,
      id,
      version,
      { startsAt, endsAt, cancelled },
    );
    return cancelled
      ? `Removed "${event.title}" from the calendar.`
      : `Back to ${describe(event, zoneOf(context))}.`;
  },
};

export const calendarList = readTool({
  name: "calendar_list",
  needs: "calendar",
  description:
    "List the owner's calendar events, with the id each one needs for a change. It also says what day and time it is now.",
  input: z.strictObject({
    from: localDate.optional().describe("First day. Leave out for today."),
    days: z.int().min(1).max(31).default(1),
  }),
  prepare: () => ({
    capabilities: ["calendar.read"],
    summary: "Look at the calendar.",
  }),
  async read(context, { from, days }) {
    const timeZone = zoneOf(context);
    const first = from ?? localDay(context.app.now(), timeZone);
    const events = await calendarOf(context).list(
      fromLocal(`${first}T00:00`, timeZone),
      fromLocal(`${addDays(first, days)}T00:00`, timeZone),
    );
    if (events.length === 0)
      return `${nowLine(context)}\nNothing on the calendar for those days.`;
    // Other people write invitations, so titles and places aren't the owner's words.
    const lines = events.map((e) => `- ${describe(e, timeZone)} (id ${e.id})`);
    return `${nowLine(context)}\n${wrapUntrusted(lines.join("\n"), "calendar")}`;
  },
});

export const calendarFree = readTool({
  name: "calendar_free",
  needs: "calendar",
  description:
    "Find when the owner is free, between two times of day. It also says what day and time it is now.",
  input: z.strictObject({
    from: localDate.optional().describe("First day. Leave out for today."),
    days: z.int().min(1).max(14).default(1),
    minutes: minutes.default(30).describe("The shortest gap worth listing."),
    day_start: clock.default("09:00"),
    day_end: clock.default("18:00"),
  }),
  prepare: () => ({
    capabilities: ["calendar.freebusy"],
    summary: "Look for free time.",
  }),
  async read(context, { from, days, minutes, day_start, day_end }) {
    const timeZone = zoneOf(context);
    const now = context.app.now();
    const first = from ?? localDay(now, timeZone);
    const dates = Array.from({ length: days }, (_, i) => addDays(first, i));
    const listed = await calendarOf(context).list(
      fromLocal(`${first}T00:00`, timeZone),
      fromLocal(`${addDays(first, days)}T00:00`, timeZone),
    );
    const events = listed.filter((event) => event.busy);
    const lines = dates.map((date) => {
      const start = fromLocal(`${date}T${day_start}`, timeZone);
      const end = fromLocal(`${date}T${day_end}`, timeZone);
      const gaps = freeGaps(start < now ? now : start, end, events).filter(
        (gap) => gap.end.getTime() - gap.start.getTime() >= minutes * MINUTE,
      );
      const text = gaps
        .map(
          (gap) =>
            `${formatClock(gap.start, timeZone)} to ${formatClock(gap.end, timeZone)}`,
        )
        .join(", ");
      return `- ${formatDay(start, timeZone)}: ${text || "nothing free"}`;
    });
    return [nowLine(context), ...lines].join("\n");
  },
});

/** What is left of a stretch of time once events are taken out. Events come earliest first. */
function freeGaps(
  start: Date,
  end: Date,
  events: Pick<CalendarEvent, "startsAt" | "endsAt">[],
): { start: Date; end: Date }[] {
  const gaps = [];
  let from = start;
  for (const { startsAt, endsAt } of events) {
    if (startsAt >= end) break;
    if (startsAt > from) gaps.push({ start: from, end: startsAt });
    if (endsAt > from) from = endsAt;
  }
  if (from < end) gaps.push({ start: from, end });
  return gaps;
}

export const calendarCreate = writeTool({
  name: "calendar_create",
  needs: "calendar",
  description:
    "Add an event to the owner's own calendar. Nobody else is told. To invite people, create it and then call calendar_invite.",
  input: z.strictObject({
    title: z.string().trim().min(1).max(200),
    starts_at: localTime,
    minutes: minutes.default(60),
    location: z.string().trim().max(200).optional(),
  }),
  prepare: (_context, { title }) => ({
    capabilities: ["calendar.write"],
    summary: `Add "${title}" to the calendar.`,
  }),
  async write(context, { title, starts_at, minutes, location }) {
    const startsAt = fromLocal(starts_at, zoneOf(context));
    const event = await calendarOf(context).create(context.writeId, {
      title,
      startsAt,
      endsAt: new Date(startsAt.getTime() + minutes * MINUTE),
      location: location || null,
    });
    const { id, version } = event;
    return {
      text: `Added ${describe(event, zoneOf(context))} (id ${id}).`,
      undo: { id, version, cancelled: true },
    };
  },
  undo,
});

function newTimes(
  context: ToolContext,
  event: CalendarEvent,
  args: { starts_at: string; minutes?: number },
): { startsAt: Date; endsAt: Date } {
  const startsAt = fromLocal(args.starts_at, zoneOf(context));
  const length = args.minutes
    ? args.minutes * MINUTE
    : event.endsAt.getTime() - event.startsAt.getTime();
  return { startsAt, endsAt: new Date(startsAt.getTime() + length) };
}

export const calendarMove = writeTool({
  name: "calendar_move",
  needs: "calendar",
  description:
    "Change when an event happens. If it has guests, they are told, so the owner has to approve it first.",
  input: z.strictObject({
    id: eventId,
    starts_at: localTime,
    minutes: minutes.optional().describe("Leave out to keep its length."),
  }),
  async prepare(context, args) {
    const event = await find(context, args.id);
    const { startsAt, endsAt } = newTimes(context, event, args);
    const timeZone = zoneOf(context);
    return change(
      event,
      `Move ${describe(event, timeZone)} to ${formatSpan(startsAt, endsAt, timeZone)}.`,
    );
  },
  async write(context, args): Promise<Written> {
    const before = await find(context, args.id);
    const event = await update(
      context,
      args.id,
      newTimes(context, before, args),
    );
    // Finishing an interrupted write changes nothing, so the old times are already lost.
    const changed = event.version !== before.version;
    return {
      text: `Moved. It is now ${describe(event, zoneOf(context))}.`,
      ...(changed &&
        event.guests.length === 0 && {
          undo: {
            id: event.id,
            version: event.version,
            startsAt: before.startsAt,
            endsAt: before.endsAt,
          },
        }),
    };
  },
  undo,
});

export const calendarCancel = writeTool({
  name: "calendar_cancel",
  needs: "calendar",
  description:
    "Cancel an event. If it has guests, they are told, so the owner has to approve it first.",
  input: z.strictObject({ id: eventId }),
  async prepare(context, { id }) {
    // A repeated call finds the event already cancelled. That reaches nobody, so don't ask.
    const event = await calendarOf(context).get(id);
    if (!event) throw new ToolError("There is no event with that id.");
    return change(
      event.cancelled ? { ...event, guests: [] } : event,
      `Cancel ${describe(event, zoneOf(context))}.`,
    );
  },
  async write(context, { id }): Promise<Written> {
    const before = await calendarOf(context).get(id);
    if (before?.cancelled)
      return { text: `"${before.title}" is already cancelled.` };
    const event = await update(context, id, { cancelled: true });
    return {
      text: `Cancelled ${describe(event, zoneOf(context))}.`,
      ...(event.guests.length === 0 && {
        undo: { id, version: event.version, cancelled: false },
      }),
    };
  },
  undo,
});

export const calendarInvite = writeTool({
  name: "calendar_invite",
  needs: "calendar",
  description:
    "Invite people to an event that is already on the calendar. The owner has to approve it first.",
  input: z.strictObject({
    id: eventId,
    guests: z.array(emailAddress).min(1).max(20),
  }),
  async prepare(context, { id, guests }) {
    const event = await find(context, id);
    return {
      ...change(
        event,
        `Invite ${guests.join(", ")} to ${describe(event, zoneOf(context))}.`,
      ),
      capabilities: ["calendar.write", "plans.commit"],
    };
  },
  async write(context, { id, guests }) {
    const before = await find(context, id);
    const event = await update(context, id, {
      guests: [...new Set([...before.guests, ...guests])],
    });
    return { text: `Invited. ${describe(event, zoneOf(context))}.` };
  },
});
