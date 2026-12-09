import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toTextFormat } from "./openai-transport";
import { brandProfileSchema, llmOutputSchemas } from "./schemas";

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

const validProfile = {
  businessName: "Surdegsbageriet",
  offer: "Sourdough bread and pastries baked daily in Uppsala.",
  audience: "Local families and students who care about good bread.",
  toneOfVoice: {
    description: "Warm and down to earth, with a little humour.",
    adjectives: ["warm", "playful", "honest"],
  },
  dos: ["Mention that everything is baked on site"],
  donts: ["Don't use corporate jargon"],
  keyProducts: [
    { name: "Rye sourdough", description: "Dark rye loaf", price: "65 kr" },
    { name: "Cardamom bun", description: "Classic bun", price: null },
  ],
  facts: ["Open Tuesday to Saturday, 7–15"],
};

describe("brandProfileSchema", () => {
  it("accepts a complete profile", () => {
    expect(brandProfileSchema.parse(validProfile)).toEqual(validProfile);
  });

  it.each([
    ["two tone adjectives", { adjectives: ["warm", "honest"] }],
    ["six tone adjectives", { adjectives: ["a", "b", "c", "d", "e", "f"] }],
  ])("rejects %s", (_label, tone) => {
    const result = brandProfileSchema.safeParse({
      ...validProfile,
      toneOfVoice: { ...validProfile.toneOfVoice, ...tone },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a missing price instead of treating it as null", () => {
    const result = brandProfileSchema.safeParse({
      ...validProfile,
      keyProducts: [{ name: "Bun", description: "A bun" }],
    });
    expect(result.success).toBe(false);
  });

  it("caps the number of facts", () => {
    const result = brandProfileSchema.safeParse({
      ...validProfile,
      facts: Array.from({ length: 16 }, (_, i) => `Fact ${i}`),
    });
    expect(result.success).toBe(false);
  });
});
