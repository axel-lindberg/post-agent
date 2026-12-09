import "server-only";
import { z } from "zod";
import { SourceUnreadableError } from "@/lib/errors";
import { htmlToText } from "@/lib/fetch/html-to-text";
import { SafeFetchError, type SafeFetch } from "@/lib/fetch/safe-fetch";
import type { LlmCallContext, LlmClient } from "@/lib/llm/client";
import { buildBrandPrompt, type BrandSource } from "@/lib/llm/prompts/brand";
import { brandProfileSchema, type BrandProfile } from "@/lib/llm/schemas";

/** Pasted descriptions above this are rejected with 400. */
export const MAX_DESCRIPTION_CHARS = 6_000;
export const MAX_URL_CHARS = 2_048;
/**
 * Website text is trimmed to this so a long page fits the input cap with the
 * instructions and schema (~5,000 of the default 8,000 estimated tokens).
 * Trimming beats rejecting here: the user can't shorten someone's website,
 * and the start of a page usually says what the business does.
 */
export const MAX_PAGE_TEXT_CHARS = 15_000;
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
    const { source, trimmed } =
      input.kind === "url"
        ? await readWebsite(input.url, deps.fetchPage, ctx)
        : { source: descriptionSource(input.text), trimmed: false };

    const result = await deps.llm.generateStructured({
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
      source: { kind: input.kind, trimmed },
    };
  };
}

function descriptionSource(text: string): BrandSource {
  return { kind: "description", text };
}

async function readWebsite(
  url: string,
  fetchPage: SafeFetch,
  ctx: LlmCallContext,
): Promise<{ source: BrandSource; trimmed: boolean }> {
  const log = ctx.logger.child({ requestId: ctx.requestId });

  let page;
  try {
    page = await fetchPage(url, { signal: ctx.signal });
  } catch (error) {
    if (error instanceof SafeFetchError) {
      // The reason stays in our logs; the client gets one generic message.
      log.warn("brand.source_unreadable", { reason: error.reason, err: error });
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

  const text = trimToLength(parsed.data.text, MAX_PAGE_TEXT_CHARS);
  const trimmed = text.length < parsed.data.text.length;
  log.info("brand.source_read", {
    bytes: page.bytes,
    redirects: page.redirects,
    contentType: page.contentType,
    textChars: parsed.data.text.length,
    sentChars: text.length,
    trimmed,
  });

  return {
    source: {
      kind: "website",
      url: page.url,
      title: cutMeta(parsed.data.title),
      description: cutMeta(parsed.data.description),
      text,
    },
    trimmed,
  };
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
