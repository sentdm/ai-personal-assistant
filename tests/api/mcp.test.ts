import { describe, expect, it, vi } from "vitest";
import {
  createMcpToken,
  hashMcpToken,
  type McpConnection,
} from "@/lib/mcp/auth";
import { handleMcpRequest } from "@/lib/mcp/handler";

const connection: McpConnection = {
  connectionId: "c1",
  tenantId: "t1",
  userId: "u1",
  workspaceId: "w1",
  accountId: "p1",
  agentId: "a1",
  ownerContactId: "o1",
  ownerInstanceId: "i1",
  owner: { name: "Maya", timeZone: "UTC" },
};
const { token, tokenHash } = createMcpToken();

function call(
  headers: HeadersInit,
  body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
) {
  const resolveConnection = vi.fn(async (hash: string) =>
    hash === tokenHash ? connection : undefined,
  );
  const broker = {
    list: () => [{ name: "memory_search" }],
    call: vi.fn(async () => ({ text: "Found it.", isError: false })),
  };
  const request = new Request("https://app.example/api/mcp", {
    method: "POST",
    headers,
    body,
  });
  return {
    request,
    resolveConnection,
    broker,
    response: handleMcpRequest(request, { resolveConnection, broker }),
  };
}

describe("MCP entry point", () => {
  it("creates unique tokens and stores only their hash", () => {
    expect(createMcpToken().token).not.toBe(token);
    expect(tokenHash).toBe(hashMcpToken(token));
    expect(tokenHash).not.toContain(token);
  });

  it.each([
    {},
    { authorization: token },
    { authorization: `Basic ${token}` },
    { authorization: "Bearer short" },
  ])(
    "rejects malformed credentials before any lookup (%#)",
    async (headers) => {
      const { request, resolveConnection, response } = call(
        headers as HeadersInit,
      );
      expect((await response).status).toBe(401);
      expect((await response).headers.get("www-authenticate")).toBe("Bearer");
      expect(resolveConnection).not.toHaveBeenCalled();
      expect(request.bodyUsed).toBe(false);
    },
  );

  it("rejects an unknown token without reading the body", async () => {
    const { request, response } = call({
      authorization: `Bearer ${createMcpToken().token}`,
    });
    expect((await response).status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  });

  it("refuses browsers, even with a valid token", async () => {
    const { response } = call({
      authorization: `Bearer ${token}`,
      origin: "https://evil.example",
    });
    expect((await response).status).toBe(403);
  });

  const headers = { authorization: `Bearer ${token}` };
  const rpc = (method: string, params?: object, id: number | undefined = 2) =>
    call(headers, JSON.stringify({ jsonrpc: "2.0", id, method, params }));

  it("passes a tool call to the broker with the token's connection", async () => {
    const { broker, response } = rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "ramen" },
    });
    expect(await (await response).json()).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [{ type: "text", text: "Found it." }],
        isError: false,
      },
    });
    expect(broker.call).toHaveBeenCalledWith(connection, "memory_search", {
      query: "ramen",
    });
  });

  it("follows the handshake Sent uses", async () => {
    // Sent tries this newer method first and falls back when it is unknown.
    const discover = await rpc("server/discover").response;
    expect(discover.status).toBe(200);
    expect(await discover.json()).toMatchObject({ error: { code: -32601 } });

    const hello = await rpc("initialize", { protocolVersion: "2025-11-25" })
      .response;
    expect(await hello.json()).toMatchObject({
      result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
    });
    const old = await rpc("initialize", { protocolVersion: "2024-01-01" })
      .response;
    expect(await old.json()).toMatchObject({
      result: { protocolVersion: "2025-11-25" },
    });

    const note = await call(
      headers,
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    ).response;
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");

    const list = await rpc("tools/list").response;
    expect(await list.json()).toMatchObject({
      result: { tools: [{ name: "memory_search" }] },
    });
  });

  it("refuses a tool call that names no tool", async () => {
    const { broker, response } = rpc("tools/call", { arguments: {} });
    expect(await (await response).json()).toMatchObject({
      error: { code: -32602 },
    });
    expect(broker.call).not.toHaveBeenCalled();
  });

  it("rejects bad and oversized bodies", async () => {
    expect((await call(headers, "[]").response).status).toBe(400);
    expect(
      (await call(headers, "x".repeat(256 * 1024 + 1)).response).status,
    ).toBe(413);
  });
});
