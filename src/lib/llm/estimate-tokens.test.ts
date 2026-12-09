import { describe, expect, it } from "vitest";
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
});
