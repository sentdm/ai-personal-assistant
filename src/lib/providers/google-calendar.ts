import "server-only";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { readCredential } from "@/lib/credentials";
import type { Database } from "@/lib/db/client";
import { tenants, users } from "@/lib/db/schema";
import { ToolError } from "@/lib/mcp/registry";
import { fromLocal } from "@/lib/time";
import type { Vault } from "@/lib/vault";
import type {
  CalendarEvent,
  CalendarProvider,
  EventChanges,
  NewEvent,
} from "./calendar";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const EVENTS_URL =
  "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const REQUEST_MS = 4_000;
/** One whole read or write. It must end before a repeated call may take the write over. */
const OPERATION_MS = 12_000;
const MAX_PAGES = 10;
const EVENT_ID = /^[A-Za-z0-9_-]{5,1024}$/;
/** Our mark on an event. Google keeps it through the owner's own edits, and guests can't see it. */
const WRITES = "instinctWrites";
/** 36 characters each. Google cuts a value off at 1,024. */
const WRITES_KEPT = 10;

/** We can't sign in. That says nothing about a request sent before. */
class NotConnectedError extends ToolError {
  constructor(problem: "isn't connected yet" | "has to be connected again") {
    super(
      `Google Calendar ${problem}. Only the owner can do that, outside this chat.`,
    );
  }
}

/**
 * Google gave no clear answer. A write may have happened, so this is never a ToolError: the
 * broker keeps the write open, and a repeat finishes it under the same ID.
 */
export class GoogleUnclearError extends Error {
  override readonly name = "GoogleUnclearError";
}

const when = z.looseObject({
  date: z.string().nullish(),
  dateTime: z.string().nullish(),
  timeZone: z.string().nullish(),
});
const attendee = z.looseObject({
  email: z.string().nullish(),
  self: z.boolean().nullish(),
  resource: z.boolean().nullish(),
  responseStatus: z.string().nullish(),
});
/** A deleted event is only sure to have its ID, so nearly everything is optional. */
const eventSchema = z.looseObject({
  id: z.string(),
  etag: z.string(),
  status: z.string().nullish(),
  eventType: z.string().nullish(),
  summary: z.string().nullish(),
  location: z.string().nullish(),
  start: when.nullish(),
  end: when.nullish(),
  transparency: z.string().nullish(),
  organizer: z
    .looseObject({ email: z.string().nullish(), self: z.boolean().nullish() })
    .nullish(),
  attendees: z.array(attendee).nullish(),
  attendeesOmitted: z.boolean().nullish(),
  extendedProperties: z
    .looseObject({ private: z.record(z.string(), z.string()).nullish() })
    .nullish(),
});
type GoogleEvent = z.infer<typeof eventSchema>;

const listSchema = z.looseObject({
  items: z.array(eventSchema),
  nextPageToken: z.string().nullish(),
});
const tokenSchema = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.number(),
});
const errorSchema = z.looseObject({
  error: z.looseObject({
    errors: z.array(z.looseObject({ reason: z.string().nullish() })).nullish(),
  }),
});

interface Answer {
  status: number;
  body: unknown;
}

export interface GoogleOptions {
  db: Database;
  vault: Vault;
  clientId: string;
  clientSecret: string;
  /** Tests reach a stand-in for Google through this. */
  fetch?: typeof fetch;
  requestMs?: number;
}

/** Each owner's main Google calendar. */
export function googleCalendar(
  options: GoogleOptions,
): (tenantId: string) => CalendarProvider {
  /** Access tokens last about an hour. Never written down. */
  const tokens = new Map<string, AccessToken>();
  return (tenantId) => new GoogleCalendar(options, tenantId, tokens);
}

interface AccessToken {
  /** The sign-in it came from. Connecting again makes a new one. */
  refreshToken: string;
  value: string;
  expiresAt: number;
}

class GoogleCalendar implements CalendarProvider {
  constructor(
    private readonly options: GoogleOptions,
    private readonly tenantId: string,
    private readonly tokens: Map<string, AccessToken>,
  ) {}

  async list(from: Date, to: Date): Promise<CalendarEvent[]> {
    const deadline = startDeadline();
    const timeZone = await this.#timeZone();
    const events: CalendarEvent[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = await this.#call(deadline, "GET", "", {
        query: {
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          // Repeating events come back one by one, each with an ID of its own.
          singleEvents: "true",
          orderBy: "startTime",
          maxResults: "250",
          ...(pageToken && { pageToken }),
        },
      });
      const { items, nextPageToken } = read(listSchema, accepted(answer));
      events.push(
        ...items
          .filter(
            (e) =>
              e.status !== "cancelled" &&
              e.start &&
              e.eventType !== "workingLocation",
          )
          .map((e) => toEvent(e, timeZone)),
      );
      if (!nextPageToken) return events;
      pageToken = nextPageToken;
    }
    throw new ToolError("There are too many events. Ask for fewer days.");
  }

  async get(id: string): Promise<CalendarEvent | undefined> {
    const event = await this.#read(startDeadline(), id);
    return event && toEvent(event, await this.#timeZone());
  }

  /**
   * The write's ID is the event's ID. Google doesn't promise to notice a repeated ID, so this
   * looks for the event before every try, including the first: a repeat of a call that got no
   * answer starts here too.
   */
  async create(writeId: string, event: NewEvent): Promise<CalendarEvent> {
    const deadline = startDeadline();
    const timeZone = await this.#timeZone();
    const id = toGoogleId(writeId);
    const body = {
      id,
      summary: event.title,
      location: event.location ?? undefined,
      start: { dateTime: event.startsAt.toISOString() },
      end: { dateTime: event.endsAt.toISOString() },
    };
    const saved = await this.#write(deadline, {
      find: async () => {
        const found = await this.#read(deadline, id);
        return found && { done: found };
      },
      send: () =>
        this.#call(deadline, "POST", "", {
          query: { sendUpdates: "none" },
          body,
        }),
    });
    return toEvent(saved, timeZone);
  }

  /**
   * The write's ID is saved on the event in the same request as the change, so a repeat can
   * tell that it was done, even if the owner has edited the event since.
   */
  async update(
    writeId: string,
    id: string,
    version: string,
    changes: EventChanges,
  ): Promise<CalendarEvent> {
    const deadline = startDeadline();
    const timeZone = await this.#timeZone();
    let current: GoogleEvent;
    const saved = await this.#write(deadline, {
      find: async () => {
        const found = await this.#read(deadline, id);
        if (!found) throw new ToolError("That event is gone.");
        if (writesOn(found).includes(writeId)) return { done: found };
        if (found.etag !== version) throw changedMeanwhile();
        checkAllowed(found, changes);
        current = found;
        return undefined;
      },
      send: () => {
        const body = patchFor(current, changes, writeId);
        const attendees = body.attendees ?? current.attendees ?? [];
        return this.#call(deadline, "PATCH", `/${toGoogleId(id)}`, {
          query: {
            sendUpdates: attendees.some((a) => !a.self) ? "all" : "none",
          },
          headers: { "if-match": version },
          body,
        });
      },
    });
    return toEvent(saved, timeZone);
  }

  /** Look, then write, at most twice. After an unclear answer, look again before anything else. */
  async #write(
    deadline: number,
    step: {
      /** Finds the write already done, or throws a ToolError if it can't be. */
      find(): Promise<{ done: GoogleEvent } | undefined>;
      send(): Promise<Answer>;
    },
  ): Promise<GoogleEvent> {
    let unclear = false;
    for (let attempt = 1; ; attempt++) {
      let answer: Answer;
      try {
        const found = await step.find();
        if (found) return found.done;
        if (attempt > 2)
          throw new GoogleUnclearError("The write has no clear result.");
      } catch (error) {
        // A ToolError would tell the broker that nothing was written.
        if (unclear && error instanceof NotConnectedError)
          throw new GoogleUnclearError(
            "Signed out before the result was clear.",
          );
        throw error;
      }
      try {
        answer = await step.send();
      } catch (error) {
        if (!(error instanceof GoogleUnclearError)) throw error;
        unclear = true;
        continue;
      }
      // 409: the ID is taken. 412: the event changed. Looking again says which it was.
      if (answer.status === 409 || answer.status === 412) continue;
      return read(eventSchema, accepted(answer));
    }
  }

  async #read(deadline: number, id: string): Promise<GoogleEvent | undefined> {
    if (!EVENT_ID.test(id)) return undefined;
    const answer = await this.#call(deadline, "GET", `/${toGoogleId(id)}`);
    if (answer.status === 404 || answer.status === 410) return undefined;
    return read(eventSchema, accepted(answer));
  }

  /** All-day events have a date and no time, so they need the owner's time zone. */
  async #timeZone(): Promise<string> {
    const [row] = await this.options.db.system((tx) =>
      tx
        .select({ timeZone: users.timeZone })
        .from(tenants)
        .innerJoin(users, eq(users.id, tenants.userId))
        .where(eq(tenants.id, this.tenantId)),
    );
    return row?.timeZone ?? "UTC";
  }

  async #call(
    deadline: number,
    method: "GET" | "POST" | "PATCH",
    path: string,
    request: {
      query?: Record<string, string>;
      headers?: Record<string, string>;
      body?: object;
    } = {},
  ): Promise<Answer> {
    const url = new URL(`${EVENTS_URL}${path}`);
    for (const [key, value] of Object.entries(request.query ?? {}))
      url.searchParams.set(key, value);
    for (let attempt = 1; ; attempt++) {
      const token = await this.#accessToken(deadline);
      const answer = await this.#fetch(deadline, url, {
        method,
        headers: {
          ...request.headers,
          authorization: `Bearer ${token}`,
          ...(request.body && { "content-type": "application/json" }),
        },
        body: request.body && JSON.stringify(request.body),
      });
      if (answer.status !== 401) return answer;
      // The token was refused, so nothing happened. Get a new one, once.
      this.tokens.delete(this.tenantId);
      if (attempt === 2)
        throw new NotConnectedError("has to be connected again");
    }
  }

  async #accessToken(deadline: number): Promise<string> {
    const { db, vault, clientId, clientSecret } = this.options;
    // Read every time, so disconnecting takes effect on the next call.
    const refreshToken = await readCredential(
      { db, vault },
      this.tenantId,
      "google",
    );
    if (!refreshToken) throw new NotConnectedError("isn't connected yet");
    const saved = this.tokens.get(this.tenantId);
    if (saved?.refreshToken === refreshToken && saved.expiresAt > Date.now())
      return saved.value;

    const { status, body } = await this.#fetch(
      deadline,
      new URL(GOOGLE_TOKEN_URL),
      {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
          client_secret: clientSecret,
        }),
      },
    );
    if (
      status === 400 &&
      (body as { error?: unknown })?.error === "invalid_grant"
    )
      throw new NotConnectedError("has to be connected again");
    // Anything else, such as a wrong client secret, is ours to fix.
    if (status !== 200) throw new Error(`Google token request: ${status}.`);
    const { access_token, expires_in } = read(tokenSchema, body);
    this.tokens.set(this.tenantId, {
      refreshToken,
      value: access_token,
      expiresAt: Date.now() + (expires_in - 60) * 1_000,
    });
    return access_token;
  }

  async #fetch(deadline: number, url: URL, init: RequestInit): Promise<Answer> {
    const ms = Math.min(
      this.options.requestMs ?? REQUEST_MS,
      deadline - Date.now(),
    );
    if (ms <= 0) throw new GoogleUnclearError("Out of time.");
    let response: Response;
    let text: string;
    try {
      response = await (this.options.fetch ?? fetch)(url, {
        ...init,
        signal: AbortSignal.timeout(ms),
        redirect: "error",
        cache: "no-store",
      });
      text = await response.text();
    } catch (cause) {
      throw new GoogleUnclearError("No answer.", { cause });
    }
    if (response.status >= 500)
      throw new GoogleUnclearError(`HTTP ${response.status}.`);
    try {
      return { status: response.status, body: text ? JSON.parse(text) : null };
    } catch {
      throw new GoogleUnclearError("The answer isn't JSON.");
    }
  }
}

/**
 * Google allows a to v and 0 to 9 in an ID, so a UUID loses its hyphens there and gets them back
 * here. The broker knows an event it created by the write's ID, and the two have to match.
 */
const UUID = /^(\w{8})-(\w{4})-(\w{4})-(\w{4})-(\w{12})$/;
const BARE_UUID =
  /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;
const toGoogleId = (id: string) =>
  UUID.test(id) ? id.replaceAll("-", "").toLowerCase() : id;
const fromGoogleId = (id: string) => id.replace(BARE_UUID, "$1-$2-$3-$4-$5");

const startDeadline = () => Date.now() + OPERATION_MS;

const changedMeanwhile = () =>
  new ToolError("That event changed in the meantime. Look at it again first.");

/** A success we can't read may still have written something. */
function read<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
  throw new GoogleUnclearError(`Unexpected answer at: ${fields}.`);
}

/** The body of a success. Any refusal means nothing was written. */
function accepted({ status, body }: Answer): unknown {
  if (status >= 200 && status < 300) return body;
  const parsed = errorSchema.safeParse(body);
  const reasons = parsed.success
    ? (parsed.data.error.errors ?? []).map((e) => e.reason)
    : [];
  if (
    status === 429 ||
    reasons.some((r) => /rateLimitExceeded|quotaExceeded/i.test(r ?? ""))
  )
    // Not a ToolError, so an approved action is tried again later instead of given up.
    throw new Error("Google Calendar's limit was reached.");
  throw new ToolError(
    status === 403
      ? "Google doesn't allow that on this calendar."
      : "Google Calendar didn't accept that.",
  );
}

const writesOn = (event: GoogleEvent): string[] =>
  event.extendedProperties?.private?.[WRITES]?.split(",") ?? [];

/** Google leaves `self` out when it is false. */
const isOwn = ({ organizer }: GoogleEvent) =>
  !organizer || organizer.self === true;

/** Everyone but the owner, and not meeting rooms. */
function guestsOf({ attendees, organizer }: GoogleEvent): string[] {
  const others = (attendees ?? [])
    .filter((a) => !a.self && !a.resource)
    .map((a) => a.email);
  // An event someone else organizes is shared even if Google hides who else is coming.
  if (organizer && !organizer.self) others.push(organizer.email);
  return [...new Set(others.filter((email) => email != null))];
}

function toEvent(event: GoogleEvent, timeZone: string): CalendarEvent {
  const time = (at: GoogleEvent["start"]) =>
    at?.dateTime
      ? new Date(at.dateTime)
      : at?.date
        ? fromLocal(`${at.date}T00:00`, timeZone)
        : new Date(0);
  const own = event.attendees?.find((a) => a.self);
  return {
    id: fromGoogleId(event.id),
    title: event.summary || "(No title)",
    startsAt: time(event.start),
    endsAt: time(event.end),
    location: event.location || null,
    guests: guestsOf(event),
    cancelled: event.status === "cancelled",
    busy:
      event.transparency !== "transparent" &&
      own?.responseStatus !== "declined",
    editable: isOwn(event),
    version: event.etag,
  };
}

function checkAllowed(event: GoogleEvent, changes: EventChanges): void {
  if (!isOwn(event)) throw new ToolError("Someone else organizes that event.");
  if (event.start?.date && (changes.startsAt || changes.endsAt))
    throw new ToolError(
      "That event lasts all day. Only events with a time can be moved here.",
    );
  // Writing the list back would drop the guests Google left out.
  if (event.attendeesOmitted && changes.guests)
    throw new ToolError("That event has too many guests to change here.");
}

/** Only what changes. Google replaces a list whole, so guests keep the answers they gave. */
function patchFor(event: GoogleEvent, changes: EventChanges, writeId: string) {
  const { startsAt, endsAt, guests, cancelled } = changes;
  const at = (time: Date, before: GoogleEvent["start"]) => ({
    dateTime: time.toISOString(),
    ...(before?.timeZone && { timeZone: before.timeZone }),
  });
  const before = event.attendees ?? [];
  const known = new Set(before.map((a) => a.email?.toLowerCase()));
  const wanted = guests && new Set(guests.map((g) => g.toLowerCase()));
  return {
    ...(startsAt && { start: at(startsAt, event.start) }),
    ...(endsAt && { end: at(endsAt, event.end) }),
    ...(cancelled !== undefined && {
      status: cancelled ? "cancelled" : "confirmed",
    }),
    attendees: wanted && [
      ...before.filter(
        (a) => a.self || a.resource || wanted.has(a.email?.toLowerCase() ?? ""),
      ),
      ...guests
        .filter((g) => !known.has(g.toLowerCase()))
        .map((email): z.infer<typeof attendee> => ({ email })),
    ],
    extendedProperties: {
      private: {
        [WRITES]: [...writesOn(event), writeId].slice(-WRITES_KEPT).join(","),
      },
    },
  };
}
