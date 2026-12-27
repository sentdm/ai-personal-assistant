import "server-only";
import { parseJson, readBody } from "@/lib/http/read-body";
import {
  sentEventSchema,
  verifySentWebhook,
  type SentEventHandlers,
} from "./webhooks";

const MAX_BODY_BYTES = 1024 * 1024;

function reply(status: number, error?: string): Response {
  const headers = { "cache-control": "no-store" };
  return error
    ? Response.json({ error }, { status, headers })
    : new Response(null, { status, headers });
}

/**
 * Verify, parse and route a Sent webhook.
 *
 * A 2xx tells Sent the event is safe with us, so it is sent only after a handler finishes. A
 * handler must store the event durably before it returns. Anything without a handler gets a
 * 503, so Sent keeps it for a retry.
 */
export async function handleSentWebhook(
  request: Request,
  options: {
    secrets: readonly string[];
    handlers: SentEventHandlers;
    now?: Date;
  },
): Promise<Response> {
  if (options.secrets.length === 0) return reply(503, "webhook_not_configured");

  const body = await readBody(request, MAX_BODY_BYTES);
  if (!body) return reply(413, "body_too_large");

  const { secrets, now } = options;
  const verified = verifySentWebhook({
    headers: request.headers,
    body,
    secrets,
    now,
  });
  if (!verified.ok) return reply(401, "invalid_signature");

  const event = sentEventSchema.safeParse(parseJson(body));
  if (!event.success) return reply(400, "unrecognized_event");

  const handler = options.handlers[event.data.field];
  if (!handler) return reply(503, "event_not_supported");
  await handler(event.data, verified.deliveryId);
  return reply(204);
}
