import "server-only";

interface Operation {
  method: string;
  path: string;
}

/**
 * Base class for every failure of a Sent request.
 *
 * `outcomeUnknown` is true when a write may have happened anyway. Read the resource before
 * trying again with a new idempotency key.
 */
export abstract class SentError extends Error {
  readonly method: string;
  readonly path: string;
  readonly outcomeUnknown: boolean;

  constructor(
    message: string,
    operation: Operation,
    outcomeUnknown: boolean,
    options?: ErrorOptions,
  ) {
    super(`${operation.method} ${operation.path}: ${message}`, options);
    this.method = operation.method;
    this.path = operation.path;
    this.outcomeUnknown = outcomeUnknown;
  }
}

/** Sent answered with an error. */
export class SentApiError extends SentError {
  override readonly name = "SentApiError";
  readonly status: number;
  /** Stable code such as `BUSINESS_034`. Branch on this, not on the message. */
  readonly code: string | undefined;
  readonly fieldErrors: Readonly<Record<string, string[]>> | undefined;
  readonly docUrl: string | undefined;
  readonly requestId: string | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    operation: Operation,
    details: {
      status: number;
      message?: string;
      code?: string;
      fieldErrors?: Record<string, string[]>;
      docUrl?: string;
      requestId?: string;
      retryAfterSeconds?: number;
      outcomeUnknown: boolean;
    },
  ) {
    const code = details.code ? ` ${details.code}` : "";
    super(
      `HTTP ${details.status}${code} ${details.message ?? ""}`.trim(),
      operation,
      details.outcomeUnknown,
    );
    this.status = details.status;
    this.code = details.code;
    this.fieldErrors = details.fieldErrors;
    this.docUrl = details.docUrl;
    this.requestId = details.requestId;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

/** No answer arrived before the deadline. */
export class SentTimeoutError extends SentError {
  override readonly name = "SentTimeoutError";
}

/** The connection failed, or the caller aborted. */
export class SentNetworkError extends SentError {
  override readonly name = "SentNetworkError";
}

/**
 * Sent reported success, but the body isn't what the contract or our assumption says.
 *
 * `getBody()` returns what arrived. It can hold a secret shown only once, such as a new
 * profile's `api_key`, so save it to the vault and never log it. It is a method rather than
 * a property so that loggers don't serialize it.
 */
export class SentResponseError extends SentError {
  override readonly name = "SentResponseError";
  readonly #body: unknown;

  constructor(
    message: string,
    operation: Operation,
    outcomeUnknown: boolean,
    body?: unknown,
  ) {
    super(message, operation, outcomeUnknown);
    this.#body = body;
  }

  getBody(): unknown {
    return this.#body;
  }
}

/** Sent understood the request and said no, so the same request won't work later either. */
export function isRefusal(error: unknown): error is SentApiError {
  return (
    error instanceof SentApiError &&
    error.status < 500 &&
    error.status !== 429 &&
    !error.outcomeUnknown
  );
}

/** Safe to log or store. It leaves out the message, which can quote what was sent. */
export function shortReason(error: unknown): string {
  if (error instanceof SentApiError)
    return `Sent refused: ${error.status} ${error.code ?? ""}`.trim();
  return `It failed: ${error instanceof Error ? error.name : "error"}.`;
}
