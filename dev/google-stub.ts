/**
 * A stand-in for the parts of Google Calendar and Google sign-in that we use. It follows
 * Google's reference pages as read on 2026-12-26, not observed behavior. `npm run
 * google:connect -- check` tests the points that matter on a real calendar.
 */
import { randomBytes, randomUUID } from "node:crypto";

type Json = Record<string, unknown>;
export interface StubEvent extends Json {
  id: string;
  etag: string;
  status: string;
  attendees?: { email: string; self?: boolean; responseStatus?: string }[];
}

/** What happens to the next write. Each one is used once, in order. */
export type GoogleFault =
  /** Google does it, and the answer is lost. */
  | "lose-answer"
  /** The request never arrives. */
  | "lose-request"
  /** Google does it, then answers 503. */
  | "done-but-503"
  /** Nothing goes wrong this time. */
  | "none";

interface Account {
  refreshToken: string;
  events: Map<string, StubEvent>;
}

export class GoogleStub {
  readonly clientId = "stub-client";
  readonly clientSecret = "stub-secret";
  readonly faults: GoogleFault[] = [];
  /** Every write that arrived. `mail` is who Google would tell. */
  readonly writes: { method: string; id: string; mail: string | null }[] = [];
  /** What was sent to finish each sign-in, and what Google answers. */
  readonly signIns: URLSearchParams[] = [];
  signInAnswer: { refresh_token?: string; scope?: string } = {};
  readonly #accounts = new Map<string, Account>();
  readonly #tokens = new Map<string, string>();
  #version = 1;

  /** Returns a refresh token for a new, empty calendar. */
  addAccount(name: string): string {
    const refreshToken = `refresh_${randomBytes(8).toString("hex")}`;
    this.#accounts.set(name, { refreshToken, events: new Map() });
    return refreshToken;
  }

  /** What signing out in Google's own settings does. */
  revoke(name: string): void {
    this.#account(name).refreshToken = randomUUID();
    this.expireTokens();
  }

  expireTokens(): void {
    this.#tokens.clear();
  }

  events(name: string): StubEvent[] {
    return [...this.#account(name).events.values()];
  }

  /** Someone changes or adds an event in Google itself. */
  edit(name: string, id: string, change: Json): StubEvent {
    const { events } = this.#account(name);
    const event = {
      ...{ status: "confirmed", organizer: { email: "me", self: true } },
      ...events.get(id),
      ...change,
      id,
      etag: this.#etag(),
    } as StubEvent;
    events.set(id, event);
    return event;
  }

  fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.href === "https://oauth2.googleapis.com/token")
      return this.#token(new URLSearchParams(await request.text()));
    if (request.method === "GET") return this.#serve(request, url);
    const fault = this.faults.shift();
    if (fault === "lose-request") throw new TypeError("fetch failed");
    const answer = await this.#serve(request, url);
    if (fault === "lose-answer") throw new TypeError("fetch failed");
    if (fault === "done-but-503") return problem(503, "backendError");
    return answer;
  };

  #token(form: URLSearchParams): Response {
    if (
      form.get("client_id") !== this.clientId ||
      form.get("client_secret") !== this.clientSecret
    )
      return Response.json({ error: "invalid_client" }, { status: 401 });
    if (form.get("grant_type") === "authorization_code") {
      this.signIns.push(form);
      return Response.json({ access_token: "unused", ...this.signInAnswer });
    }
    const account = [...this.#accounts].find(
      ([, a]) => a.refreshToken === form.get("refresh_token"),
    );
    if (!account)
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    const token = randomUUID();
    this.#tokens.set(token, account[0]);
    return Response.json({ access_token: token, expires_in: 3599 });
  }

  async #serve(request: Request, url: URL): Promise<Response> {
    const token = request.headers.get("authorization")?.slice(7) ?? "";
    const name = this.#tokens.get(token);
    if (!name) return problem(401, "authError");
    const { events } = this.#account(name);
    const id = /\/calendars\/primary\/events(?:\/([^/]+))?$/.exec(
      url.pathname,
    )?.[1];
    const event = id === undefined ? undefined : events.get(id);
    if (id && !event) return problem(404, "notFound");

    if (request.method === "GET")
      return Response.json(event ?? list(events, url));
    if (request.method === "DELETE") {
      events.delete(id!);
      return new Response(null, { status: 204 });
    }
    const body = (await request.json()) as Json;
    const mail = url.searchParams.get("sendUpdates");
    this.writes.push({
      method: request.method,
      id: id ?? String(body.id),
      mail,
    });
    if (request.method === "POST") {
      const wanted = String(body.id);
      if (!/^[a-v0-9]{5,1024}$/.test(wanted)) return problem(400, "invalid");
      if (events.has(wanted)) return problem(409, "duplicate");
      return Response.json(this.edit(name, wanted, body));
    }
    if (request.headers.get("if-match") !== event!.etag)
      return problem(412, "conditionNotMet");
    // Objects are merged one level down, and lists are replaced.
    const { extendedProperties, ...rest } = body as {
      extendedProperties?: { private?: Json };
    };
    const before = event!.extendedProperties as { private?: Json } | undefined;
    return Response.json(
      this.edit(name, event!.id, {
        ...rest,
        extendedProperties: {
          private: { ...before?.private, ...extendedProperties?.private },
        },
      }),
    );
  }

  #account(name: string): Account {
    const account = this.#accounts.get(name);
    if (!account) throw new Error(`No account ${name}.`);
    return account;
  }

  #etag = () => `"${this.#version++}"`;
}

function problem(status: number, reason: string): Response {
  return Response.json(
    { error: { code: status, message: reason, errors: [{ reason }] } },
    { status },
  );
}

const timeOf = (at: unknown) => {
  const { dateTime, date } = at as { dateTime?: string; date?: string };
  return Date.parse(dateTime ?? date!);
};

/** In small pages, so following them is always tested. */
function list(events: Map<string, StubEvent>, url: URL): Json {
  const q = url.searchParams;
  const found = [...events.values()]
    .filter(
      (e) =>
        e.status !== "cancelled" &&
        timeOf(e.end) > Date.parse(q.get("timeMin")!) &&
        timeOf(e.start) < Date.parse(q.get("timeMax")!),
    )
    .sort((a, b) => timeOf(a.start) - timeOf(b.start));
  const from = Number(q.get("pageToken") ?? 0);
  const to = from + 2;
  return {
    items: found.slice(from, to),
    ...(to < found.length && { nextPageToken: String(to) }),
  };
}
