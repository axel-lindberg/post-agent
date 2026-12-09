import "server-only";
import type { z } from "zod";
import {
  AppError,
  NotFoundError,
  toErrorResponse,
  ValidationError,
  type FieldIssue,
} from "@/lib/errors";
import {
  DEFAULT_MAX_BODY_BYTES,
  parseJsonBytes,
  readJsonBodyBytes,
} from "@/lib/http/read-json-body";
import { logger as rootLogger, type Logger } from "@/lib/logger";
import { getRequestId, REQUEST_ID_HEADER } from "@/lib/request-id";

/** Per-request values every handler gets. */
export interface RequestContext {
  requestId: string;
  /** Logger bound to `requestId` and `feature`. */
  logger: Logger;
  /** Aborts when the client disconnects; pass it to LLM calls so we stop paying for unread output. */
  signal: AbortSignal;
}

type Schema = z.ZodType;
type Parsed<S> = S extends Schema ? z.output<S> : undefined;

export interface RouteOptions<
  TBody extends Schema | undefined,
  TParams extends Schema | undefined,
> {
  /** Feature name used in logs, e.g. "brand" or "calendar". */
  feature: string;
  /** Zod schema for the JSON body. Omit for routes without a body. */
  body?: TBody;
  /** Zod schema for dynamic route segments such as `[id]`. */
  params?: TParams;
  /** Body size limit in bytes (default 64 KiB). */
  maxBodyBytes?: number;
}

export interface HandlerInput<TBody, TParams> {
  body: TBody;
  params: TParams;
  ctx: RequestContext;
  request: Request;
}

/** Plain data is sent as JSON with status 200; return a Response for anything else. */
export type HandlerResult = Response | object;

/** Shape Next.js passes as the second argument to route handlers. */
interface NextRouteContext {
  params?: Promise<unknown>;
}

export type RouteHandler = (
  request: Request,
  context?: NextRouteContext,
) => Promise<Response>;

export interface RouteDeps {
  logger: Logger;
  /** Monotonic clock in milliseconds; injectable for deterministic tests. */
  now: () => number;
}

export function createRoute(deps: RouteDeps) {
  return function route<
    TBody extends Schema | undefined = undefined,
    TParams extends Schema | undefined = undefined,
  >(
    options: RouteOptions<TBody, TParams>,
    handler: (
      input: HandlerInput<Parsed<TBody>, Parsed<TParams>>,
    ) => Promise<HandlerResult>,
  ): RouteHandler {
    return async (request, context) => {
      const startedAt = deps.now();
      const requestId = getRequestId(request.headers);
      const log = deps.logger.child({ requestId, feature: options.feature });
      let bodyBytes: number | undefined;
      let response: Response;

      try {
        const params = await parseParams(options.params, context);

        let body: unknown;
        if (options.body) {
          const bytes = await readJsonBodyBytes(
            request,
            options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
          );
          // Recorded before parsing so rejected bodies are still logged with their size.
          bodyBytes = bytes.byteLength;
          body = parseOrThrow(options.body, parseJsonBytes(bytes));
        }

        const result = await handler({
          body: body as Parsed<TBody>,
          params: params as Parsed<TParams>,
          ctx: { requestId, logger: log, signal: request.signal },
          request,
        });
        // Inside the try: rebuilding an unusual Response (e.g. Response.error(),
        // or one whose body was already read) throws, and that must still end
        // in the standard error shape and a completion log.
        response = withStandardHeaders(
          result instanceof Response ? result : Response.json(result),
          requestId,
        );
      } catch (error) {
        if (request.signal.aborted) {
          // The client left; not a server failure. Only the request's own signal
          // counts: an AbortError from our own timeout is a real failure.
          log.warn("request.aborted");
          response = withStandardHeaders(
            new Response(null, { status: CLIENT_CLOSED_REQUEST }),
            requestId,
          );
        } else {
          logFailure(log, error);
          response = withStandardHeaders(
            toErrorResponse(error, requestId),
            requestId,
          );
        }
      }

      log.info("request.completed", {
        method: request.method,
        path: new URL(request.url).pathname,
        status: response.status,
        durationMs: Math.round(deps.now() - startedAt),
        ...(bodyBytes !== undefined && { bodyBytes }),
      });
      return response;
    };
  };
}

/** Non-standard but widely used (nginx) status for "client closed the request". */
const CLIENT_CLOSED_REQUEST = 499;

/** Default instance used by the app's route handlers. */
export const route = createRoute({
  logger: rootLogger,
  now: () => performance.now(),
});

async function parseParams(
  schema: Schema | undefined,
  context: NextRouteContext | undefined,
): Promise<unknown> {
  if (!schema) return undefined;
  const result = schema.safeParse(await context?.params);
  // A malformed id can't match any resource, so it is a 404, not a 400.
  if (!result.success) throw new NotFoundError("Not found.");
  return result.data;
}

function parseOrThrow(schema: Schema, value: unknown): unknown {
  const result = schema.safeParse(value);
  if (result.success) return result.data;

  const issues: FieldIssue[] = result.error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
  throw new ValidationError("Request body is invalid.", issues);
}

function logFailure(log: Logger, error: unknown): void {
  if (error instanceof AppError && error.status < 500) {
    // Expected client errors: the code is enough, no stack needed.
    log.warn("request.rejected", { code: error.code, status: error.status });
    return;
  }
  log.error("request.failed", { err: error });
}

/** Rebuilt rather than mutated: handler-returned Responses can have immutable headers. */
function withStandardHeaders(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set(REQUEST_ID_HEADER, requestId);
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
