import { describe, expect, it } from "vitest";
import {
  decideWebApproval,
  listPendingWebApprovals,
} from "@/lib/approvals/web";
import { createComposioClient } from "@/lib/composio/client";
import {
  completeIntegrationConnect,
  disconnectIntegration,
  listTenantIntegrations,
  startIntegrationConnect,
} from "@/lib/composio/integrations";
import { composioCalendar } from "@/lib/providers/composio-calendar";
import { composioEmailSend } from "@/lib/providers/composio-email";
import { teardownTenant } from "@/lib/provisioning/teardown";
import { toolsFor } from "@/lib/tools";
import { ComposioStub } from "../../dev/composio-stub";
import { setUpWorld } from "../support/world";

const INTEGRATIONS_URL = "https://app.test/integrations";
const world = setUpWorld();

function wireComposio(stub: ComposioStub) {
  const client = createComposioClient({
    apiKey: stub.apiKey,
    baseUrl: "http://127.0.0.1:9",
    fetch: stub.fetch,
    timeoutMs: 1_000,
  });
  const composio = {
    client,
    authConfigs: {
      googlecalendar: "ac_googlecalendar_test",
      gmail: "ac_gmail_test",
    },
    integrationsUrl: INTEGRATIONS_URL,
  };
  const providers = {
    calendar: composioCalendar({
      db: world.app.db,
      client,
      integrationsUrl: INTEGRATIONS_URL,
      now: () => world.now,
    }),
    emailSend: composioEmailSend({
      db: world.app.db,
      client,
      integrationsUrl: INTEGRATIONS_URL,
      now: () => world.now,
    }),
    fetchPage: world.app.providers.fetchPage,
  };
  const tools = toolsFor(providers);
  Object.defineProperty(world.app, "providers", {
    value: providers,
    configurable: true,
  });
  world.app.composio = composio;
  world.app.tools = tools;
  return composio;
}

describe("Composio Google Calendar + send-only Gmail", () => {
  it("returns /integrations links when unconnected and never exposes Gmail read tools", async () => {
    const stub = new ComposioStub();
    wireComposio(stub);

    expect(world.app.tools.has("email_send")).toBe(true);
    expect(world.app.tools.has("email_search")).toBe(false);
    expect(world.app.tools.has("email_read")).toBe(false);

    const maya = await world.addPerson({ name: "Maya" });
    await maya.text("Hi");

    const cal = await maya.call("calendar_list", { days: 1 });
    expect(cal.isError).toBe(true);
    expect(cal.text).toContain(INTEGRATIONS_URL);
    expect(cal.text.toLowerCase()).not.toContain("composio");

    const email = await maya.call("email_send", {
      to: ["friend@example.com"],
      subject: "Hello",
      body: "Hi there",
    });
    expect(email.isError).toBe(true);
    expect(email.text).toContain(INTEGRATIONS_URL);
    expect(email.text.toLowerCase()).not.toContain("composio");
  });

  it("handles OAuth connect, Calendar CRUD, duplicate-write retry, staleness rejection, Gmail D6 approval, and disconnect", async () => {
    const stub = new ComposioStub();
    wireComposio(stub);

    const maya = await world.addPerson({ name: "Maya" });
    await maya.text("Hi");

    // 1. Connect Google Calendar via Composio link + verified callback
    const calLink = await startIntegrationConnect(world.app, {
      tenantId: maya.tenantId,
      toolkit: "googlecalendar",
      callbackUrl: `${INTEGRATIONS_URL}/callback?toolkit=googlecalendar`,
    });
    stub.activate(calLink.connectedAccountId);
    const calDone = await completeIntegrationConnect(world.app, {
      tenantId: maya.tenantId,
      toolkit: "googlecalendar",
    });
    expect(calDone).toEqual({ ok: true, status: "active" });

    // 2. Duplicate-write protection on calendar_create after a lost response
    stub.faults.push("drop_after_calendar_create");
    const firstTry = await maya.call("calendar_create", {
      title: "Dentist",
      starts_at: "2026-12-30T15:00",
      minutes: 45,
    });
    expect(firstTry.isError).toBe(true);
    const retry = await maya.call("calendar_create", {
      title: "Dentist",
      starts_at: "2026-12-30T15:00",
      minutes: 45,
    });
    expect(retry.isError).toBe(false);
    expect(stub.calendars.get(calLink.connectedAccountId)?.length).toBe(1);
    const eventId = /\(id ([\w-]+)\)/.exec(retry.text)![1]!;

    // 3. Move solo event succeeds and updates start time
    const moved = await maya.call("calendar_move", {
      id: eventId,
      starts_at: "2026-12-30T17:00",
    });
    expect(moved.isError).toBe(false);

    // 4. Staleness check: invite requires approval; external edit before approval cancels execution
    const inviteProposal = await maya.call("calendar_invite", {
      id: eventId,
      guests: ["guest@example.com"],
    });
    expect(inviteProposal.text).toContain("Not done yet");
    const pendingCal = await listPendingWebApprovals(world.app, maya.tenantId);
    expect(pendingCal).toHaveLength(1);

    // External edit bumps etag on Google Calendar before approval executes
    stub.externalEdit(calLink.connectedAccountId, eventId, "Dentist (edited)");
    const approvedCal = await decideWebApproval(world.app, {
      tenantId: maya.tenantId,
      actionId: pendingCal[0]!.actionId,
      decision: "approve",
    });
    expect(approvedCal).toEqual({ ok: true, status: "approved" });
    await world.settle();
    const calStatus = await maya.call("action_status", {
      action_id: pendingCal[0]!.actionId,
    });
    expect(calStatus.text).toContain("changed since you asked");

    // 5. Connect send-only Gmail, propose email, approve via D6, verify at-most-once send
    const gmailLink = await startIntegrationConnect(world.app, {
      tenantId: maya.tenantId,
      toolkit: "gmail",
      callbackUrl: `${INTEGRATIONS_URL}/callback?toolkit=gmail`,
    });
    stub.activate(gmailLink.connectedAccountId);
    expect(
      await completeIntegrationConnect(world.app, {
        tenantId: maya.tenantId,
        toolkit: "gmail",
      }),
    ).toEqual({ ok: true, status: "active" });

    const emailProp = await maya.call("email_send", {
      to: ["partner@example.com"],
      subject: "Dinner",
      body: "See you at 7pm.",
    });
    expect(emailProp.text).toContain("Not done yet");
    const pendingEmails = await listPendingWebApprovals(
      world.app,
      maya.tenantId,
    );
    expect(pendingEmails).toHaveLength(1);

    // Simulate lost response after Gmail already sent -> retry must NOT send a second email
    stub.faults.push("drop_after_gmail_send");
    await decideWebApproval(world.app, {
      tenantId: maya.tenantId,
      actionId: pendingEmails[0]!.actionId,
      decision: "approve",
    });
    await world.settle();
    world.pass(60_000);
    await world.settle();
    expect(stub.sentEmails).toHaveLength(1);
    const emailStatus = await maya.call("action_status", {
      action_id: pendingEmails[0]!.actionId,
    });
    expect(emailStatus.text).toContain("Check your Sent folder");

    // 6. Normal Gmail send succeeds once
    const emailProp2 = await maya.call("email_send", {
      to: ["partner@example.com"],
      subject: "Follow-up",
      body: "Running 5 mins late.",
    });
    const actionId2 = /with action ([\w-]+)/.exec(emailProp2.text)![1]!;
    await decideWebApproval(world.app, {
      tenantId: maya.tenantId,
      actionId: actionId2,
      decision: "approve",
    });
    await world.settle();
    expect(stub.sentEmails).toHaveLength(2);
    expect(
      (await maya.call("action_status", { action_id: actionId2 })).text,
    ).toContain("Done");

    // 7. Disconnect Gmail revokes Composio account and cancels pending email approvals
    await maya.call("email_send", {
      to: ["partner@example.com"],
      subject: "Will cancel",
      body: "Pending when disconnected",
    });
    expect(
      await listPendingWebApprovals(world.app, maya.tenantId),
    ).toHaveLength(1);
    const disc = await disconnectIntegration(world.app, {
      tenantId: maya.tenantId,
      toolkit: "gmail",
    });
    expect(disc).toEqual({ disconnected: true, cancelledActions: 1 });
    expect(stub.deletedAccounts).toContain(gmailLink.connectedAccountId);
    expect(await listPendingWebApprovals(world.app, maya.tenantId)).toEqual([]);

    // 8. Account teardown revokes remaining Composio accounts (Google Calendar)
    await teardownTenant(world.app, { tenantId: maya.tenantId });
    expect(stub.deletedAccounts).toContain(calLink.connectedAccountId);
    const afterStatus = await listTenantIntegrations(world.app, maya.tenantId);
    expect(afterStatus.every((s) => s.status === "disconnected")).toBe(true);
  });

  it("isolates Composio connected accounts strictly between tenants", async () => {
    const stub = new ComposioStub();
    wireComposio(stub);

    const maya = await world.addPerson({ name: "Maya" });
    const sam = await world.addPerson({ name: "Sam" });
    await maya.text("Hi");
    await sam.text("Hi");

    // Connect both tenants' calendars
    const mayaLink = await startIntegrationConnect(world.app, {
      tenantId: maya.tenantId,
      toolkit: "googlecalendar",
      callbackUrl: INTEGRATIONS_URL,
    });
    const samLink = await startIntegrationConnect(world.app, {
      tenantId: sam.tenantId,
      toolkit: "googlecalendar",
      callbackUrl: INTEGRATIONS_URL,
    });
    stub.activate(mayaLink.connectedAccountId);
    stub.activate(samLink.connectedAccountId);
    await completeIntegrationConnect(world.app, {
      tenantId: maya.tenantId,
      toolkit: "googlecalendar",
    });
    await completeIntegrationConnect(world.app, {
      tenantId: sam.tenantId,
      toolkit: "googlecalendar",
    });

    const created = await maya.call("calendar_create", {
      title: "Maya secret meeting",
      starts_at: "2026-12-30T15:00",
    });
    const mayaEventId = /\(id ([\w-]+)\)/.exec(created.text)![1]!;

    // Sam sees nothing of Maya's calendar and cannot mutate Maya's event ID
    const samList = await sam.call("calendar_list", {
      from: "2026-12-29",
      days: 7,
    });
    expect(samList.text).not.toContain("Maya secret meeting");
    const samMove = await sam.call("calendar_move", {
      id: mayaEventId,
      starts_at: "2026-12-31T15:00",
    });
    expect(samMove.isError).toBe(true);
    expect(samMove.text).toContain("no event with that id");
  });
});
