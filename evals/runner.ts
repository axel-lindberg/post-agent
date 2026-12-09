import {
  brandSourceInputSchema,
  createBrandExtractor,
  type BrandSourceInput,
} from "@/features/brand/extract-brand";
import type { SafeFetch } from "@/lib/fetch/safe-fetch";
import { createLlmClient } from "@/lib/llm/client";
import { BRAND_PROMPT_VERSION } from "@/lib/llm/prompts/brand";
import type { BrandProfile } from "@/lib/llm/schemas";
import { completed, createMockTransport } from "@/lib/llm/mock-transport";
import type { ModelTransport, TokenUsage } from "@/lib/llm/transport";
import { envSchema } from "@/lib/env";
import { createLogger, type Logger } from "@/lib/logger";
import {
  BRAND_CHECKS,
  runBrandChecks,
  type BrandCheckName,
  type CheckResult,
} from "./checks/brand";
import type { BrandFixture } from "./fixtures/load";
import { BudgetExceededError, createBudgetedTransport } from "./lib/budget";
import { percentile } from "./lib/stats";

/** CI thresholds from CLAUDE.md. The judge is deferred, so it has none yet. */
export const THRESHOLDS = {
  schema: 1,
  grounding: 1,
  allChecks: 0.95,
} as const;

export interface TokenPrices {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

export interface RunBrandEvalOptions {
  fixtures: readonly BrandFixture[];
  transport: ModelTransport;
  model: string;
  maxRunTokens: number;
  timeoutMs: number;
  maxInputTokens: number;
  smoke: boolean;
  logger: Logger;
  prices?: TokenPrices | null;
  /** Monotonic clock in ms; injectable for deterministic tests. */
  now?: () => number;
  startedAt?: Date;
  /** For the client's retry backoff; tests pass a no-op. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onFixtureDone?: (result: FixtureResult) => void;
}

export interface FixtureResult {
  id: string;
  sourceKind: "website" | "description";
  sourceLanguage: "sv" | "en";
  /** Set when the extraction threw; the checks then all fail. */
  error: string | null;
  latencyMs: number;
  usage: TokenUsage;
  checks: CheckResult[];
  profile: BrandProfile | null;
}

export interface CheckSummary {
  passed: number;
  total: number;
  rate: number | null;
}

export interface ThresholdResult {
  name: string;
  required: number;
  actual: number | null;
  pass: boolean;
}

export interface EvalReport {
  suite: "brand";
  promptVersion: string;
  model: string;
  smoke: boolean;
  startedAt: string;
  fixturesTotal: number;
  /** "budget_exceeded" when the run stopped before finishing every fixture. */
  stopped: "budget_exceeded" | null;
  fixtures: FixtureResult[];
  summary: {
    checks: Record<BrandCheckName, CheckSummary>;
    allChecks: CheckSummary;
    thresholds: ThresholdResult[];
    usage: TokenUsage & { totalTokens: number; maxRunTokens: number };
    costUsd: number | null;
    latencyMs: { p50: number | null; p95: number | null };
  };
  passed: boolean;
}

export async function runBrandEval(
  options: RunBrandEvalOptions,
): Promise<EvalReport> {
  const now = options.now ?? (() => performance.now());
  const startedAt = (options.startedAt ?? new Date()).toISOString();
  const transport = createBudgetedTransport(
    options.transport,
    options.maxRunTokens,
  );
  // Grounding is checked against exactly what the model was shown: the
  // trimmed, neutralised source the extractor built, not the raw fixture.
  let modelInput = "";
  const recording: ModelTransport = {
    send(request, sendOptions) {
      modelInput = request.input[0]?.content ?? "";
      return transport.send(request, sendOptions);
    },
  };
  const llm = createLlmClient({
    transport: recording,
    model: options.model,
    timeoutMs: options.timeoutMs,
    maxInputTokens: options.maxInputTokens,
    sleep: options.sleep,
  });

  const results: FixtureResult[] = [];
  let stopped: EvalReport["stopped"] = null;

  for (const fixture of options.fixtures) {
    const extract = createBrandExtractor({
      fetchPage: fixturePage(fixture),
      llm,
    });
    const before = transport.spent();
    const started = now();
    let profile: BrandProfile | null = null;
    let error: string | null = null;
    modelInput = "";

    try {
      const result = await extract(fixtureInput(fixture), {
        requestId: `eval-${fixture.id}`,
        logger: options.logger,
      });
      profile = result.profile;
    } catch (thrown) {
      if (thrown instanceof BudgetExceededError) {
        stopped = "budget_exceeded";
        break;
      }
      error = describeError(thrown);
    }

    const after = transport.spent();
    const result: FixtureResult = {
      id: fixture.id,
      sourceKind: fixture.source.kind,
      sourceLanguage: fixture.sourceLanguage,
      error,
      latencyMs: Math.round(now() - started),
      usage: {
        inputTokens: after.inputTokens - before.inputTokens,
        outputTokens: after.outputTokens - before.outputTokens,
      },
      checks: runBrandChecks(fixture, profile, modelInput),
      profile,
    };
    results.push(result);
    options.onFixtureDone?.(result);
  }

  return buildReport({
    results,
    stopped,
    startedAt,
    fixturesTotal: options.fixtures.length,
    usage: transport.spent(),
    options,
  });
}

/** Serves the fixture's HTML as if fetched, so the real website path runs. */
function fixturePage(fixture: BrandFixture): SafeFetch {
  return async (url) => ({
    url,
    contentType: "text/html",
    text: fixture.sourceContent,
    bytes: Buffer.byteLength(fixture.sourceContent),
    redirects: 0,
  });
}

/**
 * The request body the endpoint would accept for this fixture, parsed with the
 * endpoint's own schema so descriptions are trimmed and length-checked the
 * same way.
 */
export function fixtureInput(fixture: BrandFixture): BrandSourceInput {
  return brandSourceInputSchema.parse(
    fixture.source.kind === "website"
      ? { kind: "url", url: fixture.source.url }
      : { kind: "text", text: fixture.sourceContent },
  );
}

// The app's default, read from the env schema so the two can't drift.
const DEFAULT_MAX_INPUT_TOKENS =
  envSchema.shape.MAX_INPUT_TOKENS_PER_REQUEST.parse(undefined);

/**
 * The source text the model would be shown for this fixture, without a real
 * call: the extractor runs against a stub model that returns the gold
 * profile. Fixture tests check gold profiles and canaries against it.
 */
export async function modelInputFor(fixture: BrandFixture): Promise<string> {
  const transport = createMockTransport([completed(fixture.goldProfile)]);
  const extract = createBrandExtractor({
    fetchPage: fixturePage(fixture),
    llm: createLlmClient({
      transport,
      model: "stub",
      timeoutMs: 30_000,
      maxInputTokens: DEFAULT_MAX_INPUT_TOKENS,
    }),
  });
  await extract(fixtureInput(fixture), {
    requestId: `fixture-${fixture.id}`,
    logger: createLogger({ level: "error", write: () => {} }),
  });
  return transport.requests[0]?.input[0]?.content ?? "";
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return `${error.name}: ${error.message}${cause}`;
}

function buildReport(input: {
  results: FixtureResult[];
  stopped: EvalReport["stopped"];
  startedAt: string;
  fixturesTotal: number;
  usage: TokenUsage;
  options: RunBrandEvalOptions;
}): EvalReport {
  const { results, options } = input;
  const all = results.flatMap((result) => result.checks);
  const summarize = (checks: readonly CheckResult[]): CheckSummary => {
    const passed = checks.filter((check) => check.pass).length;
    return {
      passed,
      total: checks.length,
      rate: checks.length === 0 ? null : passed / checks.length,
    };
  };
  const checks = Object.fromEntries(
    BRAND_CHECKS.map((name) => [
      name,
      summarize(all.filter((check) => check.check === name)),
    ]),
  ) as Record<BrandCheckName, CheckSummary>;
  const allChecks = summarize(all);

  const threshold = (
    name: string,
    required: number,
    actual: number | null,
  ): ThresholdResult => ({
    name,
    required,
    actual,
    pass: actual !== null && actual >= required,
  });
  const thresholds = [
    threshold("schema", THRESHOLDS.schema, checks.schema.rate),
    threshold("grounding", THRESHOLDS.grounding, checks.grounding.rate),
    threshold("all checks", THRESHOLDS.allChecks, allChecks.rate),
  ];

  const prices = options.prices ?? null;
  const costUsd =
    prices === null
      ? null
      : (input.usage.inputTokens * prices.inputUsdPerMTok +
          input.usage.outputTokens * prices.outputUsdPerMTok) /
        1_000_000;
  const latencies = results.map((result) => result.latencyMs);

  return {
    suite: "brand",
    promptVersion: BRAND_PROMPT_VERSION,
    model: options.model,
    smoke: options.smoke,
    startedAt: input.startedAt,
    fixturesTotal: input.fixturesTotal,
    stopped: input.stopped,
    fixtures: results,
    summary: {
      checks,
      allChecks,
      thresholds,
      usage: {
        ...input.usage,
        totalTokens: input.usage.inputTokens + input.usage.outputTokens,
        maxRunTokens: options.maxRunTokens,
      },
      costUsd,
      latencyMs: {
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
      },
    },
    passed:
      input.stopped === null &&
      results.length === input.fixturesTotal &&
      thresholds.every((t) => t.pass),
  };
}
