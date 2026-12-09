import "server-only";
import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { Response as OpenAiResponse } from "openai/resources/responses/responses";
import type { z } from "zod";
import {
  TransportError,
  type ModelResponse,
  type ModelTransport,
  type TokenUsage,
} from "./transport";

/** The only module that talks to the OpenAI SDK. */
export function createOpenAiTransport(options: {
  apiKey: string;
}): ModelTransport {
  // Retries are handled (and logged) by our client, so the SDK must not retry too.
  const client = new OpenAI({ apiKey: options.apiKey, maxRetries: 0 });

  return {
    async send(request, { signal, timeoutMs }) {
      // Outside the try: a schema strict mode can't express is our bug, not a
      // provider failure, and must not be reported as one.
      const format = toTextFormat(request.schema, request.schemaName);
      try {
        const response = await client.responses.create(
          {
            model: request.model,
            instructions: request.instructions,
            input: request.input.map((message) => ({ ...message })),
            max_output_tokens: request.maxOutputTokens,
            text: { format },
            // Don't keep user content on OpenAI's side; we never reuse responses.
            store: false,
          },
          { signal, timeout: timeoutMs, maxRetries: 0 },
        );
        return toModelResponse(response);
      } catch (error) {
        throw toTransportError(error);
      }
    },
  };
}

/**
 * Strict JSON-schema format for a Zod schema. Throws for schemas strict mode
 * can't express (e.g. `.optional()` fields: use `.nullable()` instead).
 */
export function toTextFormat(schema: z.ZodType, name: string) {
  return zodTextFormat(schema, name);
}

export function toModelResponse(response: OpenAiResponse): ModelResponse {
  const usage: TokenUsage = {
    inputTokens: response.usage?.input_tokens ?? 0,
    outputTokens: response.usage?.output_tokens ?? 0,
  };

  if (response.status === "incomplete") {
    return {
      kind: "incomplete",
      reason: response.incomplete_details?.reason ?? "unknown",
      usage,
    };
  }
  // Anything but a finished response (failed, cancelled, queued, in_progress)
  // has no usable output; don't let it reach validation and a paid repair.
  if (response.status !== undefined && response.status !== "completed") {
    const detail =
      response.status === "failed"
        ? `: ${response.error?.code ?? "unknown"}`
        : "";
    throw new TransportError(`Model response ${response.status}${detail}`, {
      retryable: false,
      usage,
    });
  }

  const refused = response.output.some(
    (item) =>
      item.type === "message" &&
      item.content.some((part) => part.type === "refusal"),
  );
  if (refused) return { kind: "refusal", usage };

  return { kind: "completed", text: response.output_text, usage };
}

const RETRYABLE_STATUSES = new Set([408, 409, 429]);

export function toTransportError(error: unknown): unknown {
  // Cancellation is not a provider failure; let it through untouched.
  if (error instanceof OpenAI.APIUserAbortError) return error;
  if (error instanceof TransportError) return error;

  if (error instanceof OpenAI.APIConnectionError) {
    return new TransportError("Could not reach the model provider", {
      retryable: true,
      cause: error,
    });
  }
  if (error instanceof OpenAI.APIError) {
    const status = error.status;
    const retryable =
      status !== undefined && (RETRYABLE_STATUSES.has(status) || status >= 500);
    return new TransportError(
      `Model provider returned ${status ?? "an error"}`,
      {
        retryable,
        status,
        retryAfterMs: parseRetryAfter(error.headers),
        cause: error,
      },
    );
  }
  return new TransportError("Unexpected model provider error", {
    retryable: false,
    cause: error,
  });
}

/** Reads `retry-after-ms` or `retry-after` (seconds or an HTTP date). */
export function parseRetryAfter(
  headers: Headers | undefined,
  now: () => number = Date.now,
): number | undefined {
  const ms = Number(headers?.get("retry-after-ms"));
  if (Number.isFinite(ms) && ms >= 0 && headers?.has("retry-after-ms")) {
    return ms;
  }

  const value = headers?.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now());
}
