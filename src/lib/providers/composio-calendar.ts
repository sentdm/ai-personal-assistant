import "server-only";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ComposioApiError, type ComposioClient } from "@/lib/composio/client";
import type { Database } from "@/lib/db/client";
import { integrations, providerWrites, tenants, users } from "@/lib/db/schema";
import { ToolError } from "@/lib/mcp/registry";
import { fromLocal } from "@/lib/time";
import type {
  CalendarEvent,
  CalendarProvider,
  EventChanges,
  NewEvent,
} from "./calendar";

const MAX_PAGES = 10;
const WRITE_MARKER_RE = /\n?\[instinct-writes:([^\]]+)\]\s*$/;
const WRITES_KEPT = 10;

export class ComposioCalendarUnclearError extends Error {
  override readonly name = "ComposioCalendarUnclearError";
}

const whenSchema = z.looseObject({
  date: z.string().nullish(),
  dateTime: z.string().nullish(),
  timeZone: z.string().nullish(),
});

const attendeeSchema = z.looseObject({
  email: z.string().nullish(),
  self: z.boolean().nullish(),
  resource: z.boolean().nullish(),
  responseStatus: z.string().nullish(),
});

const rawEventSchema = z.looseObject({
  id: z.string().min(1),
  etag: z.string().nullish(),
  updated: z.string().nullish(),
  iCalUID: z.string().nullish(),
  status: z.string().nullish(),
  eventType: z.string().nullish(),
  summary: z.string().nullish(),
  description: z.string().nullish(),
  location: z.string().nullish(),
  start: whenSchema.nullish(),
  end: whenSchema.nullish(),
  transparency: z.string().nullish(),
  organizer: z
    .looseObject({ email: z.string().nullish(), self: z.boolean().nullish() })
    .nullish(),
  attendees: z.array(attendeeSchema).nullish(),
  attendeesOmitted: z.boolean().nullish(),
});

type RawGoogleEvent = z.infer<typeof rawEventSchema>;

const listDataSchema = z.looseObject({
  items: z.array(rawEventSchema).default([]),
  nextPageToken: z.string().nullish(),
});

export interface ComposioCalendarOptions {
  db: Database;
  client: ComposioClient;
  integrationsUrl: string;
  now?: () => Date;
}

export function composioCalendar(
  options: ComposioCalendarOptions,
): (tenantId: string) => CalendarProvider {
  const icalCache = new Map<string, string>();
  return (tenantId) => new ComposioCalendar(options, tenantId, icalCache);
}

class ComposioCalendar implements CalendarProvider {
  constructor(
    private readonly options: ComposioCalendarOptions,
    private readonly tenantId: string,
    private readonly icalCache: Map<string, string>,
  ) {}

  async list(from: Date, to: Date): Promise<CalendarEvent[]> {
    const accountId = await this.#connectedAccountId();
    const timeZone = await this.#timeZone();
    const events: CalendarEvent[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < MAX_PAGES; page++) {
      const payload = await this.#execute(
        accountId,
        "GOOGLECALENDAR_EVENTS_LIST",
        {
          calendarId: "primary",
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          singleEvents: true,
          orderBy: "startTime",
          maxResults: 250,
          ...(pageToken && { pageToken }),
        },
      );
      const parsed = parseListPayload(payload);
      for (const raw of parsed.items) {
        this.#rememberIcal(raw);
        if (
          raw.status !== "cancelled" &&
          raw.start &&
          raw.eventType !== "workingLocation"
        ) {
          events.push(toEvent(raw, timeZone));
        }
      }
      if (!parsed.nextPageToken) return events;
      pageToken = parsed.nextPageToken;
    }
    throw new ToolError("There are too many events. Ask for fewer days.");
  }

  async get(id: string): Promise<CalendarEvent | undefined> {
    const accountId = await this.#connectedAccountId();
    const raw = await this.#findRawEvent(accountId, id);
    if (!raw) return undefined;
    return toEvent(raw, await this.#timeZone());
  }

  async create(writeId: string, event: NewEvent): Promise<CalendarEvent> {
    const accountId = await this.#connectedAccountId();
    const timeZone = await this.#timeZone();
    const existing = await this.#readWrite(writeId);

    if (existing?.status === "done" && existing.externalId) {
      const saved = await this.#findRawEvent(accountId, existing.externalId);
      if (saved) return toEvent(saved, timeZone);
    }

    // Read-before-retry after a lost response or resumed attempt.
    if (existing) {
      const found = await this.#findByWriteId(
        accountId,
        writeId,
        event.startsAt,
        event.endsAt,
      );
      if (found) {
        await this.#markWriteDone(writeId, found.id);
        return toEvent(found, timeZone);
      }
    }

    await this.#markWriteInFlight(writeId, null);

    const totalMinutes = Math.max(
      1,
      Math.round((event.endsAt.getTime() - event.startsAt.getTime()) / 60_000),
    );
    const hours = Math.min(24, Math.floor(totalMinutes / 60));
    const minutes = hours === 24 ? 0 : totalMinutes % 60;

    try {
      const payload = await this.#execute(
        accountId,
        "GOOGLECALENDAR_CREATE_EVENT",
        {
          calendar_id: "primary",
          summary: event.title,
          ...(event.location && { location: event.location }),
          description: appendWriteMarker(undefined, writeId),
          start_datetime: event.startsAt.toISOString().slice(0, 19),
          timezone: "UTC",
          event_duration_hour: hours,
          event_duration_minutes: minutes,
          send_updates: false,
          exclude_organizer: true,
          create_meeting_room: false,
        },
      );
      const created = parseEventPayload(payload);
      this.#rememberIcal(created);
      await this.#markWriteDone(writeId, created.id);
      return toEvent(created, timeZone);
    } catch (error) {
      if (error instanceof ToolError) {
        await this.#deleteWrite(writeId);
        throw error;
      }
      throw new ComposioCalendarUnclearError(
        "Google Calendar create outcome is unknown.",
      );
    }
  }

  async update(
    writeId: string,
    id: string,
    version: string,
    changes: EventChanges,
  ): Promise<CalendarEvent> {
    const accountId = await this.#connectedAccountId();
    const timeZone = await this.#timeZone();
    const existing = await this.#readWrite(writeId);
    const current = await this.#findRawEvent(accountId, id);

    if (existing?.status === "done") {
      if (current) return toEvent(current, timeZone);
      if (changes.cancelled) return syntheticCancelled(id, version);
      throw new ToolError("That event is gone.");
    }

    if (existing?.status === "in_flight") {
      if (changes.cancelled && (!current || current.status === "cancelled")) {
        await this.#markWriteDone(writeId, id);
        return current
          ? toEvent(current, timeZone)
          : syntheticCancelled(id, version);
      }
      if (current && writesIn(current.description).includes(writeId)) {
        await this.#markWriteDone(writeId, current.id);
        return toEvent(current, timeZone);
      }
    }

    if (!current || current.status === "cancelled") {
      throw new ToolError("There is no event with that id.");
    }

    const mapped = toEvent(current, timeZone);
    if (!mapped.editable) {
      throw new ToolError(
        "Someone else organizes that event, so it can't be changed here. The owner has to ask them.",
      );
    }
    if (mapped.version !== version) {
      throw new ToolError(
        "That event changed since you asked. Check it and try again.",
      );
    }

    await this.#markWriteInFlight(writeId, id);

    try {
      if (changes.cancelled === true) {
        await this.#execute(accountId, "GOOGLECALENDAR_DELETE_EVENT", {
          calendar_id: "primary",
          event_id: id,
        });
        await this.#markWriteDone(writeId, id);
        return { ...mapped, cancelled: true };
      }

      if (changes.cancelled === false) {
        throw new ToolError(
          "Cancelled Google Calendar events cannot be restored automatically. Create a new event instead.",
        );
      }

      const attendees = changes.guests ?? mapped.guests;
      const payload = await this.#execute(
        accountId,
        "GOOGLECALENDAR_PATCH_EVENT",
        {
          calendar_id: "primary",
          event_id: id,
          ...(changes.startsAt && {
            start_time: changes.startsAt.toISOString(),
            timezone: "UTC",
          }),
          ...(changes.endsAt && {
            end_time: changes.endsAt.toISOString(),
            timezone: "UTC",
          }),
          ...(changes.guests && { attendees: changes.guests }),
          send_updates: attendees.length > 0 ? "all" : "none",
          description: appendWriteMarker(current.description, writeId),
        },
      );
      const updated = parseEventPayload(payload);
      this.#rememberIcal(updated);
      await this.#markWriteDone(writeId, updated.id);
      return toEvent(updated, timeZone);
    } catch (error) {
      if (error instanceof ToolError) {
        await this.#deleteWrite(writeId);
        throw error;
      }
      throw new ComposioCalendarUnclearError(
        "Google Calendar update outcome is unknown.",
      );
    }
  }

  async #connectedAccountId(): Promise<string> {
    const [row] = await this.options.db.tenant(this.tenantId, (tx) =>
      tx
        .select({
          connectedAccountId: integrations.connectedAccountId,
          status: integrations.status,
        })
        .from(integrations)
        .where(eq(integrations.toolkit, "googlecalendar"))
        .limit(1),
    );
    if (!row || row.status !== "active") {
      throw new ToolError(
        `Google Calendar isn't connected yet. Connect it at ${this.options.integrationsUrl} and try again.`,
      );
    }
    return row.connectedAccountId;
  }

  async #markExpired(): Promise<void> {
    const now = this.options.now?.() ?? new Date();
    await this.options.db.tenant(this.tenantId, (tx) =>
      tx
        .update(integrations)
        .set({ status: "expired", updatedAt: now })
        .where(eq(integrations.toolkit, "googlecalendar")),
    );
  }

  async #execute(
    connectedAccountId: string,
    toolSlug: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    try {
      const result = await this.options.client.executeTool({
        toolSlug,
        connectedAccountId,
        userId: this.tenantId,
        args,
      });
      if (!result.successful) {
        const err = (result.error ?? "").toLowerCase();
        if (isAuthProblem(err)) {
          await this.#markExpired();
          throw new ToolError(
            `Google Calendar needs to be reconnected. Reconnect it at ${this.options.integrationsUrl} and try again.`,
          );
        }
        if (err.includes("404") || err.includes("not found")) {
          throw new ToolError("There is no event with that id.");
        }
        throw new ComposioCalendarUnclearError(
          `Composio ${toolSlug} returned unsuccessful response.`,
        );
      }
      return result.data;
    } catch (error) {
      if (error instanceof ToolError) throw error;
      if (error instanceof ComposioApiError) {
        if (
          error.status === 401 ||
          error.status === 403 ||
          error.status === 410
        ) {
          await this.#markExpired();
          throw new ToolError(
            `Google Calendar needs to be reconnected. Reconnect it at ${this.options.integrationsUrl} and try again.`,
          );
        }
        if (!error.outcomeUnknown && error.status === 404) {
          throw new ToolError("There is no event with that id.");
        }
        if (
          !error.outcomeUnknown &&
          error.status >= 400 &&
          error.status < 500
        ) {
          throw new ToolError(
            "Google Calendar couldn't complete that change. Check the details and try again.",
          );
        }
      }
      throw new ComposioCalendarUnclearError(
        "Google Calendar request failed or timed out.",
      );
    }
  }

  async #findRawEvent(
    accountId: string,
    id: string,
  ): Promise<RawGoogleEvent | undefined> {
    const cachedIcal = this.icalCache.get(`${this.tenantId}:${id}`);
    const baseId = id.includes("_") ? id.split("_")[0]! : id;
    const guessedIcal =
      cachedIcal ?? (id.includes("@") ? id : `${baseId}@google.com`);

    const byIcal = await this.#execute(
      accountId,
      "GOOGLECALENDAR_EVENTS_LIST",
      {
        calendarId: "primary",
        iCalUID: guessedIcal,
        singleEvents: true,
        showDeleted: true,
        maxResults: 50,
      },
    );
    const matched = parseListPayload(byIcal).items.find((e) => e.id === id);
    if (matched) {
      this.#rememberIcal(matched);
      return matched;
    }

    // Fallback window scan for non-@google.com invites whose iCalUID wasn't cached.
    const now = this.options.now?.() ?? new Date();
    const from = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const to = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
    const windowList = await this.#execute(
      accountId,
      "GOOGLECALENDAR_EVENTS_LIST",
      {
        calendarId: "primary",
        timeMin: from.toISOString(),
        timeMax: to.toISOString(),
        singleEvents: true,
        showDeleted: true,
        maxResults: 250,
      },
    );
    const fallback = parseListPayload(windowList).items.find(
      (e) => e.id === id,
    );
    if (fallback) this.#rememberIcal(fallback);
    return fallback;
  }

  async #findByWriteId(
    accountId: string,
    writeId: string,
    startsAt: Date,
    endsAt: Date,
  ): Promise<RawGoogleEvent | undefined> {
    const payload = await this.#execute(
      accountId,
      "GOOGLECALENDAR_EVENTS_LIST",
      {
        calendarId: "primary",
        timeMin: new Date(startsAt.getTime() - 60_000).toISOString(),
        timeMax: new Date(endsAt.getTime() + 60_000).toISOString(),
        singleEvents: true,
        maxResults: 50,
      },
    );
    return parseListPayload(payload).items.find(
      (e) =>
        e.status !== "cancelled" && writesIn(e.description).includes(writeId),
    );
  }

  #rememberIcal(raw: RawGoogleEvent): void {
    if (raw.iCalUID) {
      this.icalCache.set(`${this.tenantId}:${raw.id}`, raw.iCalUID);
    }
  }

  async #timeZone(): Promise<string> {
    const [row] = await this.options.db.system((tx) =>
      tx
        .select({ timeZone: users.timeZone })
        .from(tenants)
        .innerJoin(users, eq(users.id, tenants.userId))
        .where(eq(tenants.id, this.tenantId))
        .limit(1),
    );
    return row?.timeZone ?? "UTC";
  }

  async #readWrite(writeId: string) {
    const [row] = await this.options.db.tenant(this.tenantId, (tx) =>
      tx
        .select()
        .from(providerWrites)
        .where(
          and(
            eq(providerWrites.provider, "googlecalendar"),
            eq(providerWrites.writeId, writeId),
          ),
        )
        .limit(1),
    );
    return row;
  }

  async #markWriteInFlight(writeId: string, externalId: string | null) {
    const now = this.options.now?.() ?? new Date();
    await this.options.db.tenant(this.tenantId, (tx) =>
      tx
        .insert(providerWrites)
        .values({
          tenantId: this.tenantId,
          provider: "googlecalendar",
          writeId,
          status: "in_flight",
          externalId,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            providerWrites.tenantId,
            providerWrites.provider,
            providerWrites.writeId,
          ],
          set: { status: "in_flight", externalId, updatedAt: now },
        }),
    );
  }

  async #markWriteDone(writeId: string, externalId: string) {
    const now = this.options.now?.() ?? new Date();
    await this.options.db.tenant(this.tenantId, (tx) =>
      tx
        .insert(providerWrites)
        .values({
          tenantId: this.tenantId,
          provider: "googlecalendar",
          writeId,
          status: "done",
          externalId,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            providerWrites.tenantId,
            providerWrites.provider,
            providerWrites.writeId,
          ],
          set: { status: "done", externalId, updatedAt: now },
        }),
    );
  }

  async #deleteWrite(writeId: string) {
    await this.options.db.tenant(this.tenantId, (tx) =>
      tx
        .delete(providerWrites)
        .where(
          and(
            eq(providerWrites.provider, "googlecalendar"),
            eq(providerWrites.writeId, writeId),
          ),
        ),
    );
  }
}

function unwrapData(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const record = payload as Record<string, unknown>;
  if (
    "response_data" in record &&
    record.response_data &&
    typeof record.response_data === "object"
  ) {
    return record.response_data;
  }
  return record;
}

function parseListPayload(payload: unknown): z.infer<typeof listDataSchema> {
  const unwrapped = unwrapData(payload);
  const direct = listDataSchema.safeParse(unwrapped);
  if (direct.success) return direct.data;
  if (unwrapped && typeof unwrapped === "object" && "event_data" in unwrapped) {
    const nested = listDataSchema.safeParse(
      (unwrapped as Record<string, unknown>).event_data,
    );
    if (nested.success) return nested.data;
  }
  throw new ComposioCalendarUnclearError(
    "Unexpected Google Calendar list response.",
  );
}

function parseEventPayload(payload: unknown): RawGoogleEvent {
  const unwrapped = unwrapData(payload);
  const direct = rawEventSchema.safeParse(unwrapped);
  if (direct.success) return direct.data;
  if (unwrapped && typeof unwrapped === "object") {
    const record = unwrapped as Record<string, unknown>;
    for (const key of ["event", "data", "response_data"]) {
      if (key in record) {
        const nested = rawEventSchema.safeParse(record[key]);
        if (nested.success) return nested.data;
      }
    }
  }
  throw new ComposioCalendarUnclearError(
    "Unexpected Google Calendar event response.",
  );
}

function toEvent(raw: RawGoogleEvent, timeZone: string): CalendarEvent {
  const startsAt = parseWhen(raw.start, timeZone);
  const endsAt = parseWhen(raw.end, timeZone, startsAt);
  const attendees = raw.attendees ?? [];
  const guests = attendees
    .filter((a) => !a.self && !a.resource && a.email)
    .map((a) => a.email!);
  const selfDeclined = attendees.some(
    (a) => a.self && a.responseStatus === "declined",
  );
  const version = raw.etag || raw.updated || "";
  return {
    id: raw.id,
    title: raw.summary?.trim() || "(Untitled)",
    startsAt,
    endsAt,
    location: raw.location ?? null,
    guests,
    cancelled: raw.status === "cancelled",
    busy:
      raw.transparency !== "transparent" &&
      !selfDeclined &&
      raw.eventType !== "birthday",
    editable:
      (raw.organizer?.self ?? true) &&
      !raw.attendeesOmitted &&
      raw.eventType !== "birthday" &&
      raw.eventType !== "fromGmail",
    version,
  };
}

function parseWhen(
  when: z.infer<typeof whenSchema> | null | undefined,
  timeZone: string,
  fallback?: Date,
): Date {
  if (when?.dateTime) return new Date(when.dateTime);
  if (when?.date) return fromLocal(`${when.date}T00:00`, timeZone);
  return fallback ?? new Date(0);
}

function syntheticCancelled(id: string, version: string): CalendarEvent {
  return {
    id,
    title: "(Cancelled event)",
    startsAt: new Date(0),
    endsAt: new Date(0),
    location: null,
    guests: [],
    cancelled: true,
    busy: false,
    editable: false,
    version,
  };
}

export function writesIn(description: string | null | undefined): string[] {
  if (!description) return [];
  const match = WRITE_MARKER_RE.exec(description);
  if (!match?.[1]) return [];
  return match[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function appendWriteMarker(
  description: string | null | undefined,
  writeId: string,
): string {
  const prev = writesIn(description);
  const next = [...prev.filter((w) => w !== writeId), writeId].slice(
    -WRITES_KEPT,
  );
  const clean = (description ?? "").replace(WRITE_MARKER_RE, "").trimEnd();
  const tag = `[instinct-writes:${next.join(",")}]`;
  return clean ? `${clean}\n${tag}` : tag;
}

function isAuthProblem(errorText: string): boolean {
  return (
    errorText.includes("invalid_grant") ||
    errorText.includes("unauthorized") ||
    errorText.includes("unauthenticated") ||
    errorText.includes("connected account") ||
    errorText.includes("token expired") ||
    errorText.includes("revoked")
  );
}
