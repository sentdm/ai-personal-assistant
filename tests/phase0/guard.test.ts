import { describe, expect, it } from "vitest";
import { openInstances, redact, refusal } from "../../scripts/phase0/lib";
import { bigText, isOurs } from "../../scripts/phase0/server";

const PROTECTED_AGENT_ID = "00000000-0000-4000-8000-000000000099";
const PROTECTED_NUMBER = "+14155550198";
const NUMBER = "+12125550100";
const OWNER = "+12125550111";
const allowed = {
  agentId: "a1",
  webhookIds: ["w1"],
  number: NUMBER,
  phones: [OWNER],
};
const check = (method: string, path: string, body?: object) =>
  refusal({ method, path, body: body && JSON.stringify(body) }, allowed, {
    agentIds: [PROTECTED_AGENT_ID],
    numbers: [PROTECTED_NUMBER],
  });
const text = (from: string, to: string) => ({
  to: [to],
  text: "Hi",
  channel: ["sms"],
  channels: { sms: [{ from: [from] }] },
});
const people = (phone_number: string) => ({ instances: [{ phone_number }] });

describe("what the phase 0 scripts may send", () => {
  it.each<[string, string, object?]>([
    ["GET", "/v3/agents"],
    ["POST", "/v3/agents", { channels: { sender_ids: [NUMBER] } }],
    ["PATCH", "/v3/agents/a1/guardrails", {}],
    ["DELETE", "/v3/agents/a1"],
    ["POST", "/v3/agents/a1/instances", people(OWNER)],
    ["DELETE", "/v3/webhooks/w1"],
    ["POST", "/v3/messages", text(NUMBER, OWNER)],
    ["POST", "/v3/channels/voice", { number: NUMBER }],
    ["PATCH", "/v3/channels/voice/%2B12125550100", { agent_id: "a1" }],
  ])("allows %s %s", (method, path, body) => {
    expect(check(method, path, body)).toBeUndefined();
  });

  it.each<[string, string, object?]>([
    ["GET", `/v3/agents/${PROTECTED_AGENT_ID}`],
    ["POST", `/v3/agents/${PROTECTED_AGENT_ID}/pause`],
    ["POST", "/v3/agents", { channels: { sender_ids: ["+12125550199"] } }],
    ["POST", "/v3/agents", {}],
    ["PATCH", "/v3/agents/a1/draft", { channels: { sender_ids: ["x"] } }],
    ["POST", "/v3/agents/a10/stop"],
    ["POST", "/v3/agents/a1/instances", people("+12125550199")],
    ["DELETE", "/v3/webhooks/w2"],
    ["POST", "/v3/channels/voice", { number: "+12125550199" }],
    ["POST", "/v3/channels/voice", {}],
    [
      "PATCH",
      "/v3/channels/voice/%2B12125550100",
      { default_for_app_calls: true },
    ],
    ["PATCH", "/v3/channels/voice/%2B14155550198", { agent_id: null }],
    ["DELETE", "/v3/sender-profiles/p1"],
    ["POST", "/v3/messages", {}],
    ["POST", "/v3/messages", text(NUMBER, "+12125550199")],
    ["POST", "/v3/messages", text("+12125550199", OWNER)],
  ])("refuses %s %s", (method, path, body) => {
    expect(check(method, path, body)).toBeTypeOf("string");
  });
});

describe("which webhook events are kept", () => {
  const context = { agentId: "a1", number: NUMBER, phones: [OWNER] };
  const other = "+12125550199";

  it.each([
    { agent_id: "a1" },
    { sent_agent_id: "a1", outbound_number: OWNER, message_status: "SENT" },
    { inbound_number: other, outbound_number: NUMBER },
    { inbound_number: OWNER, outbound_number: NUMBER, sent_agent_id: "era" },
    { to: NUMBER, from: OWNER },
  ])("keeps %j", (payload) => expect(isOurs(payload, context)).toBe(true));

  it.each([
    {},
    { agent_id: "era" },
    { sent_agent_id: "era", outbound_number: OWNER, message_status: "SENT" },
    { inbound_number: OWNER, outbound_number: other },
    { outbound_number: other, message_status: "SENT" },
    { to: other, from: OWNER },
  ])("drops %j", (payload) => expect(isOurs(payload, context)).toBe(false));
});

it("redacts phone numbers in text and paths, and credentials by name", () => {
  const seen = JSON.stringify(
    redact({
      path: "/v3/channels/voice/%2B12125550199",
      text: "Call +12125550199",
      signing_secret: "whsec_x",
      headers: { authorization: "Bearer x" },
    }),
  );
  expect(seen).not.toMatch(/212555|whsec|Bearer/);
  expect(seen).toContain("…0199");
});

describe("openInstances", () => {
  it("keeps every state except ended", () => {
    const items = ["waiting", "ended", "new-state"].map((state, i) => ({
      instance_id: `i${i}`,
      state,
    }));
    expect(openInstances({ items }).map((i) => i.id)).toEqual(["i0", "i2"]);
  });

  it.each([
    null,
    {},
    { items: [{ id: "i1" }] },
    { items: [], next_cursor: "more" },
  ])("throws on %j", (data) => expect(() => openInstances(data)).toThrow());
});

it("makes test results of an exact size, with a code at each end", () => {
  for (const kb of [1, 10, 100, 1_000]) {
    const text = bigText(kb);
    expect(text).toHaveLength(kb * 1024);
    expect(text.startsWith(`START-${kb}A `)).toBe(true);
    expect(text.endsWith(` END-${kb}Z`)).toBe(true);
  }
});
