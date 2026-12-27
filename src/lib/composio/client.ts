import "server-only";
import { z } from "zod";

const DEFAULT_BASE_URL = "https://backend.composio.dev";
const DEFAULT_TIMEOUT_MS = 10_000;

export type ComposioToolkit = "googlecalendar" | "gmail";

export interface ComposioClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class ComposioApiError extends Error {
  override readonly name = "ComposioApiError";

  constructor(
    readonly status: number,
    readonly outcomeUnknown: boolean,
    message: string,
  ) {
    super(message);
  }
}

const linkResponseSchema = z.looseObject({
  redirect_url: z.string().url(),
  connected_account_id: z.string().min(1),
  expires_at: z.string().nullish(),
});

const connectedAccountSchema = z.looseObject({
  id: z.string().min(1),
  status: z.string().min(1),
  user_id: z.string().nullish(),
  auth_config: z
    .looseObject({
      id: z.string().nullish(),
    })
    .nullish(),
  toolkit: z
    .looseObject({
      slug: z.string().nullish(),
    })
    .nullish(),
});

const executeResponseSchema = z.looseObject({
  successful: z.boolean().optional(),
  successfull: z.boolean().optional(),
  data: z.unknown().optional(),
  error: z.union([z.string(), z.record(z.string(), z.unknown())]).nullish(),
});

export type ComposioLink = z.infer<typeof linkResponseSchema>;
export type ComposioConnectedAccount = z.infer<typeof connectedAccountSchema>;

export interface ComposioExecuteResult {
  successful: boolean;
  data: unknown;
  error: string | null;
}

export interface ComposioClient {
  createLink(input: {
    authConfigId: string;
    userId: string;
    callbackUrl: string;
  }): Promise<ComposioLink>;
  getConnectedAccount(
    connectedAccountId: string,
  ): Promise<ComposioConnectedAccount | undefined>;
  deleteConnectedAccount(connectedAccountId: string): Promise<void>;
  executeTool(input: {
    toolSlug: string;
    connectedAccountId: string;
    userId: string;
    args: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<ComposioExecuteResult>;
}

/**
 * Strictly server-side HTTP client for Composio v3 REST API.
 * Never logs or exposes the API key, and classifies unknown-outcome errors distinctly so
 * callers apply read-before-retry / at-most-once write protection.
 */
export function createComposioClient(
  options: ComposioClientOptions,
): ComposioClient {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const fetcher = options.fetch ?? fetch;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function request(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    timeoutMs = defaultTimeoutMs,
  ): Promise<{ status: number; json: unknown }> {
    let response: Response;
    try {
      response = await fetcher(`${baseUrl}${path}`, {
        method,
        headers: {
          "x-api-key": options.apiKey,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ComposioApiError(
        0,
        true,
        "Composio request failed or timed out.",
      );
    }

    const text = await response.text().catch(() => "");
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: response.status, json };
  }

  return {
    async createLink({ authConfigId, userId, callbackUrl }) {
      const { status, json } = await request(
        "POST",
        "/api/v3/connected_accounts/link",
        {
          auth_config_id: authConfigId,
          user_id: userId,
          callback_url: callbackUrl,
        },
      );
      if (status < 200 || status >= 300) {
        throw new ComposioApiError(
          status,
          status >= 500 || status === 429,
          `Composio link creation failed (${status}).`,
        );
      }
      const parsed = linkResponseSchema.safeParse(json);
      if (!parsed.success) {
        throw new ComposioApiError(
          status,
          false,
          "Composio returned an unexpected link payload.",
        );
      }
      return parsed.data;
    },

    async getConnectedAccount(connectedAccountId) {
      const { status, json } = await request(
        "GET",
        `/api/v3/connected_accounts/${encodeURIComponent(connectedAccountId)}`,
      );
      if (status === 404) return undefined;
      if (status < 200 || status >= 300) {
        throw new ComposioApiError(
          status,
          status >= 500 || status === 429,
          `Composio connected account lookup failed (${status}).`,
        );
      }
      const parsed = connectedAccountSchema.safeParse(json);
      if (!parsed.success) {
        throw new ComposioApiError(
          status,
          false,
          "Composio returned an unexpected connected account payload.",
        );
      }
      return parsed.data;
    },

    async deleteConnectedAccount(connectedAccountId) {
      const { status } = await request(
        "DELETE",
        `/api/v3/connected_accounts/${encodeURIComponent(connectedAccountId)}?revoke_on_delete=true`,
      );
      if (status === 404 || (status >= 200 && status < 300)) return;
      throw new ComposioApiError(
        status,
        status >= 500 || status === 429,
        `Composio connected account deletion failed (${status}).`,
      );
    },

    async executeTool({
      toolSlug,
      connectedAccountId,
      userId,
      args,
      timeoutMs,
    }) {
      const { status, json } = await request(
        "POST",
        `/api/v3/tools/execute/${encodeURIComponent(toolSlug)}`,
        {
          connected_account_id: connectedAccountId,
          user_id: userId,
          arguments: args,
        },
        timeoutMs,
      );
      if (status >= 500 || status === 429) {
        throw new ComposioApiError(
          status,
          true,
          `Composio tool execution error (${status}).`,
        );
      }
      if (status < 200 || status >= 300) {
        throw new ComposioApiError(
          status,
          false,
          `Composio tool execution rejected (${status}).`,
        );
      }
      const parsed = executeResponseSchema.safeParse(json);
      if (!parsed.success) {
        throw new ComposioApiError(
          status,
          true,
          "Composio returned an unreadable tool response.",
        );
      }
      const ok =
        parsed.data.successful ?? parsed.data.successfull ?? !parsed.data.error;
      const err =
        typeof parsed.data.error === "string"
          ? parsed.data.error
          : parsed.data.error
            ? JSON.stringify(parsed.data.error)
            : null;
      return {
        successful: Boolean(ok),
        data: parsed.data.data,
        error: err,
      };
    },
  };
}
