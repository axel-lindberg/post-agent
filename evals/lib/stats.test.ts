import { describe, expect, it } from "vitest";
import { percentile } from "./stats";

describe("percentile", () => {
  it("uses the nearest rank", () => {
    const values = [400, 100, 300, 200, 1_000];
    expect(percentile(values, 50)).toBe(300);
    expect(percentile(values, 95)).toBe(1_000);
    expect(percentile([7], 95)).toBe(7);
  });

  it("returns null for no values", () => {
    expect(percentile([], 50)).toBeNull();
  });
});
