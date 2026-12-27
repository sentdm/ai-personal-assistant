import "server-only";
import { createHash, randomBytes } from "node:crypto";

const TOKEN = /^mcp_[A-Za-z0-9_-]{43}$/;

/** Who a tool call acts for. It comes from the stored token, never from tool arguments. */
export interface McpConnection {
  /** Our row for the agent. */
  connectionId: string;
  /** One user in one workspace. Every private row belongs to one. */
  tenantId: string;
  userId: string;
  workspaceId: string;
  /** The shared Sender Profile. It never identifies a user without agentId. */
  accountId: string;
  /** Sent's ID for the agent. */
  agentId: string;
  /** The owner as Sent knows them. Null until their conversation is set up. */
  ownerContactId: string | null;
  ownerInstanceId: string | null;
  owner: { name: string; timeZone: string };
}

/**
 * Look up an active connection by token hash. Implementations must also check that the user's
 * membership is still active, on every call.
 */
export type ResolveMcpConnection = (
  tokenHash: string,
) => Promise<McpConnection | undefined>;

/** One random token per agent. Store the hash and give the token to Sent once. */
export function createMcpToken(): { token: string; tokenHash: string } {
  const token = `mcp_${randomBytes(32).toString("base64url")}`;
  return { token, tokenHash: hashMcpToken(token) };
}

/** The token holds 256 random bits, so a plain fast hash is enough. */
export function hashMcpToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Identify the caller from its bearer token.
 *
 * This proves which agent is calling, not which person is texting it. The broker also runs
 * the owner check (owner-check.ts) before any tool.
 */
export async function authenticateMcpRequest(
  request: Request,
  resolve: ResolveMcpConnection,
): Promise<McpConnection | undefined> {
  const token = /^Bearer (\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token || !TOKEN.test(token)) return undefined;
  return resolve(hashMcpToken(token));
}
