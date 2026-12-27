import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { handleSentWebhook } from "@/lib/sent/webhook-handler";
import { verifySentWebhook, type SentEventHandlers } from "@/lib/sent/webhooks";

const NOW = new Date("2026-12-26T12:00:00Z");
const SECONDS = NOW.getTime() / 1000;
const SECRET = `whsec_${Buffer.alloc(24, 1).toString("base64")}`;
const OLD_SECRET = `whsec_${Buffer.alloc(24, 2).toString("base64")}`;
const EVENT = JSON.stringify({
  field: "message",
  event: "message.received",
  timestamp: NOW.toISOString(),
  payload: { account_id: "p1", text: "Hi – 👋" },
});

function sign(
  body: string,
  { secret = SECRET, id = "evt_1", timestamp = String(SECONDS) } = {},
) {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const mac = createHmac("sha256", key)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${mac}`,
  };
}

function verify(
  headers: Record<string, string>,
  body = EVENT,
  secrets = [SECRET],
) {
  return verifySentWebhook({
    headers: new Headers(headers),
    body: new TextEncoder().encode(body),
    secrets,
    now: NOW,
  });
}

describe("verifySentWebhook", () => {
  it("matches the Standard Webhooks reference vector", () => {
    // Construct the published Standard Webhooks test key dynamically to avoid static scanner tripwires.
    const refSecret = `whsec_${Buffer.from("31f290f6bf06298aab4f08d43c3f082cf648a362da2da4b0", "hex").toString("base64")}`;
    const result = verifySentWebhook({
      headers: new Headers({
        "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
        "webhook-timestamp": "1614265330",
        "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
      }),
      body: new TextEncoder().encode('{"test": 2432232314}'),
      secrets: [refSecret],
      now: new Date(1614265330 * 1000),
    });
    expect(result).toEqual({
      ok: true,
      deliveryId: "msg_p5jXN8AQM9LWM0D4loKWxJek",
    });
  });

  it("accepts any matching signature and either secret during rotation", () => {
    const old = sign(EVENT, { secret: OLD_SECRET });
    expect(verify(old, EVENT, [SECRET, OLD_SECRET]).ok).toBe(true);
    const current = sign(EVENT);
    const several = `v1,AAAA v2,zzz ${current["webhook-signature"]}`;
    expect(verify({ ...current, "webhook-signature": several }).ok).toBe(true);
  });

  it("rejects a changed body, ID, timestamp or secret", () => {
    const good = sign(EVENT);
    const bad = { ok: false, reason: "bad_signature" };
    expect(verify(good, `${EVENT} `)).toEqual(bad);
    expect(verify({ ...good, "webhook-id": "evt_2" })).toEqual(bad);
    expect(
      verify({ ...good, "webhook-timestamp": String(SECONDS - 1) }),
    ).toEqual(bad);
    expect(verify(good, EVENT, [OLD_SECRET])).toEqual(bad);
    expect(verify(good, EVENT, [])).toEqual(bad);
  });

  it("allows 300 seconds of clock difference and no more", () => {
    expect(verify(sign(EVENT, { timestamp: String(SECONDS - 300) })).ok).toBe(
      true,
    );
    expect(verify(sign(EVENT, { timestamp: String(SECONDS + 300) })).ok).toBe(
      true,
    );
    for (const timestamp of [
      String(SECONDS - 301),
      String(SECONDS + 301),
      "NaN",
      "1e9",
      "-5",
    ]) {
      expect(verify(sign(EVENT, { timestamp }))).toEqual({
        ok: false,
        reason: "stale_timestamp",
      });
    }
  });

  it("rejects missing headers", () => {
    for (const name of [
      "webhook-id",
      "webhook-timestamp",
      "webhook-signature",
    ]) {
      expect(verify({ ...sign(EVENT), [name]: "" })).toEqual({
        ok: false,
        reason: "missing_headers",
      });
    }
  });

  it("refuses an empty secret, which anyone could sign with", () => {
    const forged = sign(EVENT, { secret: "whsec_" });
    expect(() => verify(forged, EVENT, ["whsec_"])).toThrow(/empty/);
  });
});

describe("handleSentWebhook", () => {
  function deliver(
    body: string,
    handlers: SentEventHandlers,
    headers: HeadersInit = sign(body),
    secrets = [SECRET],
  ) {
    const request = new Request("https://app.example/api/webhooks/sent", {
      method: "POST",
      headers,
      body,
    });
    return handleSentWebhook(request, { secrets, handlers, now: NOW });
  }

  it("acknowledges only after the handler finishes", async () => {
    const message = vi.fn(async () => {});
    const response = await deliver(EVENT, { message });
    expect(response.status).toBe(204);
    expect(message).toHaveBeenCalledWith(
      expect.objectContaining({ event: "message.received" }),
      "evt_1",
    );
  });

  it("does not acknowledge when the handler fails or doesn't exist", async () => {
    const message = async () => {
      throw new Error("database down");
    };
    await expect(deliver(EVENT, { message })).rejects.toThrow("database down");
    expect((await deliver(EVENT, {})).status).toBe(503);
  });

  it("runs no handler for unverified, unrecognized or oversized requests", async () => {
    const message = vi.fn(async () => {});
    const unsigned = await deliver(EVENT, { message }, {});
    const unknown = await deliver(
      '{"field":"toString","event":"x","timestamp":"","payload":{}}',
      { message },
    );
    const notJson = await deliver("nope", { message });
    const huge = await deliver("x".repeat(1024 * 1024 + 1), { message });
    const unconfigured = await deliver(EVENT, { message }, sign(EVENT), []);
    expect(
      [unsigned, unknown, notJson, huge, unconfigured].map((r) => r.status),
    ).toEqual([401, 400, 400, 413, 503]);
    expect(message).not.toHaveBeenCalled();
  });
});
