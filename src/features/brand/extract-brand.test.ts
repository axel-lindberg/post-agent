import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PayloadTooLargeError, SourceUnreadableError } from "@/lib/errors";
import {
  SafeFetchError,
  type SafeFetch,
  type SafeFetchResult,
} from "@/lib/fetch/safe-fetch";
import { createLlmClient } from "@/lib/llm/client";
import { estimatePromptTokens } from "@/lib/llm/estimate-tokens";
import { completed, createMockTransport } from "@/lib/llm/mock-transport";
import { buildBrandPrompt } from "@/lib/llm/prompts/brand";
import { brandProfileSchema, type BrandProfile } from "@/lib/llm/schemas";
import { createLogger, type LogLevel } from "@/lib/logger";
import {
  createBrandExtractor,
  MAX_PAGE_META_CHARS,
  MAX_PAGE_TEXT_CHARS,
  MAX_URL_CHARS,
  trimToLength,
} from "./extract-brand";

const sampleProfile: BrandProfile = {
  businessName: "Surdegsbageriet",
  offer: "Sourdough bread and pastries baked daily in Uppsala.",
  audience: "Local families and students.",
  toneOfVoice: {
    description: "Warm and down to earth.",
    adjectives: ["warm", "honest", "playful"],
  },
  dos: ["Mention that everything is baked on site"],
  donts: ["Don't use corporate jargon"],
  keyProducts: [
    { name: "Rye sourdough", description: "Dark rye loaf", price: "65 kr" },
  ],
  facts: ["Open Tuesday to Saturday, 7–15"],
};

function page(overrides: Partial<SafeFetchResult> = {}): SafeFetchResult {
  return {
    url: "https://bakery.example/",
    contentType: "text/html",
    text: "<html><head><title>Surdegsbageriet</title></head><body><p>Rye sourdough 65 kr</p></body></html>",
    bytes: 120,
    redirects: 0,
    ...overrides,
  };
}

function setup(fetchPage: SafeFetch) {
  const lines: { level: LogLevel; entry: Record<string, unknown> }[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line, level) => lines.push({ level, entry: JSON.parse(line) }),
  });
  const transport = createMockTransport([completed(sampleProfile)]);
  const llm = createLlmClient({
    transport,
    model: "test-model",
    timeoutMs: 30_000,
    maxInputTokens: 8_000,
    sleep: async () => {},
  });
  const extract = createBrandExtractor({ fetchPage, llm });
  const ctx = { requestId: "req-brand-1", logger };
  const entries = (msg: string) =>
    lines.filter((line) => line.entry.msg === msg).map((line) => line.entry);
  return { extract, ctx, transport, entries };
}

const userContent = (transport: ReturnType<typeof setup>["transport"]) =>
  transport.requests[0]!.input[0]!.content;

describe("createBrandExtractor", () => {
  it("fetches the page, converts it to text and extracts the profile", async () => {
    const fetchPage = vi.fn<SafeFetch>(async () => page());
    const { extract, ctx, transport } = setup(fetchPage);

    const result = await extract(
      { kind: "url", url: "https://bakery.example" },
      ctx,
    );

    expect(fetchPage).toHaveBeenCalledWith("https://bakery.example", {
      signal: undefined,
    });
    expect(result).toEqual({
      profile: sampleProfile,
      promptVersion: "brand@1",
      source: { kind: "url", trimmed: false },
    });
    const request = transport.requests[0]!;
    expect(request.schemaName).toBe("brand_profile");
    expect(request.maxOutputTokens).toBe(2_000);
    expect(userContent(transport)).toContain("Title: Surdegsbageriet");
    expect(userContent(transport)).toContain("Rye sourdough 65 kr");
    expect(userContent(transport)).not.toContain("<p>");
  });

  it("uses a text/plain page as is", async () => {
    const { extract, ctx, transport } = setup(async () =>
      page({ contentType: "text/plain", text: "Plain <b>bakery</b> text" }),
    );

    await extract({ kind: "url", url: "https://bakery.example" }, ctx);

    expect(userContent(transport)).toContain("Plain <b>bakery</b> text");
  });

  it("sends a pasted description without fetching anything", async () => {
    const fetchPage = vi.fn<SafeFetch>();
    const { extract, ctx, transport } = setup(fetchPage);

    const result = await extract({ kind: "text", text: "A bakery." }, ctx);

    expect(fetchPage).not.toHaveBeenCalled();
    expect(result.source).toEqual({ kind: "text", trimmed: false });
    expect(userContent(transport)).toContain(
      "<business_description>\nA bakery.\n</business_description>",
    );
  });

  it("trims a long page to the budget and logs it", async () => {
    const longText = "word ".repeat(MAX_PAGE_TEXT_CHARS);
    const { extract, ctx, transport, entries } = setup(async () =>
      page({ contentType: "text/plain", text: longText }),
    );

    const result = await extract(
      { kind: "url", url: "https://bakery.example" },
      ctx,
    );

    expect(result.source.trimmed).toBe(true);
    const sent = userContent(transport).split("\n\n")[1]!;
    expect(sent.length).toBeLessThanOrEqual(
      MAX_PAGE_TEXT_CHARS + "\n</website_content>".length,
    );
    const [read] = entries("brand.source_read");
    expect(read).toMatchObject({
      trimmed: true,
      textChars: longText.trim().length,
    });
    expect(read!.sentChars).toBeLessThanOrEqual(MAX_PAGE_TEXT_CHARS);
    // Sizes only: the page text itself is never logged.
    expect(JSON.stringify(read)).not.toContain("word word");
  });

  it.each([
    ["blocked_address", "Resolved to a private address 10.0.0.5"],
    ["timeout", "No complete response within 10000 ms"],
    ["http_status", "Status 404"],
  ] as const)(
    "maps a %s fetch failure to SourceUnreadableError without a model call",
    async (reason, message) => {
      const { extract, ctx, transport, entries } = setup(async () => {
        throw new SafeFetchError(reason, message);
      });

      const error = await extract(
        { kind: "url", url: "http://10.0.0.5" },
        ctx,
      ).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SourceUnreadableError);
      expect((error as Error).message).not.toContain("10.0.0.5");
      expect(transport.requests).toHaveLength(0);
      expect(entries("brand.source_unreadable")[0]).toMatchObject({ reason });
    },
  );

  it("treats a page with no readable text as unreadable", async () => {
    const { extract, ctx, transport, entries } = setup(async () =>
      page({ text: "<html><body><script>app()</script>  </body></html>" }),
    );

    await expect(
      extract({ kind: "url", url: "https://spa.example" }, ctx),
    ).rejects.toBeInstanceOf(SourceUnreadableError);
    expect(transport.requests).toHaveLength(0);
    expect(entries("brand.source_unreadable")[0]).toMatchObject({
      reason: "no_text",
    });
  });

  it("passes a caller abort through instead of calling it unreadable", async () => {
    const abort = new DOMException("The client left", "AbortError");
    const { extract, ctx } = setup(async () => {
      throw abort;
    });

    await expect(
      extract({ kind: "url", url: "https://bakery.example" }, ctx),
    ).rejects.toBe(abort);
  });

  it("surfaces the input cap as 413 for an oversized description", async () => {
    const fetchPage = vi.fn<SafeFetch>();
    const transport = createMockTransport([]);
    const extract = createBrandExtractor({
      fetchPage,
      llm: createLlmClient({
        transport,
        model: "test-model",
        timeoutMs: 30_000,
        maxInputTokens: 100,
      }),
    });

    await expect(
      extract({ kind: "text", text: "x".repeat(1_000) }, setup(fetchPage).ctx),
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(transport.requests).toHaveLength(0);
  });
});

describe("input budget", () => {
  it("fits the largest website source under the default input cap", () => {
    const longest = "x".repeat(MAX_PAGE_META_CHARS);
    const prompt = buildBrandPrompt({
      kind: "website",
      url: `https://example.com/${"a".repeat(MAX_URL_CHARS)}`,
      title: longest,
      description: longest,
      text: "x".repeat(MAX_PAGE_TEXT_CHARS),
    });
    const tokens = estimatePromptTokens(
      prompt.instructions,
      prompt.input,
      JSON.stringify(z.toJSONSchema(brandProfileSchema)),
    );

    // Default MAX_INPUT_TOKENS_PER_REQUEST, with room for the repair call's
    // extra messages to still be checked by the client.
    expect(tokens).toBeLessThan(8_000);
  });
});

describe("trimToLength", () => {
  it("returns short text unchanged", () => {
    expect(trimToLength("short text", 100)).toBe("short text");
  });

  it("cuts at a word boundary", () => {
    expect(trimToLength("alpha beta gamma delta", 13)).toBe("alpha beta");
  });

  it("keeps a word that ends exactly at the limit", () => {
    expect(trimToLength("alpha beta gamma", 10)).toBe("alpha beta");
  });

  it("cuts hard when there is no whitespace near the limit", () => {
    expect(trimToLength("a".repeat(50), 20)).toBe("a".repeat(20));
    const longToken = `intro ${"a".repeat(300)}`;
    expect(trimToLength(longToken, 200)).toBe(longToken.slice(0, 200));
  });
});
