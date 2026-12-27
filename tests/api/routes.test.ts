import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as worker } from "@/app/api/cron/worker/route";
import { GET as health } from "@/app/api/health/route";
import { POST as mcp } from "@/app/api/mcp/route";
import { POST as webhook } from "@/app/api/webhooks/sent/[agentId]/route";
import { createMcpToken } from "@/lib/mcp/auth";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

it("the MCP route is closed until the app is configured", async () => {
  const headers = { authorization: `Bearer ${createMcpToken().token}` };
  const response = await mcp(
    new Request("https://app.example/api/mcp", {
      method: "POST",
      headers,
      body: "{}",
    }),
  );
  expect(response.status).toBe(503);
  expect(console.error).toHaveBeenCalledWith(
    "CREDENTIAL_ENCRYPTION_KEY is not set.",
  );
});

it("the webhook route is closed until the app is configured", async () => {
  const agentId = crypto.randomUUID();
  const response = await webhook(
    new Request(`https://app.example/api/webhooks/sent/${agentId}`, {
      method: "POST",
      body: "{}",
    }),
    { params: Promise.resolve({ agentId }) },
  );
  // Not a 2xx, so Sent keeps the event and tries again.
  expect(response.status).toBe(503);
});

it("the worker and health routes fail closed until the app is configured", async () => {
  const workerResponse = await worker(
    new Request("https://app.example/api/cron/worker", { method: "GET" }),
  );
  expect(workerResponse.status).toBe(503);
  const healthResponse = await health(
    new Request("https://app.example/api/health", { method: "GET" }),
  );
  expect(healthResponse.status).toBe(503);
});
