import { expect, it, vi } from "vitest";
import { SentClient } from "@/lib/sent/client";
import { ProtectedResourceError } from "@/lib/sent/guard";
import { SentTransport } from "@/lib/sent/transport";
import { z } from "zod";

const PROTECTED_AGENT_ID = "00000000-0000-4000-8000-000000000099";
const PROTECTED_NUMBER = "+14155550198";

const fetchMock = vi.fn<typeof fetch>(async () =>
  Response.json({ success: true, data: { id: "a1", status: "draft" } }),
);
const options = {
  ...{ apiKey: "k", baseUrl: "https://api.sent.dm", fetch: fetchMock },
  protectedResources: {
    agentIds: [PROTECTED_AGENT_ID],
    numbers: [PROTECTED_NUMBER],
  },
};
const sent = new SentClient(options);
const write = { idempotencyKey: "op-1" };
const text = (extra: object) =>
  sent.messages.send(
    { to: ["+12125550111"], text: "Hi", ...extra } as never,
    write,
  );
const agent = (extra: object) =>
  sent.agents.create({ name: "A", ...extra } as never, write);

it.each<[string, () => Promise<unknown>]>([
  ["reading it", () => sent.agents.get(PROTECTED_AGENT_ID)],
  ["any case", () => sent.agents.get(PROTECTED_AGENT_ID.toUpperCase())],
  ["pausing it", () => sent.agents.pause(PROTECTED_AGENT_ID, write)],
  ["deleting it", () => sent.agents.delete(PROTECTED_AGENT_ID)],
  [
    "a webhook on it",
    () =>
      sent.webhooks.create(
        {
          display_name: "x",
          endpoint_url: "https://a.test",
          event_types: ["agent"],
          agent_id: PROTECTED_AGENT_ID,
        },
        write,
      ),
  ],
  [
    "its voice line",
    () => sent.channels.updateVoiceNumber(PROTECTED_NUMBER, {}, write),
  ],
  [
    "the default voice line",
    () =>
      sent.channels.updateVoiceNumber(
        "+12125550100",
        { default_for_app_calls: true } as never,
        write,
      ),
  ],
  [
    "an agent on its number",
    () => agent({ channels: { sender_ids: ["+1 (415) 555-0198"] } }),
  ],
  [
    "an agent on a sender we can't recognize",
    () => agent({ channels: { sender_ids: [crypto.randomUUID()] } }),
  ],
  ["a text to it", () => text({ to: ["14155550198"] })],
  ["a text with no sender", () => text({ channel: ["sms"] })],
  [
    "a text on another channel",
    () =>
      text({
        channel: ["sms", "whatsapp"],
        channels: { sms: [{ from: ["+12125550100"] }] },
      }),
  ],
  [
    "deleting a profile",
    () =>
      new SentTransport(options).request(z.unknown(), {
        method: "DELETE",
        path: "/v3/sender-profiles/p1",
      }),
  ],
  [
    "deleting a profile through the client",
    () => sent.senderProfiles.delete("p1"),
  ],
  [
    "deleting another profile than the one allowed",
    () => sent.allowingDeletionOf("p2").senderProfiles.delete("p1"),
  ],
  [
    "deleting anything under the one allowed",
    () =>
      new SentTransport({ ...options, deletableProfileId: "p1" }).request(
        z.unknown(),
        { method: "DELETE", path: "/v3/sender-profiles/p1/x" },
      ),
  ],
])("refuses %s, and sends nothing", async (_name, call) => {
  fetchMock.mockClear();
  await expect(call()).rejects.toThrow(ProtectedResourceError);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("lets one named profile be deleted", async () => {
  fetchMock.mockClear();
  await sent.allowingDeletionOf("p1").senderProfiles.delete("p1");
  expect(fetchMock).toHaveBeenCalledOnce();
  // The first client still can't.
  await expect(sent.senderProfiles.delete("p1")).rejects.toThrow(
    ProtectedResourceError,
  );
});

it("lets our own agent through", async () => {
  fetchMock.mockClear();
  await agent({ channels: { sender_ids: ["+12125550100"] } });
  expect(fetchMock).toHaveBeenCalledOnce();
});
