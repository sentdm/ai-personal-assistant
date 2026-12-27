import { randomUUID } from "node:crypto";

export interface StubCalendarEvent {
  id: string;
  etag: string;
  updated: string;
  iCalUID: string;
  status: "confirmed" | "cancelled";
  summary: string;
  description?: string;
  location?: string;
  start: { dateTime: string };
  end: { dateTime: string };
  organizer: { email: string; self: boolean };
  attendees: { email: string; self?: boolean }[];
}

export interface StubSentEmail {
  id: string;
  userId: string;
  connectedAccountId: string;
  to: string[];
  subject: string;
  body: string;
}

interface StubConnectedAccount {
  id: string;
  userId: string;
  authConfigId: string;
  toolkit: "googlecalendar" | "gmail";
  status: "INITIATED" | "ACTIVE" | "EXPIRED" | "REVOKED";
  callbackUrl?: string;
}

/**
 * Offline HTTP stand-in for Composio v3 REST API (`connected_accounts` + `tools/execute`).
 * Enforces `x-api-key` and `connected_account_id` + `user_id` scoping per tenant.
 */
export class ComposioStub {
  readonly apiKey = `ak_stub_${randomUUID().slice(0, 8)}`;
  readonly accounts = new Map<string, StubConnectedAccount>();
  readonly calendars = new Map<string, StubCalendarEvent[]>();
  readonly sentEmails: StubSentEmail[] = [];
  readonly deletedAccounts: string[] = [];
  /** One-shot fault queue: next executeTool call either drops after applying or returns 503. */
  readonly faults: (
    | "drop_after_calendar_create"
    | "drop_after_calendar_patch"
    | "drop_after_gmail_send"
    | "http_503"
  )[] = [];

  #seq = 0;

  /** Marks a pending link as ACTIVE (simulating user completing OAuth). */
  activate(connectedAccountId: string): void {
    const acc = this.accounts.get(connectedAccountId);
    if (!acc)
      throw new Error(`Unknown connectedAccountId ${connectedAccountId}`);
    acc.status = "ACTIVE";
  }

  /** Mutates a calendar event externally (bumping etag) to test staleness checks. */
  externalEdit(
    connectedAccountId: string,
    eventId: string,
    summary: string,
  ): void {
    const events = this.calendars.get(connectedAccountId) ?? [];
    const ev = events.find((e) => e.id === eventId);
    if (!ev) throw new Error(`Unknown event ${eventId}`);
    ev.summary = summary;
    ev.etag = `"etag-${++this.#seq}"`;
    ev.updated = new Date().toISOString();
  }

  fetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    if (req.headers.get("x-api-key") !== this.apiKey) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const url = new URL(req.url);
    const bodyText = await req.text();
    const body = bodyText
      ? (JSON.parse(bodyText) as Record<string, unknown>)
      : {};

    // POST /api/v3/connected_accounts/link
    if (
      req.method === "POST" &&
      url.pathname === "/api/v3/connected_accounts/link"
    ) {
      const id = `ca_${++this.#seq}_${randomUUID().slice(0, 6)}`;
      const authConfigId = String(body.auth_config_id ?? "");
      const toolkit = authConfigId.includes("gmail")
        ? "gmail"
        : "googlecalendar";
      const account: StubConnectedAccount = {
        id,
        userId: String(body.user_id ?? ""),
        authConfigId,
        toolkit,
        status: "INITIATED",
        callbackUrl: body.callback_url ? String(body.callback_url) : undefined,
      };
      this.accounts.set(id, account);
      this.calendars.set(id, []);
      return Response.json(
        {
          connected_account_id: id,
          redirect_url: `https://connect.composio.test/link/${id}`,
          expires_at: "2027-01-01T00:00:00Z",
        },
        { status: 201 },
      );
    }

    // GET /api/v3/connected_accounts/:id
    if (
      req.method === "GET" &&
      url.pathname.startsWith("/api/v3/connected_accounts/")
    ) {
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const acc = this.accounts.get(id);
      if (!acc) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({
        id: acc.id,
        status: acc.status,
        user_id: acc.userId,
        auth_config: { id: acc.authConfigId },
        toolkit: { slug: acc.toolkit },
      });
    }

    // DELETE /api/v3/connected_accounts/:id
    if (
      req.method === "DELETE" &&
      url.pathname.startsWith("/api/v3/connected_accounts/")
    ) {
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      if (!this.accounts.has(id)) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      this.accounts.delete(id);
      this.calendars.delete(id);
      this.deletedAccounts.push(id);
      return Response.json({ deleted: true });
    }

    // POST /api/v3/tools/execute/:slug
    if (
      req.method === "POST" &&
      url.pathname.startsWith("/api/v3/tools/execute/")
    ) {
      const slug = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const accountId = String(body.connected_account_id ?? "");
      const userId = String(body.user_id ?? "");
      const args = (body.arguments ?? {}) as Record<string, unknown>;
      const acc = this.accounts.get(accountId);
      if (!acc || acc.status !== "ACTIVE" || acc.userId !== userId) {
        return Response.json(
          { error: "unauthorized_account" },
          { status: 401 },
        );
      }

      if (this.faults[0] === "http_503") {
        this.faults.shift();
        return Response.json(
          { error: "temporary_unavailable" },
          { status: 503 },
        );
      }

      return this.#execute(slug, acc, args);
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  #execute(
    slug: string,
    acc: StubConnectedAccount,
    args: Record<string, unknown>,
  ): Response {
    const events = this.calendars.get(acc.id) ?? [];

    switch (slug) {
      case "GOOGLECALENDAR_EVENTS_LIST": {
        const iCalUID = args.iCalUID ? String(args.iCalUID) : undefined;
        const showDeleted = Boolean(args.showDeleted);
        const timeMin = args.timeMin ? Date.parse(String(args.timeMin)) : null;
        const timeMax = args.timeMax ? Date.parse(String(args.timeMax)) : null;
        const items = events.filter((e) => {
          if (!showDeleted && e.status === "cancelled") return false;
          if (iCalUID && e.iCalUID !== iCalUID) return false;
          if (timeMin !== null && Date.parse(e.end.dateTime) <= timeMin)
            return false;
          if (timeMax !== null && Date.parse(e.start.dateTime) >= timeMax)
            return false;
          return true;
        });
        return Response.json({ successful: true, data: { items } });
      }

      case "GOOGLECALENDAR_CREATE_EVENT": {
        const id = `ev_${++this.#seq}`;
        const start = new Date(`${String(args.start_datetime)}Z`);
        const hours = Number(args.event_duration_hour ?? 0);
        const mins = Number(args.event_duration_minutes ?? 30);
        const end = new Date(start.getTime() + (hours * 60 + mins) * 60_000);
        const ev: StubCalendarEvent = {
          id,
          etag: `"etag-${++this.#seq}"`,
          updated: new Date().toISOString(),
          iCalUID: `${id}@google.com`,
          status: "confirmed",
          summary: String(args.summary ?? "(Untitled)"),
          description: args.description ? String(args.description) : undefined,
          location: args.location ? String(args.location) : undefined,
          start: { dateTime: start.toISOString() },
          end: { dateTime: end.toISOString() },
          organizer: { email: `${acc.userId}@example.com`, self: true },
          attendees: [],
        };
        events.push(ev);
        this.calendars.set(acc.id, events);
        if (this.faults[0] === "drop_after_calendar_create") {
          this.faults.shift();
          return Response.json({ error: "gateway_timeout" }, { status: 504 });
        }
        return Response.json({ successful: true, data: ev });
      }

      case "GOOGLECALENDAR_PATCH_EVENT": {
        const ev = events.find((e) => e.id === String(args.event_id ?? ""));
        if (!ev) return Response.json({ error: "not_found" }, { status: 404 });
        if (args.start_time) ev.start = { dateTime: String(args.start_time) };
        if (args.end_time) ev.end = { dateTime: String(args.end_time) };
        if (args.description !== undefined)
          ev.description = String(args.description);
        if (Array.isArray(args.attendees)) {
          ev.attendees = (args.attendees as string[]).map((email) => ({
            email,
          }));
        }
        ev.etag = `"etag-${++this.#seq}"`;
        ev.updated = new Date().toISOString();
        if (this.faults[0] === "drop_after_calendar_patch") {
          this.faults.shift();
          return Response.json({ error: "gateway_timeout" }, { status: 504 });
        }
        return Response.json({ successful: true, data: ev });
      }

      case "GOOGLECALENDAR_DELETE_EVENT": {
        const ev = events.find((e) => e.id === String(args.event_id ?? ""));
        if (!ev) return Response.json({ error: "not_found" }, { status: 404 });
        ev.status = "cancelled";
        ev.etag = `"etag-${++this.#seq}"`;
        return Response.json({ successful: true, data: { deleted: true } });
      }

      case "GMAIL_SEND_EMAIL": {
        if (acc.toolkit !== "gmail") {
          return Response.json({ error: "wrong_toolkit" }, { status: 403 });
        }
        const to = [
          String(args.recipient_email),
          ...((args.extra_recipients as string[] | undefined) ?? []),
        ];
        const id = `msg_${++this.#seq}`;
        this.sentEmails.push({
          id,
          userId: acc.userId,
          connectedAccountId: acc.id,
          to,
          subject: String(args.subject ?? ""),
          body: String(args.body ?? ""),
        });
        if (this.faults[0] === "drop_after_gmail_send") {
          this.faults.shift();
          return Response.json({ error: "gateway_timeout" }, { status: 504 });
        }
        return Response.json({ successful: true, data: { id } });
      }

      default:
        return Response.json(
          { error: `Tool ${slug} is not allowed` },
          { status: 403 },
        );
    }
  }
}
