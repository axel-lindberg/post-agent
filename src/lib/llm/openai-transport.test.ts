import OpenAI from "openai";
import type { Response as OpenAiResponse } from "openai/resources/responses/responses";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createOpenAiTransport,
  parseRetryAfter,
  toModelResponse,
  toTextFormat,
  toTransportError,
} from "./openai-transport";
import { TransportError } from "./transport";

/** Minimal Responses API object; only the fields the adapter reads. */
function response(overrides: Partial<OpenAiResponse>): OpenAiResponse {
  return {
    status: "completed",
    output: [],
    output_text: "",
    usage: {
      input_tokens: 120,
      output_tokens: 40,
      total_tokens: 160,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
    incomplete_details: null,
    error: null,
    ...overrides,
  } as OpenAiResponse;
}

describe("toModelResponse", () => {
  it("returns the output text and usage for a completed response", () => {
    expect(toModelResponse(response({ output_text: '{"a":1}' }))).toEqual({
      kind: "completed",
      text: '{"a":1}',
      usage: { inputTokens: 120, outputTokens: 40 },
    });
  });

  it("reports truncation with its reason", () => {
    const result = toModelResponse(
      response({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }),
    );
    expect(result).toMatchObject({
      kind: "incomplete",
      reason: "max_output_tokens",
    });
  });

  it("detects a refusal in the output", () => {
    const result = toModelResponse(
      response({
        output: [
          {
            type: "message",
            id: "msg_1",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: "I can't help with that." }],
          },
        ] as OpenAiResponse["output"],
      }),
    );
    expect(result).toEqual({
      kind: "refusal",
      usage: { inputTokens: 120, outputTokens: 40 },
    });
  });

  it.each(["failed", "cancelled", "queued", "in_progress"] as const)(
    "throws a non-retryable error carrying usage for status %s",
    (status) => {
      expect(() =>
        toModelResponse(
          response({
            status,
            output_text: "",
            error:
              status === "failed"
                ? { code: "server_error", message: "x" }
                : null,
          } as Partial<OpenAiResponse>),
        ),
      ).toThrow(
        expect.objectContaining({
          name: "TransportError",
          retryable: false,
          usage: { inputTokens: 120, outputTokens: 40 },
        }),
      );
    },
  );

  it("treats a response without a status as completed", () => {
    expect(
      toModelResponse(response({ status: undefined, output_text: "{}" })),
    ).toMatchObject({ kind: "completed", text: "{}" });
  });

  it("treats missing usage as zero rather than crashing", () => {
    const result = toModelResponse(
      response({ usage: undefined, output_text: "{}" }),
    );
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});

describe("toTransportError", () => {
  const apiError = (status: number, headers: Record<string, string> = {}) =>
    OpenAI.APIError.generate(
      status,
      { error: { message: "x" } },
      "x",
      new Headers(headers),
    );

  it.each([408, 409, 429, 500, 503])("marks %i as retryable", (status) => {
    const error = toTransportError(apiError(status));
    expect(error).toBeInstanceOf(TransportError);
    expect(error).toMatchObject({ retryable: true, status });
  });

  it.each([400, 401, 403, 404, 422])("marks %i as not retryable", (status) => {
    expect(toTransportError(apiError(status))).toMatchObject({
      retryable: false,
      status,
    });
  });

  it("carries retry-after from the response headers", () => {
    expect(
      toTransportError(apiError(429, { "retry-after": "2" })),
    ).toMatchObject({ retryAfterMs: 2_000 });
  });

  it("marks connection errors and timeouts as retryable", () => {
    expect(
      toTransportError(new OpenAI.APIConnectionTimeoutError()),
    ).toMatchObject({ retryable: true });
    expect(
      toTransportError(new OpenAI.APIConnectionError({ message: "reset" })),
    ).toMatchObject({ retryable: true });
  });

  it("lets user aborts through untouched", () => {
    const abort = new OpenAI.APIUserAbortError();
    expect(toTransportError(abort)).toBe(abort);
  });

  it("wraps unknown errors as not retryable, keeping the cause", () => {
    const cause = new Error("weird");
    expect(toTransportError(cause)).toMatchObject({ retryable: false, cause });
  });
});

describe("parseRetryAfter", () => {
  const now = () => Date.parse("2026-01-01T00:00:00Z");

  it.each([
    [{}, undefined],
    [{ "retry-after": "3" }, 3_000],
    [{ "retry-after": "0.5" }, 500],
    [{ "retry-after-ms": "1500" }, 1_500],
    [{ "retry-after-ms": "1500", "retry-after": "9" }, 1_500],
    [{ "retry-after": "Thu, 01 Jan 2026 00:00:05 GMT" }, 5_000],
    [{ "retry-after": "Wed, 31 Dec 2025 23:59:00 GMT" }, 0],
    [{ "retry-after": "soon" }, undefined],
  ])("parses %j as %s ms", (headers, expected) => {
    expect(parseRetryAfter(new Headers(headers), now)).toBe(expected);
  });
});

describe("toTextFormat", () => {
  it("builds a strict JSON schema format", () => {
    const format = toTextFormat(
      z.object({ headline: z.string(), cta: z.string().nullable() }),
      "post",
    );
    expect(format).toMatchObject({
      type: "json_schema",
      name: "post",
      strict: true,
    });
  });
});

describe("createOpenAiTransport", () => {
  it("rejects a schema strict mode can't express before any request, unwrapped", async () => {
    const transport = createOpenAiTransport({ apiKey: "sk-test-not-used" });
    const send = transport.send(
      {
        model: "m",
        instructions: "i",
        input: [],
        maxOutputTokens: 10,
        schema: z.object({ a: z.string().optional() }),
        schemaName: "bad",
      },
      { timeoutMs: 1_000 },
    );
    await expect(send).rejects.toThrow(/optional/);
    await expect(send).rejects.not.toBeInstanceOf(TransportError);
  });
});
