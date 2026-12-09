import { describe, expect, it } from "vitest";
import { completed, createMockTransport } from "@/lib/llm/mock-transport";
import { TransportError, type ModelRequest } from "@/lib/llm/transport";
import { z } from "zod";
import { BudgetExceededError, createBudgetedTransport } from "./budget";

const request: ModelRequest = {
  model: "test-model",
  instructions: "x",
  input: [{ role: "user", content: "y" }],
  maxOutputTokens: 100,
  schema: z.object({}),
  schemaName: "probe",
};
const send = { timeoutMs: 1_000 };

describe("createBudgetedTransport", () => {
  it("counts usage and refuses calls once the budget is passed", async () => {
    const inner = createMockTransport([
      completed({}, { inputTokens: 600, outputTokens: 300 }),
      completed({}, { inputTokens: 100, outputTokens: 50 }),
      completed({}),
    ]);
    const transport = createBudgetedTransport(inner, 1_000);

    await transport.send(request, send);
    // 900 of 1,000: still allowed; this call takes it over.
    await transport.send(request, send);
    expect(transport.spent()).toEqual({ inputTokens: 700, outputTokens: 350 });

    const error = await transport.send(request, send).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetExceededError);
    expect(error).toMatchObject({ spentTokens: 1_050, maxTokens: 1_000 });
    expect(inner.requests).toHaveLength(2);
  });

  it("counts tokens billed by a failed call", async () => {
    const failure = new TransportError("Model provider returned 500", {
      retryable: true,
      status: 500,
      usage: { inputTokens: 40, outputTokens: 2 },
    });
    const transport = createBudgetedTransport(
      createMockTransport([{ throw: failure }]),
      1_000,
    );

    await expect(transport.send(request, send)).rejects.toBe(failure);
    expect(transport.spent()).toEqual({ inputTokens: 40, outputTokens: 2 });
  });
});
