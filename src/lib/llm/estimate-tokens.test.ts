import { describe, expect, it } from "vitest";
import { z } from "zod";
import { estimatePromptTokens, estimateTokens } from "./estimate-tokens";

describe("estimateTokens", () => {
  it.each([
    ["", 0],
    ["abc", 1],
    ["abcd", 2],
    ["x".repeat(300), 100],
  ])("estimates %j as %i tokens", (text, expected) => {
    expect(estimateTokens(text)).toBe(expected);
  });
});

describe("estimatePromptTokens", () => {
  it("sums instructions and messages, with per-message overhead", () => {
    const estimate = estimatePromptTokens("x".repeat(30), [
      { role: "user", content: "x".repeat(60) },
      { role: "assistant", content: "x".repeat(3) },
    ]);
    // 10 + (20 + 4) + (1 + 4)
    expect(estimate).toBe(39);
  });

  it("over-estimates real-world text rather than under-estimating", () => {
    // ~4 chars/token is typical for English; we must never report fewer tokens.
    const text = "Fresh sourdough every morning at our bakery in Uppsala. ";
    expect(estimateTokens(text)).toBeGreaterThanOrEqual(
      Math.ceil(text.length / 4),
    );
  });

  it("counts the structured-output schema (regression: real call)", () => {
    // Recorded from a real gpt-6.2-sol call: the provider reported 94 input
    // tokens. Without the schema the estimate was 49, an under-count.
    const instructions =
      "Write one short social media headline for the business described. Return JSON only.";
    const input = [
      {
        role: "user" as const,
        content: "A small bakery in Uppsala known for cardamom buns.",
      },
    ];
    const schemaJson = JSON.stringify(
      z.toJSONSchema(
        z.object({
          headline: z.string().min(1).max(120),
          hashtag: z.string().nullable(),
        }),
      ),
    );

    expect(estimatePromptTokens(instructions, input)).toBeLessThan(94);
    expect(
      estimatePromptTokens(instructions, input, schemaJson),
    ).toBeGreaterThanOrEqual(94);
  });
});
