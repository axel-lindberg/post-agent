import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { PayloadTooLargeError, SourceUnreadableError } from "@/lib/errors";
import { htmlToText } from "@/lib/fetch/html-to-text";
import { SafeFetchError, type SafeFetch } from "@/lib/fetch/safe-fetch";
import type { LlmCallContext, LlmClient } from "@/lib/llm/client";
import { CHARS_PER_TOKEN } from "@/lib/llm/estimate-tokens";
import { buildBrandPrompt, type BrandSource } from "@/lib/llm/prompts/brand";
import { brandProfileSchema, type BrandProfile } from "@/lib/llm/schemas";

/** Pasted descriptions above this are rejected with 400. */
export const MAX_DESCRIPTION_CHARS = 6_000;
export const MAX_URL_CHARS = 2_048;
/**
 * Website text is trimmed to fit the input cap (see `pageTextBudget`), and
 * never beyond this even when the cap is raised. Trimming beats rejecting
 * here: the user can't shorten someone's website, and the start of a page
 * usually says what the business does.
 */
export const MAX_PAGE_TEXT_CHARS = 15_000;
/** Less page text than this isn't worth a model call. */
const MIN_PAGE_TEXT_CHARS = 1_000;
/** Title and meta description are short in practice; longer ones are cut. */
export const MAX_PAGE_META_CHARS = 300;
export const BRAND_MAX_OUTPUT_TOKENS = 2_000;

export const brandSourceInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("url"),
    url: z.url({ protocol: /^https?$/ }).max(MAX_URL_CHARS),
  }),
  z.object({
    kind: z.literal("text"),
    text: z.string().trim().min(1).max(MAX_DESCRIPTION_CHARS),
  }),
]);

export type BrandSourceInput = z.infer<typeof brandSourceInputSchema>;

/**
 * Text extracted from a fetched page, checked where it enters the feature:
 * the page is untrusted, and an empty page (e.g. a JavaScript-only site) is
 * not worth a model call.
 */
const pageTextSchema = z.object({
  title: z.string().nullable(),
  description: z.string().nullable(),
  text: z.string().trim().min(1),
});

export interface BrandExtraction {
  profile: BrandProfile;
  promptVersion: string;
  source: { kind: BrandSourceInput["kind"]; trimmed: boolean };
}

export interface BrandExtractorDeps {
  fetchPage: SafeFetch;
  llm: LlmClient;
}

export type BrandExtractor = (
  input: BrandSourceInput,
  ctx: LlmCallContext,
) => Promise<BrandExtraction>;

export function createBrandExtractor(deps: BrandExtractorDeps): BrandExtractor {
  return async (input, ctx) => {
    if (input.kind === "text") {
      return extract(deps.llm, descriptionSource(input.text), input.kind, ctx);
    }

    const log = ctx.logger.child({ requestId: ctx.requestId });
    const source = await readWebsite(input.url, deps, ctx);
    try {
      return await extract(deps.llm, source, input.kind, ctx);
    } catch (error) {
      // The page was sized to fit, so this only happens if neutralizing grew
      // the text or the cap is set very low. The user can't shorten someone
      // else's website, so "shorten it" would not be actionable.
      if (error instanceof PayloadTooLargeError) {
        log.warn("brand.source_unreadable", { reason: "input_too_large" });
        throw new SourceUnreadableError({ cause: error });
      }
      throw error;
    }
  };
}

interface SizedSource {
  source: BrandSource;
  trimmed: boolean;
}

async function extract(
  llm: LlmClient,
  { source, trimmed }: SizedSource,
  kind: BrandSourceInput["kind"],
  ctx: LlmCallContext,
): Promise<BrandExtraction> {
  const result = await llm.generateStructured({
    feature: "brand",
    prompt: buildBrandPrompt(source),
    schema: brandProfileSchema,
    schemaName: "brand_profile",
    maxOutputTokens: BRAND_MAX_OUTPUT_TOKENS,
    ctx,
  });

  return {
    profile: result.data,
    promptVersion: result.promptVersion,
    source: { kind, trimmed },
  };
}

function descriptionSource(text: string): SizedSource {
  return { source: { kind: "description", text }, trimmed: false };
}

async function readWebsite(
  url: string,
  deps: BrandExtractorDeps,
  ctx: LlmCallContext,
): Promise<SizedSource> {
  const log = ctx.logger.child({ requestId: ctx.requestId });

  let page;
  try {
    page = await deps.fetchPage(url, { signal: ctx.signal });
  } catch (error) {
    if (error instanceof SafeFetchError) {
      // The client gets one generic message. Our log gets the reason and our
      // own message, but not the cause: network errors name the host, which
      // is user-provided, so only its hash is logged.
      log.warn("brand.source_unreadable", {
        reason: error.reason,
        detail: error.message,
        hostHash: hashHost(url),
      });
      throw new SourceUnreadableError({ cause: error });
    }
    throw error;
  }

  const extracted =
    page.contentType === "text/plain"
      ? { title: null, description: null, text: page.text }
      : htmlToText(page.text);

  const parsed = pageTextSchema.safeParse(extracted);
  if (!parsed.success) {
    log.warn("brand.source_unreadable", {
      reason: "no_text",
      bytes: page.bytes,
    });
    throw new SourceUnreadableError();
  }

  const withoutText: BrandSource = {
    kind: "website",
    // The final URL after redirects has no length limit of its own.
    url: trimToLength(page.url, MAX_PAGE_META_CHARS),
    title: cutMeta(parsed.data.title),
    description: cutMeta(parsed.data.description),
    text: "",
  };
  const budget = pageTextBudget(deps.llm, withoutText);
  if (budget < MIN_PAGE_TEXT_CHARS) {
    // Configuration error (MAX_INPUT_TOKENS_PER_REQUEST far too low), not the
    // user's fault, so a plain 500 rather than an actionable client error.
    throw new Error(
      `Input cap leaves room for only ${budget} chars of page text`,
    );
  }

  const text = trimToLength(parsed.data.text, budget);
  const trimmed = text.length < parsed.data.text.length;
  log.info("brand.source_read", {
    bytes: page.bytes,
    redirects: page.redirects,
    contentType: page.contentType,
    textChars: parsed.data.text.length,
    budgetChars: budget,
    sentChars: text.length,
    trimmed,
  });

  return { source: { ...withoutText, text }, trimmed };
}

/**
 * Characters of page text that fit the input cap together with everything
 * else in the prompt and the repair call's reserve, so a long page still
 * gets its one repair attempt. Capped at MAX_PAGE_TEXT_CHARS.
 */
export function pageTextBudget(
  llm: LlmClient,
  withoutText: BrandSource,
): number {
  const fixed = llm.estimateInputTokens(
    buildBrandPrompt(withoutText),
    brandProfileSchema,
    BRAND_MAX_OUTPUT_TOKENS,
  );
  const available = (llm.maxInputTokens - fixed) * CHARS_PER_TOKEN;
  return Math.max(0, Math.min(MAX_PAGE_TEXT_CHARS, available));
}

function hashHost(url: string): string {
  const host = URL.parse(url)?.hostname ?? "";
  return createHash("sha256").update(host).digest("hex").slice(0, 16);
}

const MAX_WORD_BACKOFF_CHARS = 100;

/** Cuts at the last whitespace before `max` so no word is split in half. */
export function trimToLength(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  // Already at a word boundary: nothing to back off.
  if (/\s/.test(text[max]!)) return cut.trimEnd();
  const lastSpace = cut.search(/\s\S*$/);
  // No whitespace near the end (e.g. a long URL): cut hard rather than lose a lot.
  const atWord = lastSpace > 0 && lastSpace >= max - MAX_WORD_BACKOFF_CHARS;
  return (atWord ? cut.slice(0, lastSpace) : cut).trimEnd();
}

function cutMeta(value: string | null): string | null {
  return value === null ? null : trimToLength(value, MAX_PAGE_META_CHARS);
}
