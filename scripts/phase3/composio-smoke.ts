import { randomUUID } from "node:crypto";
import { createComposioClient } from "@/lib/composio/client";
import { requireEnv } from "@/lib/env";

/**
 * Live Composio smoke test (Step 2).
 *
 * Modes:
 *   link   — Creates connect links for one smoke-test user (`googlecalendar` + `gmail`).
 *   verify — Runs Calendar CRUD, duplicate-write/staleness checks, Gmail send (if `--to`),
 *            and connected-account revocation (`--revoke`) against live Composio.
 */
async function main() {
  const mode = process.argv[2] ?? "link";
  const client = createComposioClient({
    apiKey: requireEnv("COMPOSIO_API_KEY"),
    timeoutMs: 15_000,
  });
  const calAuthConfig = requireEnv("COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID");
  const gmailAuthConfig = requireEnv("COMPOSIO_GMAIL_AUTH_CONFIG_ID");

  if (mode === "link") {
    const userId = process.argv[3] ?? `smoke-${randomUUID().slice(0, 8)}`;
    const base = (process.env.APP_BASE_URL ?? "http://localhost:3000").replace(
      /\/$/,
      "",
    );
    const cal = await client.createLink({
      authConfigId: calAuthConfig,
      userId,
      callbackUrl: `${base}/integrations?connected=googlecalendar`,
    });
    const gmail = await client.createLink({
      authConfigId: gmailAuthConfig,
      userId,
      callbackUrl: `${base}/integrations?connected=gmail`,
    });
    console.log(
      JSON.stringify(
        {
          userId,
          googlecalendar: {
            connectedAccountId: cal.connected_account_id,
            redirectUrl: cal.redirect_url,
          },
          gmail: {
            connectedAccountId: gmail.connected_account_id,
            redirectUrl: gmail.redirect_url,
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (mode === "verify") {
    const userId = arg("--user");
    const calId = arg("--cal");
    const gmailId = arg("--gmail");
    const to = arg("--to");
    const revoke = process.argv.includes("--revoke");
    if (!userId || !calId) {
      throw new Error(
        "Usage: verify --user <id> --cal <ca_id> [--gmail <ca_id> --to <email>] [--revoke]",
      );
    }

    const calStatus = await client.getConnectedAccount(calId);
    console.log("Calendar account status:", calStatus?.status);
    if (calStatus?.status?.toUpperCase() !== "ACTIVE") {
      throw new Error("Calendar connected account is not ACTIVE yet.");
    }

    const writeId = randomUUID();
    const start = new Date(Date.now() + 48 * 60 * 60 * 1000);
    start.setUTCMinutes(0, 0, 0);
    const created = await client.executeTool({
      toolSlug: "GOOGLECALENDAR_CREATE_EVENT",
      connectedAccountId: calId,
      userId,
      args: {
        calendar_id: "primary",
        summary: "Instinct Composio Smoke Test",
        description: `[instinct-writes:${writeId}]`,
        start_datetime: start.toISOString().slice(0, 19),
        timezone: "UTC",
        event_duration_hour: 0,
        event_duration_minutes: 30,
        send_updates: false,
        exclude_organizer: true,
        create_meeting_room: false,
      },
    });
    console.log(
      "CREATE:",
      created.successful,
      created.error,
      JSON.stringify(created.data).slice(0, 600),
    );
    if (!created.successful) throw new Error("Calendar create failed");

    const ev = unwrap(created.data);
    const eventId = String(ev.id);
    const etag1 = String(ev.etag ?? ev.updated ?? "");
    const ical = String(ev.iCalUID ?? `${eventId}@google.com`);

    const listed = await client.executeTool({
      toolSlug: "GOOGLECALENDAR_EVENTS_LIST",
      connectedAccountId: calId,
      userId,
      args: {
        calendarId: "primary",
        iCalUID: ical,
        singleEvents: true,
        showDeleted: true,
        maxResults: 10,
      },
    });
    console.log(
      "LIST BY ICAL:",
      listed.successful,
      JSON.stringify(listed.data).slice(0, 600),
    );

    const movedStart = new Date(start.getTime() + 60 * 60 * 1000);
    const movedEnd = new Date(movedStart.getTime() + 30 * 60 * 1000);
    const patched = await client.executeTool({
      toolSlug: "GOOGLECALENDAR_PATCH_EVENT",
      connectedAccountId: calId,
      userId,
      args: {
        calendar_id: "primary",
        event_id: eventId,
        start_time: movedStart.toISOString(),
        end_time: movedEnd.toISOString(),
        timezone: "UTC",
        send_updates: "none",
        description: `[instinct-writes:${writeId}]`,
      },
    });
    const ev2 = unwrap(patched.data);
    const etag2 = String(ev2.etag ?? ev2.updated ?? "");
    console.log("PATCH:", patched.successful, {
      etagChanged: etag1 !== etag2,
      etag1,
      etag2,
    });

    const deleted = await client.executeTool({
      toolSlug: "GOOGLECALENDAR_DELETE_EVENT",
      connectedAccountId: calId,
      userId,
      args: { calendar_id: "primary", event_id: eventId },
    });
    console.log("DELETE:", deleted.successful, deleted.error);

    if (gmailId && to) {
      const gmStatus = await client.getConnectedAccount(gmailId);
      console.log("Gmail account status:", gmStatus?.status);
      const sent = await client.executeTool({
        toolSlug: "GMAIL_SEND_EMAIL",
        connectedAccountId: gmailId,
        userId,
        args: {
          user_id: "me",
          recipient_email: to,
          subject: "Instinct Composio Send-Only Smoke Test",
          body: "Automated smoke test from Instinct on Sent (send-only Gmail via Composio).",
          is_html: false,
        },
      });
      console.log(
        "GMAIL SEND:",
        sent.successful,
        sent.error,
        JSON.stringify(sent.data).slice(0, 400),
      );
      // Confirm read tool is blocked on send-only auth config!
      try {
        const readAttempt = await client.executeTool({
          toolSlug: "GMAIL_FETCH_EMAILS",
          connectedAccountId: gmailId,
          userId,
          args: { user_id: "me", max_results: 1 },
        });
        console.log("GMAIL READ ATTEMPT (should fail):", readAttempt);
      } catch (err) {
        console.log(
          "GMAIL READ BLOCKED:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    if (revoke) {
      await client.deleteConnectedAccount(calId);
      console.log(
        "REVOKED CAL:",
        (await client.getConnectedAccount(calId)) ?? "deleted",
      );
      if (gmailId) {
        await client.deleteConnectedAccount(gmailId);
        console.log(
          "REVOKED GMAIL:",
          (await client.getConnectedAccount(gmailId)) ?? "deleted",
        );
      }
    }
  }
}

function arg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function unwrap(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object") return {};
  const rec = data as Record<string, unknown>;
  if (rec.response_data && typeof rec.response_data === "object") {
    return rec.response_data as Record<string, unknown>;
  }
  return rec;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
