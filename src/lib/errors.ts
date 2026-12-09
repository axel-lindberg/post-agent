export type ErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "SOURCE_UNREADABLE"
  | "UPSTREAM_ERROR"
  | "LLM_OUTPUT_ERROR"
  | "INTERNAL_ERROR";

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

export class UnsupportedMediaTypeError extends AppError {
  readonly code = "UNSUPPORTED_MEDIA_TYPE";
  readonly status = 415;
}

/**
 * A user-supplied website couldn't be read or had no usable text. The message
 * is the same whatever the cause, so the endpoint can't be used to probe which
 * hosts or ports exist; the real reason goes in `cause` and the logs.
 */
export class SourceUnreadableError extends AppError {
  readonly code = "SOURCE_UNREADABLE";
  readonly status = 422;

  constructor(options?: { cause?: unknown }) {
    super(
      "We couldn't read that website. Paste a description instead.",
      options,
    );
  }
}

/** A dependency (LLM provider, fetched site, DB) failed. Detail goes in `cause`. */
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
  return { status: error.status, headers, body };
}

export function toErrorResponse(error: unknown, requestId: string): Response {
  const { status, headers, body } = mapError(error, requestId);
  return Response.json(body, { status, headers });
}
