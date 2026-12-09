import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  LlmOutputError,
  PayloadTooLargeError,
  UpstreamError,
} from "@/lib/errors";
import { createLogger, type LogLevel } from "@/lib/logger";
import type { RequestContext } from "@/lib/http/route";
import {
  createLlmClient,
  repairReserveTokens,
  type LlmCallContext,
  type LlmClientDeps,
} from "./client";
import { estimatePromptTokens } from "./estimate-tokens";
import {
  completed,
  createMockTransport,
  type MockStep,
} from "./mock-transport";
import type { Prompt } from "./prompts/prompt";
import { TransportError } from "./transport";

const schema = z.object({
  headline: z.string().min(1),
  hashtags: z.array(z.string()).max(3),
});

const prompt: Prompt = {
  version: "test@1",
  instructions: "Write a post. Return JSON.",
  input: [{ role: "user", content: "Bakery in Uppsala, sourdough." }],
};

const validOutput = { headline: "Fresh sourdough", hashtags: ["#bread"] };

function setup(steps: MockStep[], overrides: Partial<LlmClientDeps> = {}) {
  const lines: { level: LogLevel; entry: Record<string, unknown> }[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line, level) => lines.push({ level, entry: JSON.parse(line) }),
  });
  const transport = createMockTransport(steps);
  const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
  let clock = 0;
  const client = createLlmClient({
    transport,
    model: "test-model",
    timeoutMs: 30_000,
    maxInputTokens: 8_000,
    now: () => (clock += 100) - 100,
    sleep,
    random: () => 0.5,
    ...overrides,
  });
  const call = (signal?: AbortSignal) =>
    client.generateStructured({
      feature: "calendar",
      prompt,
      schema,
      schemaName: "post",
      maxOutputTokens: 500,
      ctx: { requestId: "req-test-1", logger, signal },
    });
  const entries = (msg: string) =>
    lines.filter((line) => line.entry.msg === msg);
  return { call, transport, sleep, lines, entries };
}

const transient = (status = 503, retryAfterMs?: number) => ({
  throw: new TransportError(`Model provider returned ${status}`, {
    retryable: true,
    status,
    retryAfterMs,
  }),
});

// Compile-time check: a route handler's ctx can be passed to the client as is.
const routeCtxFitsLlmCtx = (ctx: RequestContext): LlmCallContext => ctx;
void routeCtxFitsLlmCtx;

describe("generateStructured", () => {
  it("returns validated data, usage and metadata on the first try", async () => {
    const { call, transport, entries } = setup([
      completed(validOutput, { inputTokens: 120, outputTokens: 40 }),
    ]);

    const result = await call();

    expect(result).toEqual({
      data: validOutput,
      usage: { inputTokens: 120, outputTokens: 40 },
      model: "test-model",
      promptVersion: "test@1",
      attempts: 1,
      validation: "ok",
    });
    expect(transport.requests[0]).toMatchObject({
      model: "test-model",
      instructions: prompt.instructions,
      input: prompt.input,
      maxOutputTokens: 500,
      schemaName: "post",
    });
    const [log] = entries("llm.call");
    expect(log?.level).toBe("info");
    expect(log?.entry).toMatchObject({
      requestId: "req-test-1",
      feature: "calendar",
      promptVersion: "test@1",
      model: "test-model",
      outcome: "ok",
      attempts: 1,
      retries: 0,
      inputTokens: 120,
      outputTokens: 40,
      maxOutputTokens: 500,
      latencyMs: 100,
    });
  });

  it("includes the output schema in the input estimate", async () => {
    const { call, entries } = setup([completed(validOutput)]);

    await call();

    const estimate = entries("llm.call")[0]?.entry.estimatedInputTokens;
    const withoutSchema =
      Math.ceil(prompt.instructions.length / 3) +
      Math.ceil((prompt.input[0]?.content.length ?? 0) / 3) +
      4;
    expect(estimate).toBeGreaterThan(withoutSchema);
  });

  it("rejects oversized input with 413 before calling the model", async () => {
    const { call, transport, entries } = setup([], { maxInputTokens: 10 });

    await expect(call()).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(transport.requests).toHaveLength(0);
    expect(entries("llm.call")[0]?.entry).toMatchObject({
      outcome: "input_too_large",
      maxInputTokens: 10,
    });
  });

  describe("transient errors", () => {
    it("retries with jittered backoff, then succeeds", async () => {
      const { call, sleep, entries } = setup([
        transient(429),
        transient(503),
        completed(validOutput),
      ]);

      const result = await call();

      expect(result.attempts).toBe(3);
      // Full jitter with random() = 0.5: half of 500 ms, then half of 1000 ms.
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500]);
      expect(entries("llm.retry").map((l) => l.entry.status)).toEqual([
        429, 503,
      ]);
      expect(entries("llm.call")[0]?.entry).toMatchObject({
        outcome: "ok",
        retries: 2,
      });
    });

    it("waits at least as long as the provider's retry-after", async () => {
      const { call, sleep } = setup([
        transient(429, 3_000),
        completed(validOutput),
      ]);

      await call();

      expect(sleep.mock.calls[0]?.[0]).toBe(3_000);
    });

    it("fails fast when retry-after is longer than the backoff cap", async () => {
      const { call, transport, sleep } = setup([transient(429, 60_000)]);

      await expect(call()).rejects.toBeInstanceOf(UpstreamError);
      expect(transport.requests).toHaveLength(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it("gives up after 2 retries with an UpstreamError", async () => {
      const { call, transport, entries } = setup([
        transient(),
        transient(),
        transient(),
      ]);

      await expect(call()).rejects.toBeInstanceOf(UpstreamError);
      expect(transport.requests).toHaveLength(3);
      expect(entries("llm.call")[0]?.entry).toMatchObject({
        outcome: "upstream_error",
        attempts: 3,
        retries: 2,
        status: 503,
      });
    });

    it("does not retry a 400", async () => {
      const { call, transport } = setup([
        {
          throw: new TransportError("bad request", {
            retryable: false,
            status: 400,
          }),
        },
      ]);

      await expect(call()).rejects.toBeInstanceOf(UpstreamError);
      expect(transport.requests).toHaveLength(1);
    });

    it("counts tokens billed by a failed provider response", async () => {
      const { call, entries } = setup([
        {
          throw: new TransportError("Model response failed: server_error", {
            retryable: false,
            usage: { inputTokens: 3_000, outputTokens: 12 },
          }),
        },
      ]);

      await expect(call()).rejects.toBeInstanceOf(UpstreamError);
      expect(entries("llm.call")[0]?.entry).toMatchObject({
        outcome: "upstream_error",
        inputTokens: 3_000,
        outputTokens: 12,
      });
    });

    it("does not blame the provider for our own bugs", async () => {
      // e.g. a schema strict mode rejects, thrown before any request is sent
      const bug = new Error("uses .optional() without .nullable()");
      const { call, transport, entries } = setup([{ throw: bug }]);

      await expect(call()).rejects.toBe(bug);
      expect(transport.requests).toHaveLength(1);
      expect(entries("llm.call")[0]?.entry.outcome).toBe("internal_error");
    });
  });

  describe("output validation", () => {
    it("repairs once by showing the model its output and the issues", async () => {
      const invalid = { headline: "", hashtags: ["a", "b", "c", "d"] };
      const { call, transport, entries } = setup([
        completed(invalid, { inputTokens: 100, outputTokens: 30 }),
        completed(validOutput, { inputTokens: 160, outputTokens: 35 }),
      ]);

      const result = await call();

      expect(result.validation).toBe("repaired");
      expect(result.attempts).toBe(2);
      expect(result.usage).toEqual({ inputTokens: 260, outputTokens: 65 });

      const repairInput = transport.requests[1]?.input ?? [];
      expect(repairInput.slice(0, 1)).toEqual(prompt.input);
      expect(repairInput[1]).toEqual({
        role: "assistant",
        content: JSON.stringify(invalid),
      });
      expect(repairInput[2]?.role).toBe("user");
      expect(repairInput[2]?.content).toContain("headline:");
      expect(repairInput[2]?.content).toContain("hashtags:");
      expect(entries("llm.repair")).toHaveLength(1);
      expect(entries("llm.call")[0]?.entry.outcome).toBe("repaired");
    });

    it("repairs output that is not valid JSON", async () => {
      const { call, transport } = setup([
        {
          kind: "completed",
          text: '{"headline": "Fresh',
          usage: { inputTokens: 1, outputTokens: 1 },
        },
        completed(validOutput),
      ]);

      await expect(call()).resolves.toMatchObject({ validation: "repaired" });
      expect(transport.requests[1]?.input[2]?.content).toContain(
        "not valid JSON",
      );
    });

    it("skips the repair when resending the output would exceed the input cap", async () => {
      const longInvalid = { headline: "", hashtags: ["x".repeat(3_000)] };
      const { call, transport, entries } = setup([completed(longInvalid)], {
        maxInputTokens: 600,
      });

      await expect(call()).rejects.toBeInstanceOf(LlmOutputError);
      expect(transport.requests).toHaveLength(1);
      expect(entries("llm.repair")).toHaveLength(0);
      expect(entries("llm.call")[0]?.entry).toMatchObject({
        outcome: "failed",
        repairSkipped: "input_too_large",
      });
    });

    it("throws LlmOutputError when the repair also fails, without a third call", async () => {
      const { call, transport, entries } = setup([
        completed({ headline: "" }),
        completed({ headline: "" }),
      ]);

      await expect(call()).rejects.toBeInstanceOf(LlmOutputError);
      expect(transport.requests).toHaveLength(2);
      expect(entries("llm.call")[0]?.entry).toMatchObject({
        outcome: "failed",
        attempts: 2,
      });
    });

    it.each([
      [
        "truncated output",
        {
          kind: "incomplete",
          reason: "max_output_tokens",
          usage: { inputTokens: 100, outputTokens: 500 },
        } as const,
        "incomplete",
      ],
      [
        "a refusal",
        {
          kind: "refusal",
          usage: { inputTokens: 100, outputTokens: 5 },
        } as const,
        "refused",
      ],
    ])("does not retry %s", async (_label, response, outcome) => {
      const { call, transport, entries } = setup([response]);

      await expect(call()).rejects.toBeInstanceOf(LlmOutputError);
      expect(transport.requests).toHaveLength(1);
      expect(entries("llm.call")[0]?.entry).toMatchObject({
        outcome,
        outputTokens: response.usage.outputTokens,
      });
    });
  });

  describe("cancellation", () => {
    it("stops without retrying when the client disconnects mid-call", async () => {
      const controller = new AbortController();
      const abortError = new DOMException("aborted", "AbortError");
      const { call, transport, entries } = setup([
        async () => {
          controller.abort();
          throw abortError;
        },
      ]);

      await expect(call(controller.signal)).rejects.toBe(abortError);
      expect(transport.requests).toHaveLength(1);
      expect(entries("llm.call")[0]?.entry.outcome).toBe("aborted");
    });

    it("stops during the backoff wait if the client disconnects", async () => {
      const controller = new AbortController();
      const { call, transport, entries } = setup(
        [transient(), completed(validOutput)],
        {
          sleep: async () => {
            controller.abort();
            throw new DOMException("aborted", "AbortError");
          },
        },
      );

      await expect(call(controller.signal)).rejects.toThrow("aborted");
      expect(transport.requests).toHaveLength(1);
      expect(entries("llm.call")[0]?.entry.outcome).toBe("aborted");
    });

    it("passes the signal and timeout to the transport", async () => {
      const controller = new AbortController();
      let seen: { signal?: AbortSignal; timeoutMs: number } | undefined;
      const { call } = setup([
        async (_request, options) => {
          seen = options;
          return completed(validOutput);
        },
      ]);

      await call(controller.signal);

      expect(seen?.signal).toBe(controller.signal);
      expect(seen?.timeoutMs).toBe(30_000);
    });
  });

  it("puts the request id on every LLM log line", async () => {
    const { call, lines } = setup([
      transient(),
      completed({ headline: "" }),
      completed(validOutput),
    ]);

    await call();

    const llmLines = lines.filter((l) =>
      String(l.entry.msg).startsWith("llm."),
    );
    expect(llmLines.map((l) => l.entry.msg)).toEqual([
      "llm.retry",
      "llm.repair",
      "llm.call",
    ]);
    for (const line of llmLines) {
      expect(line.entry.requestId).toBe("req-test-1");
    }
  });

  it("never logs prompt content or model output", async () => {
    const secretOutput = {
      headline: "Grandma's secret cardamom",
      hashtags: [],
    };
    const { call, lines } = setup([
      completed({ headline: "" }),
      completed(secretOutput),
    ]);

    await call();

    const logged = JSON.stringify(lines);
    expect(logged).not.toContain("sourdough");
    expect(logged).not.toContain("cardamom");
  });
});

describe("estimateInputTokens", () => {
  it("adds the repair reserve to the guard's estimate of the first call", () => {
    const client = createLlmClient({
      transport: createMockTransport([]),
      model: "test-model",
      timeoutMs: 30_000,
      maxInputTokens: 8_000,
    });

    const firstCall = estimatePromptTokens(
      prompt.instructions,
      prompt.input,
      JSON.stringify(z.toJSONSchema(schema)),
    );

    expect(client.maxInputTokens).toBe(8_000);
    expect(client.estimateInputTokens(prompt, schema, 300)).toBe(
      firstCall + repairReserveTokens(300),
    );
    // The previous output at ~4 real chars per token, plus the repair message.
    expect(repairReserveTokens(300)).toBe(400 + 500 + 8);
  });
});
