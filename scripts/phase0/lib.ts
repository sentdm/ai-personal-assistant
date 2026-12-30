/**
 * Shared parts of the phase 0 scripts: saved state, the log, redaction, and a fetch that
 * can only change the test resources.
 */
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getEnv, requireEnv } from "@/lib/env";
import {
  createOrganizationClient,
  createProfileClient,
  type SentClient,
} from "@/lib/sent/client";
import { protectedRefusal, type ProtectedResources } from "@/lib/sent/guard";
import type { WriteOptions } from "@/lib/sent/transport";

/** Phase 2 runs these scripts too, with a folder of its own. */
export const RESULTS = process.env.LIVE_RESULTS_DIR || "scripts/phase0/results";
const STATE_FILE = join(RESULTS, "state.json");
const LOG_FILE = join(RESULTS, "log.jsonl");

// State --------------------------------------------------------------------

export interface WebhookState {
  id: string;
  /** Missing only if Sent didn't return one. */
  secret?: string;
}

/** Holds live credentials, so the file is ignored by Git and readable only by its owner. */
export interface State {
  agentId?: string;
  mcpToken?: string;
  mcpServerId?: string;
  ownerInstanceId?: string;
  webhooks?: { org?: WebhookState; agent?: WebhookState };
  /** Idempotency keys by operation, saved before the request goes out. */
  keys?: Record<string, string>;
}

export function readState(): State {
  if (!existsSync(STATE_FILE)) return {};
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
}

export function saveState(change: Partial<State>): State {
  const next = { ...readState(), ...change };
  mkdirSync(RESULTS, { recursive: true });
  // Rename, so the server never reads a half-written file.
  const temporary = `${STATE_FILE}.${process.pid}`;
  writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(temporary, STATE_FILE);
  return next;
}

export function requireState<K extends keyof State>(
  name: K,
): NonNullable<State[K]> {
  const value = readState()[name];
  if (value === undefined) throw new Error(`No ${name} saved yet.`);
  return value as NonNullable<State[K]>;
}

/** A fresh key for one intended change, saved before use. */
export function newWrite(operation: string): WriteOptions {
  const idempotencyKey = `phase0-${randomUUID()}`;
  saveState({ keys: { ...readState().keys, [operation]: idempotencyKey } });
  return { idempotencyKey };
}

// Redaction and log --------------------------------------------------------

const PRIVATE_KEY =
  /secret|api_key|^authorization$|^cookie$|token$|email|compliance/i;
/** Also matches the encoded form found in paths. */
const PHONE = /(?:\+|%2B)\d{8,15}/gi;

export const tail = (number: string) => `…${number.slice(-4)}`;

export function testNumber(): string {
  const number = getEnv().PHASE0_SENDER_NUMBERS?.[0];
  if (!number) throw new Error("PHASE0_SENDER_NUMBERS is not set.");
  return number;
}

export function testPhones(): string[] {
  const { OWNER_PHONE, STRANGER_PHONE } = getEnv();
  return [OWNER_PHONE, STRANGER_PHONE].filter((p) => p !== undefined);
}

function phoneLabel(number: string): string {
  const env = getEnv();
  if (number === env.OWNER_PHONE) return "<OWNER>";
  if (number === env.STRANGER_PHONE) return "<STRANGER>";
  if (number === env.PHASE0_SENDER_NUMBERS?.[0]) return "<TEST_NUMBER>";
  return tail(number);
}

/** Removes credentials and business records, and replaces phone numbers with labels. */
export function redact(value: unknown): unknown {
  if (typeof value === "string")
    return value.replace(PHONE, (n) => phoneLabel(n.replace(/^%2B/i, "+")));
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      PRIVATE_KEY.test(key) && child !== null ? "[redacted]" : redact(child),
    ]),
  );
}

export function log(kind: string, details: object): void {
  const entry = redact({ at: new Date().toISOString(), kind, ...details });
  mkdirSync(RESULTS, { recursive: true });
  appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export function show(value: unknown): void {
  console.log(JSON.stringify(redact(value), null, 2));
}

// Guarded access to Sent ---------------------------------------------------

export interface Allowed {
  agentId?: string;
  webhookIds: string[];
  number: string;
  /** The only people a script may start a conversation with. */
  phones: string[];
}

/**
 * Says why a request is refused, or undefined if it may go. The test agent shares a Sender
 * Profile with an agent we must not touch, so writes are refused unless listed here.
 */
export function refusal(
  request: { method: string; path: string; body?: string },
  allowed: Allowed,
  protectedResources?: ProtectedResources,
): string | undefined {
  const path = decodeURIComponent(request.path);
  const body = request.body
    ? (JSON.parse(request.body) as Record<string, unknown>)
    : {};
  const reason = protectedRefusal(
    { ...request, body },
    { resources: protectedResources },
  );
  if (reason) return reason;
  if (request.method === "GET") return undefined;

  const { method } = request;
  if (method === "POST" && path === "/v3/agents") {
    const channels = body.channels as { sender_ids?: unknown } | undefined;
    return sendsOnlyFrom(channels, allowed.number);
  }
  if (method === "POST" && path === "/v3/webhooks") return undefined;
  // The guard has checked that the message names its senders.
  if (method === "POST" && path === "/v3/messages") {
    const { sms } = body.channels as { sms: { from: string[] }[] };
    const to = body.to;
    return sms.every((s) => s.from.every((n) => n === allowed.number)) &&
      Array.isArray(to) &&
      to.length > 0 &&
      to.every((n: string) => allowed.phones.includes(n))
      ? undefined
      : "Only from the test number to a test phone.";
  }
  if (
    method === "DELETE" &&
    allowed.webhookIds.some((id) => path === `/v3/webhooks/${id}`)
  )
    return undefined;
  if (path.startsWith("/v3/channels/voice")) {
    if (method === "POST" && path === "/v3/channels/voice")
      return body.number === allowed.number
        ? undefined
        : "It isn't the test number.";
    if (method === "PATCH" && path === `/v3/channels/voice/${allowed.number}`)
      return undefined;
  }
  if (allowed.agentId) {
    const agent = `/v3/agents/${allowed.agentId}`;
    if (method === "PATCH" && path === `${agent}/draft` && body.channels)
      return sendsOnlyFrom(
        body.channels as { sender_ids?: unknown },
        allowed.number,
      );
    if (method === "POST" && path === `${agent}/instances`) {
      const people = body.instances as { phone_number?: string }[];
      return people.every((p) => allowed.phones.includes(p.phone_number ?? ""))
        ? undefined
        : "It isn't a test phone.";
    }
    if (path === agent || path.startsWith(`${agent}/`)) return undefined;
  }
  return "Phase 0 may only change its own test resources.";
}

function sendsOnlyFrom(
  channels: { sender_ids?: unknown } | undefined,
  number: string,
): string | undefined {
  const senders = channels?.sender_ids;
  return Array.isArray(senders) && senders.every((s) => s === number)
    ? undefined
    : "The agent may only use the test number.";
}

const guardedFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? init.body : undefined;
  const state = readState();
  const reason = refusal(
    { method, path: url.pathname, body },
    {
      agentId: state.agentId,
      webhookIds: Object.values(state.webhooks ?? {}).map((w) => w.id),
      number: testNumber(),
      phones: testPhones(),
    },
  );
  if (reason) throw new Error(`Refused ${method} ${url.pathname}. ${reason}`);

  const started = performance.now();
  const response = await fetch(input, init);
  const text = await response.text();
  let answer: unknown;
  try {
    answer = text ? JSON.parse(text) : undefined;
  } catch {
    answer = `[${text.length} bytes, not JSON]`;
  }
  log("api", {
    method,
    path: url.pathname + url.search,
    status: response.status,
    ms: Math.round(performance.now() - started),
    request_id: response.headers.get("x-request-id"),
    request: body && JSON.parse(body),
    response: answer,
  });
  return new Response(text || null, {
    status: response.status,
    headers: response.headers,
  });
};

/** Acts as the test Sender Profile. */
export function profileClient(): SentClient {
  return createProfileClient(requireEnv("SENT_DM_API_KEY"), {
    fetch: guardedFetch,
  });
}

/** Only for the organization's own webhook. */
export function organizationClient(): SentClient {
  return createOrganizationClient({ fetch: guardedFetch });
}

// Instances ----------------------------------------------------------------

export interface OpenInstance {
  id: string;
  state: string;
  contact_id?: unknown;
}

/**
 * Open instances from an untyped list response. Throws on any shape or paging it doesn't
 * understand, because an access check depends on the list being complete.
 */
export function openInstances(data: unknown): OpenInstance[] {
  const record = data as Record<string, unknown> | null;
  const items = Array.isArray(data)
    ? data
    : (record?.items ?? record?.instances);
  if (!Array.isArray(items)) throw new Error("Unknown instance list shape.");
  if (!Array.isArray(data) && record?.next_cursor)
    throw new Error("More instances than one page.");
  return items
    .map((item: Record<string, unknown>) => {
      const id = item.instance_id ?? item.id;
      if (typeof id !== "string" || typeof item.state !== "string")
        throw new Error("Unknown instance shape.");
      return { id, state: item.state, contact_id: item.contact_id };
    })
    .filter((item) => item.state !== "ended");
}

// Running ------------------------------------------------------------------

/** The public HTTPS address of the local ngrok tunnel. */
export async function tunnelUrl(): Promise<string> {
  const response = await fetch("http://127.0.0.1:4040/api/tunnels").catch(
    () => undefined,
  );
  const { tunnels = [] } = ((await response?.json()) ?? {}) as {
    tunnels?: { public_url: string }[];
  };
  const url = tunnels.find((t) => t.public_url.startsWith("https://"));
  if (!url) throw new Error("No ngrok tunnel. See scripts/phase0/README.md.");
  return url.public_url;
}

/** Runs the command named on the command line. */
export function run(commands: Record<string, () => Promise<void>>): void {
  const name = process.argv[2] ?? "";
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!command) {
    console.error(`Choose one of: ${Object.keys(commands).join(", ")}`);
    process.exitCode = 1;
    return;
  }
  command().catch((error: unknown) => {
    const { cause } = error as { cause?: unknown };
    console.error(redact(String(error)), cause ? redact(String(cause)) : "");
    process.exitCode = 1;
  });
}
