import "server-only";
import { z } from "zod";
import { parseJson, readBody } from "@/lib/http/read-body";
import { authenticateMcpRequest, type ResolveMcpConnection } from "./auth";
import type { Broker } from "./broker";

const MAX_BODY_BYTES = 256 * 1024;
/** What Sent's client uses today, then what we answer to a client that names none we know. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18"];

const messageSchema = z.looseObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().min(1),
  params: z.looseObject({}).optional(),
});

const callSchema = z.looseObject({
  name: z.string().min(1),
  arguments: z.looseObject({}).optional(),
});

type Id = string | number | null;
const noStore = { "cache-control": "no-store" };

function rpcError(
  status: number,
  code: number,
  message: string,
  id: Id = null,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { jsonrpc: "2.0", id, error: { code, message } },
    { status, headers: { ...noStore, ...headers } },
  );
}

/**
 * Entry point for the tool broker. It authenticates first and reads the body only for a known
 * connection. Each request stands alone: Sent opens a new session for every tool call.
 */
export async function handleMcpRequest(
  request: Request,
  options: { resolveConnection: ResolveMcpConnection; broker: Broker },
): Promise<Response> {
  // Sent calls server to server. A browser would send Origin, so refuse it.
  if (request.headers.has("origin"))
    return rpcError(403, -32600, "Browser requests are not allowed.");

  const connection = await authenticateMcpRequest(
    request,
    options.resolveConnection,
  );
  if (!connection) {
    return rpcError(401, -32600, "Unauthorized.", null, {
      "www-authenticate": "Bearer",
    });
  }

  const body = await readBody(request, MAX_BODY_BYTES);
  if (!body) return rpcError(413, -32600, "Request too large.");
  const message = messageSchema.safeParse(parseJson(body));
  if (!message.success)
    return rpcError(400, -32600, "Invalid JSON-RPC request.");

  const { id, method, params } = message.data;
  // A message without an ID is a notification and gets no answer.
  if (id === undefined)
    return new Response(null, { status: 202, headers: noStore });
  const answer = (result: object) =>
    Response.json({ jsonrpc: "2.0", id, result }, { headers: noStore });

  switch (method) {
    case "initialize": {
      const asked = String(params?.protocolVersion);
      return answer({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked)
          ? asked
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "instinct", version: "1.0.0" },
      });
    }
    case "ping":
      return answer({});
    case "tools/list":
      return answer({ tools: options.broker.list() });
    case "tools/call": {
      const call = callSchema.safeParse(params);
      if (!call.success)
        return rpcError(200, -32602, "Name a tool to call.", id);
      const { text, isError } = await options.broker.call(
        connection,
        call.data.name,
        call.data.arguments,
      );
      return answer({ content: [{ type: "text", text }], isError });
    }
    // Sent tries a newer method first and falls back to initialize when it gets this.
    default:
      return rpcError(200, -32601, "Method not found.", id);
  }
}
