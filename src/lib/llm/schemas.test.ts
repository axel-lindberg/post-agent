import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toTextFormat } from "./openai-transport";
import { llmOutputSchemas } from "./schemas";

describe("LLM output schemas", () => {
  it.each(Object.entries(llmOutputSchemas))(
    "%s is valid for strict structured output",
    (name, schema) => {
      expect(() => toTextFormat(schema, name)).not.toThrow();
    },
  );

  // Guards the rule itself, so a provider SDK update that loosens or changes
  // it is noticed.
  it.each([
    ["an optional field", z.object({ a: z.string().optional() })],
    ["an open record", z.object({ a: z.record(z.string(), z.string()) })],
  ])("rejects a schema with %s", (_label, schema) => {
    expect(() => toTextFormat(schema, "probe")).toThrow();
  });

  it("accepts nullable fields", () => {
    expect(() =>
      toTextFormat(z.object({ a: z.string().nullable() }), "probe"),
    ).not.toThrow();
  });
});
