import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { WebhookFamily } from "./types";

const TOLERANCE_SECONDS = 300;
const MAX_SIGNATURES = 10;

export type WebhookVerification =
  | {
      ok: true;
      /** Same on every retry, so deduplicate on it. */ deliveryId: string;
    }
  | {
      ok: false;
      reason: "missing_headers" | "stale_timestamp" | "bad_signature";
    };

/**
 * Verify a version 2 Sent webhook (Standard Webhooks): HMAC-SHA256 over
 * `{webhook-id}.{webhook-timestamp}.{raw body}`, timestamp within 300 seconds.
 * https://docs.sent.dm/start/webhooks/signature-verification
 *
 * Pass the exact bytes received. During rotation pass both secrets.
 */
export function verifySentWebhook(input: {
  headers: Headers;
  body: Uint8Array;
  secrets: readonly string[];
  now?: Date;
}): WebhookVerification {
  const id = input.headers.get("webhook-id");
  const timestamp = input.headers.get("webhook-timestamp");
  const signatures = input.headers.get("webhook-signature");
  if (!id || !timestamp || !signatures)
    return { ok: false, reason: "missing_headers" };

  const now = (input.now ?? new Date()).getTime() / 1000;
  if (
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(now - Number(timestamp)) > TOLERANCE_SECONDS
  ) {
    return { ok: false, reason: "stale_timestamp" };
  }

  const candidates = signatures
    .split(" ")
    .filter((s) => s.startsWith("v1,"))
    .slice(0, MAX_SIGNATURES)
    .map((s) => Buffer.from(s.slice(3), "base64"));
  for (const secret of input.secrets) {
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    // An empty key would let anyone forge a signature.
    if (key.length === 0)
      throw new Error("A webhook secret is empty or not base64.");
    const expected = createHmac("sha256", key)
      .update(`${id}.${timestamp}.`)
      .update(input.body)
      .digest();
    if (
      candidates.some(
        (c) => c.length === expected.length && timingSafeEqual(c, expected),
      )
    ) {
      return { ok: true, deliveryId: id };
    }
  }
  return { ok: false, reason: "bad_signature" };
}

const FAMILIES = [
  "agent",
  "call",
  "channel",
  "contact",
  "link",
  "message",
  "templates",
] as const satisfies readonly WebhookFamily[];

export const sentEventSchema = z.looseObject({
  field: z.enum(FAMILIES),
  /** Such as `message.received` or `agent.decision`. */
  event: z.string().min(1),
  timestamp: z.string(),
  payload: z.looseObject({
    /** The Sender Profile or organization the event is about. Resolve the tenant from it. */
    account_id: z.string().optional(),
  }),
});
export type SentEvent = z.infer<typeof sentEventSchema>;

export type SentEventHandler = (
  event: SentEvent,
  deliveryId: string,
) => Promise<void>;
export type SentEventHandlers = Partial<
  Record<WebhookFamily, SentEventHandler>
>;
