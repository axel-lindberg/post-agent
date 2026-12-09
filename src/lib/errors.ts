export type ErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "PAYLOAD_TOO_LARGE"
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "LLM_OUTPUT_ERROR"
  | "INTERNAL_ERROR";

export type RateLimitScope = "session" | "ip" | "global";

export interface FieldIssue {
  path: string;
  message: string;
}

/**
 * Base class for errors that are expected and safe to describe to the client.
 * `message` is always client-facing: put internal detail in `cause`, which is
 * logged but never serialized into a response.
 */
export abstract class AppError extends Error {
  abstract readonly code: ErrorCode;
  abstract readonly status: number;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ValidationError extends AppError {
  readonly code = "VALIDATION_ERROR";
  readonly status = 400;

  constructor(
    message: string,
    readonly issues: readonly FieldIssue[] = [],
  ) {
    super(message);
  }
}

export class NotFoundError extends AppError {
  readonly code = "NOT_FOUND";
  readonly status = 404;
}

export class PayloadTooLargeError extends AppError {
  readonly code = "PAYLOAD_TOO_LARGE";
  readonly status = 413;
}

export class RateLimitError extends AppError {
  readonly code = "RATE_LIMITED";
  readonly status = 429;

  /** Whole seconds, at least 1: Retry-After only accepts a non-negative integer. */
  readonly retryAfterSeconds: number;

  constructor(
    readonly scope: RateLimitScope,
    retryAfterSeconds: number,
  ) {
    // Token-bucket refill math yields fractions; round up so clients never retry early.
    const wholeSeconds = Number.isFinite(retryAfterSeconds)
      ? Math.max(1, Math.ceil(retryAfterSeconds))
      : 1;
    super(
      `Token budget exhausted. Try again in ${formatDuration(wholeSeconds)}.`,
    );
    this.retryAfterSeconds = wholeSeconds;
  }
}

/** A dependency (LLM provider, fetched site, Redis, DB) failed. Detail goes in `cause`. */
export class UpstreamError extends AppError {
  readonly code = "UPSTREAM_ERROR";
  readonly status = 502;

  constructor(options?: { cause?: unknown }) {
    super("A service we depend on failed. Please try again.", options);
  }
}

/** The model returned output that failed schema validation, even after a retry. */
export class LlmOutputError extends AppError {
  readonly code = "LLM_OUTPUT_ERROR";
  readonly status = 502;

  constructor(options?: { cause?: unknown }) {
    super("The AI returned an unusable response. Please try again.", options);
  }
}

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    requestId: string;
    issues?: readonly FieldIssue[];
    scope?: RateLimitScope;
    retryAfterSeconds?: number;
  };
}

export interface MappedError {
  status: number;
  headers: Record<string, string>;
  body: ErrorBody;
}

const INTERNAL_ERROR_MESSAGE =
  "Something went wrong on our side. Please try again.";

/**
 * Maps any thrown value to the standard error shape. Only `AppError`s keep their
 * message; everything else becomes a generic 500 so stack traces, prompts and
 * provider error bodies can never reach the client.
 */
export function mapError(error: unknown, requestId: string): MappedError {
  const headers: Record<string, string> = { "x-request-id": requestId };

  if (!(error instanceof AppError)) {
    return {
      status: 500,
      headers,
      body: {
        error: {
          code: "INTERNAL_ERROR",
          message: INTERNAL_ERROR_MESSAGE,
          requestId,
        },
      },
    };
  }

  const body: ErrorBody = {
    error: { code: error.code, message: error.message, requestId },
  };

  if (error instanceof ValidationError && error.issues.length > 0) {
    body.error.issues = error.issues;
  }
  if (error instanceof RateLimitError) {
    body.error.scope = error.scope;
    body.error.retryAfterSeconds = error.retryAfterSeconds;
    headers["retry-after"] = String(error.retryAfterSeconds);
  }

  return { status: error.status, headers, body };
}

export function toErrorResponse(error: unknown, requestId: string): Response {
  const { status, headers, body } = mapError(error, requestId);
  return Response.json(body, { status, headers });
}

function formatDuration(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const minutes = Math.ceil(totalSeconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.ceil(minutes / 60)} h`;
}
