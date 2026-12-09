import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AppError,
  PayloadTooLargeError,
  SourceUnreadableError,
} from "@/lib/errors";
import {
  SafeFetchError,
  type SafeFetch,
  type SafeFetchResult,
} from "@/lib/fetch/safe-fetch";
import { createLlmClient, type LlmClient } from "@/lib/llm/client";
import { estimatePromptTokens } from "@/lib/llm/estimate-tokens";
import {
  completed,
  createMockTransport,
  type MockStep,
} from "@/lib/llm/mock-transport";
import { buildBrandPrompt } from "@/lib/llm/prompts/brand";
import { brandProfileSchema, type BrandProfile } from "@/lib/llm/schemas";
import { createLogger, type LogLevel } from "@/lib/logger";
import {
  BRAND_MAX_OUTPUT_TOKENS,
  createBrandExtractor,
  MAX_PAGE_META_CHARS,
  MAX_PAGE_TEXT_CHARS,
  pageTextBudget,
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

function setup(
  fetchPage: SafeFetch,
  {
    steps = [completed(sampleProfile)],
    maxInputTokens = 8_000,
  }: { steps?: MockStep[]; maxInputTokens?: number } = {},
) {
  const lines: { level: LogLevel; entry: Record<string, unknown> }[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line, level) => lines.push({ level, entry: JSON.parse(line) }),
  });
  const transport = createMockTransport(steps);
  const llm = createLlmClient({
    transport,
    model: "test-model",
    timeoutMs: 30_000,
    maxInputTokens,
    sleep: async () => {},
  });
  const extract = createBrandExtractor({ fetchPage, llm });
  const ctx = { requestId: "req-brand-1", logger };
  const entries = (msg: string) =>
    lines.filter((line) => line.entry.msg === msg).map((line) => line.entry);
  return { extract, ctx, transport, entries, lines, llm };
}

const websiteWithoutText = (url = "https://bakery.example/") => ({
  kind: "website" as const,
  url,
  title: "x".repeat(MAX_PAGE_META_CHARS),
  description: "x".repeat(MAX_PAGE_META_CHARS),
  text: "",
});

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
    const { extract, ctx, transport, entries, llm } = setup(async () =>
      page({ contentType: "text/plain", text: longText }),
    );

    const result = await extract(
      { kind: "url", url: "https://bakery.example" },
      ctx,
    );

    expect(result.source.trimmed).toBe(true);
    const [read] = entries("brand.source_read");
    const budget = pageTextBudget(llm, {
      ...websiteWithoutText(),
      title: null,
      description: null,
    });
    expect(read).toMatchObject({
      trimmed: true,
      textChars: longText.trim().length,
      budgetChars: budget,
    });
    expect(read!.sentChars).toBeLessThanOrEqual(budget);
    expect(userContent(transport)).toContain("word word");
    // Sizes only: the page text itself is never logged.
    expect(JSON.stringify(read)).not.toContain("word word");
  });

  // Regression: the page budget used to cover only the first call, so on a
  // long page the repair call went over the input cap and was skipped.
  it("still gets its repair attempt on a long page", async () => {
    const invalid = completed({
      ...sampleProfile,
      // One adjective short, plus enough text to make the output realistic.
      toneOfVoice: {
        description: "w ".repeat(195),
        adjectives: ["warm", "honest"],
      },
      dos: Array.from({ length: 8 }, () => "d ".repeat(95)),
      donts: Array.from({ length: 8 }, () => "n ".repeat(95)),
      facts: Array.from({ length: 12 }, () => "f ".repeat(140)),
    });
    const { extract, ctx, transport, entries } = setup(
      async () =>
        page({ contentType: "text/plain", text: "word ".repeat(20_000) }),
      { steps: [invalid, completed(sampleProfile)] },
    );

    const result = await extract(
      { kind: "url", url: "https://bakery.example" },
      ctx,
    );

    expect(result.profile).toEqual(sampleProfile);
    expect(transport.requests).toHaveLength(2);
    expect(entries("llm.call")[0]).toMatchObject({ outcome: "repaired" });
  });

  it("sizes the page to a lower configured cap instead of failing", async () => {
    const pageText = {
      contentType: "text/plain",
      text: "word ".repeat(20_000),
    };
    const atDefault = setup(async () => page(pageText));
    const atLower = setup(async () => page(pageText), {
      maxInputTokens: 6_000,
    });

    for (const { extract, ctx } of [atDefault, atLower]) {
      await extract({ kind: "url", url: "https://bakery.example" }, ctx);
    }

    const sent = (run: typeof atDefault) =>
      run.entries("brand.source_read")[0]!.sentChars as number;
    expect(atLower.transport.requests).toHaveLength(1);
    // 2,000 fewer tokens of cap means about 6,000 fewer chars of page.
    expect(sent(atDefault) - sent(atLower)).toBeGreaterThan(5_900);
  });

  it("fails as a server error when the cap leaves almost no room for the page", async () => {
    const { extract, ctx, transport } = setup(
      async () =>
        page({ contentType: "text/plain", text: "word ".repeat(500) }),
      { maxInputTokens: 4_000 },
    );

    const error = await extract(
      { kind: "url", url: "https://bakery.example" },
      ctx,
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AppError);
    expect(transport.requests).toHaveLength(0);
  });

  it("caps a very long final URL instead of returning 413", async () => {
    const longUrl = `https://bakery.example/${"a".repeat(20_000)}`;
    const { extract, ctx, transport } = setup(async () =>
      page({ url: longUrl }),
    );

    await extract({ kind: "url", url: "https://bakery.example" }, ctx);

    const content = userContent(transport);
    expect(content).toContain(
      `URL: ${longUrl.slice(0, MAX_PAGE_META_CHARS)}\n`,
    );
    expect(content).not.toContain(longUrl.slice(0, MAX_PAGE_META_CHARS + 1));
  });

  it("maps a 413 on the website path to SourceUnreadableError", async () => {
    const llm: LlmClient = {
      maxInputTokens: 8_000,
      estimateInputTokens: () => 0,
      generateStructured: async () => {
        throw new PayloadTooLargeError("The input is too long.");
      },
    };
    const extract = createBrandExtractor({
      fetchPage: async () => page(),
      llm,
    });
    const { ctx, entries } = setup(async () => page());

    await expect(
      extract({ kind: "url", url: "https://bakery.example" }, ctx),
    ).rejects.toBeInstanceOf(SourceUnreadableError);
    expect(entries("brand.source_unreadable")[0]).toMatchObject({
      reason: "input_too_large",
    });
  });

  // Regression: the whole error was logged, and Node network errors name the
  // host the user typed.
  it("logs a hash of the host, never the host itself, when a fetch fails", async () => {
    const { extract, ctx, lines } = setup(async () => {
      throw new SafeFetchError(
        "network",
        "Could not fetch the URL",
        new Error("getaddrinfo ENOTFOUND private-name.example"),
      );
    });

    await expect(
      extract({ kind: "url", url: "https://private-name.example/x" }, ctx),
    ).rejects.toBeInstanceOf(SourceUnreadableError);

    const logged = JSON.stringify(lines);
    expect(logged).not.toContain("private-name");
    const entry = lines.find((l) => l.entry.msg === "brand.source_unreadable")!;
    expect(entry.entry).toMatchObject({
      reason: "network",
      detail: "Could not fetch the URL",
      hostHash: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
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

describe("pageTextBudget", () => {
  it("leaves room for the repair call with the largest website source", () => {
    const { llm } = setup(async () => page());
    const withoutText = websiteWithoutText(
      `https://example.com/${"a".repeat(MAX_PAGE_META_CHARS)}`,
    );
    const budget = pageTextBudget(llm, withoutText);
    const prompt = buildBrandPrompt({
      ...withoutText,
      text: "x".repeat(budget),
    });

    expect(budget).toBeGreaterThan(5_000);
    expect(
      llm.estimateInputTokens(
        prompt,
        brandProfileSchema,
        BRAND_MAX_OUTPUT_TOKENS,
      ),
    ).toBeLessThanOrEqual(8_000);

    // The repair call as the client builds it: the first input, the model's
    // full-length output and the repair message.
    const repairInput = [
      ...prompt.input,
      {
        role: "assistant" as const,
        content: "y".repeat(BRAND_MAX_OUTPUT_TOKENS * 4),
      },
      { role: "user" as const, content: "z".repeat(1_400) },
    ];
    expect(
      estimatePromptTokens(
        prompt.instructions,
        repairInput,
        JSON.stringify(z.toJSONSchema(brandProfileSchema)),
      ),
    ).toBeLessThanOrEqual(8_000);
  });

  it("never exceeds MAX_PAGE_TEXT_CHARS, even with a large cap", () => {
    const { llm } = setup(async () => page(), { maxInputTokens: 100_000 });
    expect(pageTextBudget(llm, websiteWithoutText())).toBe(MAX_PAGE_TEXT_CHARS);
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
