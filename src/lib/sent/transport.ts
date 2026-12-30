import "server-only";
import { z } from "zod";
import {
  SentApiError,
  SentNetworkError,
  SentResponseError,
  SentTimeoutError,
} from "./errors";
import {
  ProtectedResourceError,
  protectedRefusal,
  type ProtectedResources,
} from "./guard";

const DEFAULT_TIMEOUT_MS = 30_000;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,255}$/;
/** Rejects "." and ".." too, which URL parsing would otherwise resolve to another endpoint. */
const PATH_ID = /^\+?[A-Za-z0-9_-]{1,128}$/;

const errorSchema = z.looseObject({
  error: z
    .looseObject({
      code: z.string().nullish(),
      message: z.string().nullish(),
      details: z
        .record(z.string(), z.array(z.string()))
        .nullish()
        .catch(undefined),
      doc_url: z.string().nullish(),
    })
    .nullish()
    .catch(undefined),
  meta: z
    .looseObject({ request_id: z.string().nullish() })
    .nullish()
    .catch(undefined),
});

export interface SentTransportOptions {
  apiKey: string;
  baseUrl: string;
  profileId?: string;
  /** The one Sender Profile this may delete. See guard.ts. */
  deletableProfileId?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  protectedResources?: ProtectedResources;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface WriteOptions extends RequestOptions {
  /**
   * One key per intended change. Reuse it only to retry the same bytes. Sent replays stored
   * successes for 24 hours.
   */
  idempotencyKey: string;
}

interface SentRequest extends RequestOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  idempotencyKey?: string;
}

/** Encode one path segment, such as an ID or an E.164 number. */
export function pathId(value: string): string {
  if (!PATH_ID.test(value))
    throw new TypeError("Invalid ID for a Sent API path.");
  return encodeURIComponent(value);
}

/**
 * Sends one request and never retries. Whether a retry is safe depends on the operation, so
 * the caller decides using the error's `outcomeUnknown` and `retryAfterSeconds`.
 */
export class SentTransport {
  readonly #apiKey: string;
  readonly #options: Omit<SentTransportOptions, "apiKey">;

  constructor({ apiKey, ...options }: SentTransportOptions) {
    if (!apiKey.trim()) throw new TypeError("A Sent API key is required.");
    this.#apiKey = apiKey;
    this.#options = options;
  }

  get profileId(): string | undefined {
    return this.#options.profileId;
  }

  withProfile(profileId: string): SentTransport {
    return new SentTransport({
      ...this.#options,
      apiKey: this.#apiKey,
      profileId,
    });
  }

  withDeletable(profileId: string): SentTransport {
    return new SentTransport({
      ...this.#options,
      apiKey: this.#apiKey,
      deletableProfileId: profileId,
    });
  }

  /** Send a request and check `data` against a schema. */
  async request<T>(schema: z.ZodType<T>, request: SentRequest): Promise<T> {
    const body = await this.#send(request);
    const write = request.method !== "GET";
    if (typeof body !== "object" || body === null || !("data" in body)) {
      throw new SentResponseError(
        "The response has no data field.",
        request,
        write,
        body,
      );
    }
    const parsed = schema.safeParse(body.data);
    if (parsed.success) return parsed.data;
    const fields = parsed.error.issues
      .map((i) => i.path.join(".") || "data")
      .join(", ");
    throw new SentResponseError(
      `Unexpected response shape at: ${fields}.`,
      request,
      write,
      body,
    );
  }

  /** Send a request whose success carries no body. */
  async requestNoContent(request: SentRequest): Promise<void> {
    await this.#send(request);
  }

  async #send(request: SentRequest): Promise<unknown> {
    const { method, path, idempotencyKey } = request;
    // Sent ignores a malformed key without an error, which would silently drop the protection.
    if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new TypeError(
        "Idempotency keys are 1 to 255 letters, digits, hyphens or underscores.",
      );
    }

    const url = new URL(path, this.#options.baseUrl);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const reason = protectedRefusal(
      { method, path: url.pathname + url.search, body: request.body },
      {
        deletableProfileId: this.#options.deletableProfileId,
        resources: this.#options.protectedResources,
      },
    );
    if (reason)
      throw new ProtectedResourceError(`Refused ${method}. ${reason}`);

    const headers = new Headers({
      accept: "application/json",
      "x-api-key": this.#apiKey,
    });
    if (this.profileId) headers.set("x-profile-id", this.profileId);
    if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
    if (request.body !== undefined)
      headers.set("content-type", "application/json");

    const timeout = AbortSignal.timeout(
      request.timeoutMs ?? this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    if (request.signal?.aborted) {
      throw new SentNetworkError("Aborted before sending.", request, false);
    }

    const write = method !== "GET";
    let response: Response;
    let text: string;
    try {
      response = await (this.#options.fetch ?? fetch)(url, {
        method,
        headers,
        body:
          request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: request.signal
          ? AbortSignal.any([request.signal, timeout])
          : timeout,
        // A redirect could forward the API key to another host.
        redirect: "error",
        cache: "no-store",
      });
      text = await response.text();
    } catch (cause) {
      if (timeout.aborted && !request.signal?.aborted) {
        throw new SentTimeoutError(
          "No response before the deadline.",
          request,
          write,
          { cause },
        );
      }
      throw new SentNetworkError(
        "The request did not complete.",
        request,
        write,
        { cause },
      );
    }

    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      if (response.ok) {
        throw new SentResponseError(
          "The response is not JSON.",
          request,
          write,
        );
      }
    }
    const refused =
      typeof body === "object" &&
      body !== null &&
      "success" in body &&
      body.success === false;
    if (!response.ok || refused)
      throw toApiError(request, response, body, write);
    return body;
  }
}

function toApiError(
  request: SentRequest,
  response: Response,
  body: unknown,
  write: boolean,
) {
  const parsed = errorSchema.safeParse(body);
  const { error, meta } = parsed.success ? parsed.data : {};
  const retryAfter = response.headers.get("retry-after");
  return new SentApiError(request, {
    status: response.status,
    code: error?.code ?? undefined,
    message: error?.message ?? undefined,
    fieldErrors: error?.details ?? undefined,
    docUrl: error?.doc_url ?? undefined,
    requestId: meta?.request_id ?? undefined,
    retryAfterSeconds:
      retryAfter && /^\d{1,6}$/.test(retryAfter)
        ? Number(retryAfter)
        : undefined,
    // CONFLICT_001 means an earlier request with this key hasn't produced a result to replay.
    outcomeUnknown:
      write && (response.status >= 500 || error?.code === "CONFLICT_001"),
  });
}
