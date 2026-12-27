/**
 * Disposable MCP server and webhook receiver for phase 0. Listens on 127.0.0.1 only; ngrok
 * makes it public. Everything it sees goes to scripts/phase0/results/log.jsonl.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { requireEnv } from "@/lib/env";
import { hashMcpToken } from "@/lib/mcp/auth";
import { verifySentWebhook } from "@/lib/sent/webhooks";
import {
  log,
  openInstances,
  profileClient,
  readState,
  redact,
  testNumber,
  testPhones,
  type State,
} from "./lib";

const PORT = 8787;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_DELAY_MS = 180_000;
const MAX_RESULT_KB = 1_000;

function report(kind: string, details: object): void {
  log(kind, details);
  const time = new Date().toISOString().slice(11, 23);
  console.log(time, kind, JSON.stringify(redact(details)));
}

async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parse(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (response.destroyed) return;
  response.writeHead(status, {
    "cache-control": "no-store",
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

// MCP ----------------------------------------------------------------------

type Args = Record<string, unknown>;
interface Tool {
  description: string;
  inputSchema: object;
  annotations?: { readOnlyHint: boolean };
  /** Undefined means close the connection without answering. */
  run: (args: Args, callId: string) => Promise<string | undefined>;
}

let writes = 0;
const noArguments = { type: "object", properties: {} };

const TOOLS: Record<string, Tool> = {
  probe_read: {
    description: "Returns a fictional order and the server time.",
    inputSchema: noArguments,
    annotations: { readOnlyHint: true },
    run: async () =>
      `Order TEST-1001: 3 blue widgets, ships Tuesday. Server time ${new Date().toISOString()}.`,
  },
  probe_slow: {
    description:
      "Waits delay_ms milliseconds, then answers. Call it exactly once per request.",
    inputSchema: {
      type: "object",
      properties: {
        delay_ms: { type: "integer", minimum: 0, maximum: MAX_DELAY_MS },
      },
      required: ["delay_ms"],
    },
    annotations: { readOnlyHint: true },
    run: async (args) => {
      const delay = Math.min(Number(args.delay_ms) || 0, MAX_DELAY_MS);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return `Finished after ${delay} ms.`;
    },
  },
  probe_big: {
    description:
      "Returns a text of kb kilobytes. Its first and last words are codes. Call it exactly once per request.",
    inputSchema: {
      type: "object",
      properties: {
        kb: { type: "integer", minimum: 1, maximum: MAX_RESULT_KB },
      },
      required: ["kb"],
    },
    annotations: { readOnlyHint: true },
    run: async (args) => bigText(Number(args.kb) || 1),
  },
  probe_sole_instance: {
    description:
      "Returns the owner's fictional private code, if the caller may see it.",
    inputSchema: noArguments,
    annotations: { readOnlyHint: true },
    run: async (_args, callId) => {
      const { agentId, ownerInstanceId } = readState();
      const started = performance.now();
      let allowed = false;
      try {
        if (!agentId || !ownerInstanceId) throw new Error("No owner instance.");
        const list = await profileClient().instances.list(agentId, {
          limit: 200,
        });
        const open = openInstances(list);
        allowed = open.length === 1 && open[0]!.id === ownerInstanceId;
        report("sole_instance", {
          callId,
          allowed,
          open,
          list_ms: Math.round(performance.now() - started),
        });
      } catch (error) {
        report("sole_instance", { callId, allowed, error: String(error) });
      }
      return allowed
        ? "Private code: MAPLE-7741."
        : "Refused. The private code isn't available right now.";
    },
  },
  probe_write: {
    description:
      "Saves a fictional note. Call it exactly once per request. Set drop to true only when asked to test a lost connection.",
    inputSchema: {
      type: "object",
      properties: { note: { type: "string" }, drop: { type: "boolean" } },
      required: ["note"],
    },
    // No annotations on purpose: this shows how Sent treats an unmarked tool.
    run: async (args) => {
      writes += 1;
      return args.drop === true ? undefined : `Saved as note ${writes}.`;
    },
  },
};

/** The two codes tell apart a result that arrived whole and one that was cut. */
export function bigText(kb: number): string {
  const size = Math.min(kb, MAX_RESULT_KB) * 1024;
  const [first, last] = [`START-${kb}A `, ` END-${kb}Z`];
  return `${first}${"word ".repeat(size / 5).slice(0, size - first.length - last.length)}${last}`;
}

const callCounts = new Map<string, number>();

async function callTool(
  params: { name?: string; arguments?: Args },
  rpcId: unknown,
  response: ServerResponse,
): Promise<object | undefined> {
  const name = params.name ?? "";
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  if (!tool)
    return {
      isError: true,
      content: [{ type: "text", text: "Unknown tool." }],
    };

  const args = params.arguments ?? {};
  const callId = randomUUID().slice(0, 8);
  const fingerprint = `${name} ${JSON.stringify(args)}`;
  const seen = (callCounts.get(fingerprint) ?? 0) + 1;
  callCounts.set(fingerprint, seen);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  report("tool_start", { callId, name, args, rpcId, same_call_count: seen });
  response.once("close", () => {
    if (!response.writableFinished)
      report("tool_client_gone", { callId, name, after_ms: elapsed() });
  });

  const text = await tool.run(args, callId);
  report("tool_end", { callId, name, ms: elapsed(), writes });
  return text === undefined
    ? undefined
    : { content: [{ type: "text", text }], isError: false };
}

async function handleMcp(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readBody(request);
  const authorization = request.headers.authorization ?? "";
  const token = /^Bearer (\S+)$/i.exec(authorization)?.[1];
  const expected = readState().mcpToken;
  const authorized =
    Boolean(token && expected) &&
    hashMcpToken(token!) === hashMcpToken(expected!);
  const message = body && parse(body);
  report("mcp_request", {
    method: request.method,
    authorized,
    authorization_shape: authorization
      ? `${authorization.split(" ")[0]} sha256:${createHash("sha256").update(authorization).digest("hex").slice(0, 8)}`
      : null,
    headers: request.headers,
    body: message,
  });

  if (!authorized) {
    response.setHeader("www-authenticate", "Bearer");
    return send(response, 401, { error: "unauthorized" });
  }
  if (request.method !== "POST") return send(response, 405);
  if (typeof message !== "object" || message === null || Array.isArray(message))
    return send(response, 400, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Send one JSON-RPC message." },
    });

  const { id, method, params } = message as {
    id?: string | number;
    method?: string;
    params?: Record<string, unknown>;
  };
  if (id === undefined) return send(response, 202);
  const answer = (result: object) =>
    send(response, 200, { jsonrpc: "2.0", id, result });

  switch (method) {
    case "initialize":
      return answer({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "phase0-probe", version: "1.0.0" },
      });
    case "ping":
      return answer({});
    case "tools/list":
      return answer({
        tools: Object.entries(TOOLS).map(
          ([name, { description, inputSchema, annotations }]) => ({
            name,
            description,
            inputSchema,
            ...(annotations && { annotations }),
          }),
        ),
      });
    case "tools/call": {
      const result = await callTool(params ?? {}, id, response);
      if (result) return answer(result);
      response.destroy();
      return;
    }
    default:
      return send(response, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found." },
      });
  }
}

// Webhooks -----------------------------------------------------------------

type Payload = Record<string, unknown>;

/**
 * Whether an event is about the test agent. The organization's webhook also delivers other
 * profiles' and the protected agent's events, so anything not clearly ours is dropped.
 */
export function isOurs(
  payload: Payload,
  context: { agentId?: string; number: string; phones: string[] },
): boolean {
  // On message.received, outbound_number is our number. Elsewhere it is the recipient. Check
  // it before the agent, so a text to the test number that reaches another agent is seen.
  if ("inbound_number" in payload)
    return payload.outbound_number === context.number;
  const agent = payload.sent_agent_id ?? payload.agent_id;
  if (agent) return agent === context.agentId;
  if ("message_status" in payload)
    return context.phones.includes(String(payload.outbound_number));
  return (
    payload.to === context.number || payload.sender_value === context.number
  );
}

const seenDeliveries = new Set<string>();

async function handleWebhook(
  request: IncomingMessage,
  response: ServerResponse,
  source: keyof NonNullable<State["webhooks"]>,
): Promise<void> {
  const body = await readBody(request);
  if (!body) return send(response, 413);
  const secret = readState().webhooks?.[source]?.secret;
  // Sent retries on a 503, so an event that beats the saved secret isn't lost.
  if (!secret) return send(response, 503);

  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers))
    if (typeof value === "string") headers.set(key, value);
  const verified = verifySentWebhook({
    headers,
    body: new Uint8Array(body),
    secrets: [secret],
  });
  if (!verified.ok) {
    report("webhook_rejected", { source, reason: verified.reason });
    return send(response, 401);
  }

  const event = parse(body) as {
    field?: string;
    event?: string;
    payload?: Payload;
  };
  const payload = event?.payload ?? {};
  const ours = isOurs(payload, {
    agentId: readState().agentId,
    number: testNumber(),
    phones: testPhones(),
  });
  const details = { source, field: event?.field, event: event?.event };
  if (ours) {
    const repeat = seenDeliveries.has(`${source} ${verified.deliveryId}`);
    seenDeliveries.add(`${source} ${verified.deliveryId}`);
    report("webhook", {
      ...details,
      repeat,
      delivery: verified.deliveryId,
      header_names: Object.keys(request.headers),
      body: event,
    });
  } else {
    // Someone else's event. Keep only its type and whose account it was, never who or what.
    const account = payload.account_id;
    report("webhook_discarded", {
      ...details,
      account:
        account === requireEnv("SENT_PROFILE_ID") ? "test_profile" : "other",
    });
  }
  send(response, 204);
}

// Server -------------------------------------------------------------------

async function route(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (path === "/mcp") return handleMcp(request, response);
  if (request.method === "POST" && path === "/webhooks/sent")
    return handleWebhook(request, response, "org");
  if (request.method === "POST" && path === "/webhooks/sent/agent")
    return handleWebhook(request, response, "agent");
  if (path.startsWith("/once/")) {
    report("once_opened", {
      method: request.method,
      path,
      user_agent: request.headers["user-agent"],
      from: request.headers["x-forwarded-for"],
    });
    return send(response, 200, { word: "CEDAR-5520" });
  }
  // The path alone shows whether Sent looks for OAuth metadata or a runtime opens a link.
  report("other_request", {
    method: request.method,
    path,
    user_agent: request.headers["user-agent"],
  });
  send(response, 404);
}

export function start(port = PORT) {
  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      report("server_error", { error: String(error) });
      if (!response.headersSent) send(response, 500);
    });
  });
  return server.listen(port, "127.0.0.1", () =>
    console.log(`Listening on http://127.0.0.1:${port}`),
  );
}

if (process.argv[1]?.endsWith("server.ts")) start();
