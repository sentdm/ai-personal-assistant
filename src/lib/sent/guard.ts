import "server-only";
import { getEnv } from "@/lib/env";

const E164 = /^\+[1-9]\d{7,14}$/;

/**
 * Optional resources on a shared Sender Profile that no code here may touch.
 * Configured via `SENT_PROTECTED_AGENT_IDS` and `SENT_PROTECTED_NUMBERS`.
 * The transport checks every request before it leaves this process.
 */
export interface ProtectedResources {
  agentIds?: readonly string[];
  numbers?: readonly string[];
}

/** Nothing was sent. */
export class ProtectedResourceError extends Error {
  override readonly name = "ProtectedResourceError";
}

export interface GuardedRequest {
  method: string;
  /** With its query, encoded or not. */
  path: string;
  body?: unknown;
}

function defaultProtectedResources(): ProtectedResources {
  const env = getEnv();
  return {
    agentIds: env.SENT_PROTECTED_AGENT_IDS,
    numbers: env.SENT_PROTECTED_NUMBERS,
  };
}

/** Whether this number may never go to a tenant. */
export function isProtectedNumber(number: string): boolean {
  return defaultProtectedResources().numbers?.includes(number) ?? false;
}

/**
 * Why a request must not go out, or undefined if it may. `deletableProfileId` is the only Sender
 * Profile that may be deleted. Leave it out and none may.
 */
export function protectedRefusal(
  request: GuardedRequest,
  {
    deletableProfileId,
    resources = defaultProtectedResources(),
  }: { deletableProfileId?: string; resources?: ProtectedResources } = {},
): string | undefined {
  const { method, body } = request;
  const path = decodeURIComponent(request.path);
  const agentIds = (resources.agentIds ?? []).map((id) => id.toLowerCase());
  const numberDigits = (resources.numbers ?? []).map((n) =>
    n.replace(/^\+1/, "").replace(/\D/g, ""),
  );

  if (
    (agentIds.length > 0 || numberDigits.length > 0) &&
    [path, ...stringsIn(body)].some((text) =>
      namesProtected(text, agentIds, numberDigits),
    )
  ) {
    return "It names a protected agent or phone number.";
  }
  if (method === "GET") return undefined;

  if (
    path.startsWith("/v3/sender-profiles/") &&
    method === "DELETE" &&
    (!deletableProfileId ||
      path !== `/v3/sender-profiles/${deletableProfileId}`)
  )
    return "Deleting a Sender Profile releases its numbers.";
  const fields = (body ?? {}) as Record<string, unknown>;
  if ("default_for_app_calls" in fields)
    return "It could move the default voice line away from an existing agent.";
  // A sender can also be named by a UUID, and we can't tell whose number that is.
  const { sender_ids } = (fields.channels ?? {}) as { sender_ids?: unknown };
  if (sender_ids !== undefined && !allNumbers(sender_ids))
    return "Name senders by E.164 phone number so protected numbers can be recognized.";
  if (path === "/v3/messages" && !namesItsSender(fields))
    return "Specify an explicit SMS sender number so Sent cannot pick a protected one.";
  return undefined;
}

function namesProtected(
  text: string,
  agentIds: readonly string[],
  numberDigits: readonly string[],
): boolean {
  const lower = text.toLowerCase();
  if (agentIds.some((id) => lower.includes(id))) return true;
  const digits = text.replace(/\D/g, "");
  return numberDigits.some((d) => d.length > 0 && digits.includes(d));
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "number") return [String(value)];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => [
    key,
    ...stringsIn(child),
  ]);
}

const allNumbers = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every((v) => typeof v === "string" && E164.test(v));

/** SMS only, from listed numbers. Any other channel would leave the choice to Sent. */
function namesItsSender(fields: Record<string, unknown>): boolean {
  const { channel, channels } = fields as {
    channel?: unknown;
    channels?: { sms?: { from?: unknown }[] };
  };
  const from = Array.isArray(channels?.sms)
    ? channels.sms.flatMap((entry) => entry.from ?? [null])
    : [];
  return (
    JSON.stringify(channel) === '["sms"]' && from.length > 0 && allNumbers(from)
  );
}
