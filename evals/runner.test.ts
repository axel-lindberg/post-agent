import { beforeAll, describe, expect, it } from "vitest";
import {
  completed,
  createMockTransport,
  type MockStep,
} from "@/lib/llm/mock-transport";
import { MAX_DESCRIPTION_CHARS } from "@/features/brand/extract-brand";
import type { BrandProfile } from "@/lib/llm/schemas";
import { createLogger } from "@/lib/logger";
import { loadBrandFixtures, type BrandFixture } from "./fixtures/load";
import { reportToMarkdown } from "./lib/report";
import { fixtureInput, runBrandEval, type RunBrandEvalOptions } from "./runner";

let fixtures: BrandFixture[];
beforeAll(async () => {
  fixtures = await loadBrandFixtures();
});

const usage = { inputTokens: 4_000, outputTokens: 1_000 };

function run(steps: MockStep[], overrides: Partial<RunBrandEvalOptions> = {}) {
  const transport = createMockTransport(steps);
  let clock = 0;
  const report = runBrandEval({
    fixtures,
    transport,
    model: "test-model",
    maxRunTokens: 100_000,
    timeoutMs: 30_000,
    maxInputTokens: 8_000,
    smoke: false,
    logger: createLogger({ level: "error", write: () => {} }),
    now: () => (clock += 500),
    startedAt: new Date("2026-12-09T12:00:00Z"),
    sleep: async () => {},
    ...overrides,
  });
  return { report, transport };
}

/** The model returns each fixture's gold profile, in fixture order. */
const goldSteps = () => fixtures.map((f) => completed(f.goldProfile, usage));

describe("runBrandEval", () => {
  it("passes every threshold when the model returns the gold profiles", async () => {
    const { report, transport } = run(goldSteps(), {
      prices: { inputUsdPerMTok: 1, outputUsdPerMTok: 4 },
    });
    const result = await report;

    const failures = result.fixtures.flatMap((f) =>
      f.checks
        .filter((c) => !c.pass)
        .map((c) => `${f.id}/${c.check}: ${c.problems.join("; ")}`),
    );
    expect(failures).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.promptVersion).toBe("brand@1");
    expect(result.fixtures).toHaveLength(fixtures.length);
    expect(transport.requests).toHaveLength(fixtures.length);
    expect(result.summary.usage.totalTokens).toBe(5_000 * fixtures.length);
    expect(result.summary.costUsd).toBeCloseTo(
      ((4_000 * 1 + 1_000 * 4) * fixtures.length) / 1_000_000,
    );
    expect(result.summary.latencyMs).toEqual({ p50: 500, p95: 500 });
    expect(result.summary.checks.injection.total).toBe(1);
  });

  it("runs the website fixtures through the page path the app uses", async () => {
    const { report, transport } = run(goldSteps());
    await report;

    const websiteIndex = fixtures.findIndex((f) => f.source.kind === "website");
    const content = transport.requests[websiteIndex]!.input[0]!.content;
    expect(content).toContain("<website_content>");
    expect(content).not.toMatch(/<(p|li|html)\b/);
  });

  // CLAUDE.md requires this: a looping bug must not spend without bound.
  it("stops with budget_exceeded once the run budget is spent", async () => {
    const { report, transport } = run(goldSteps(), { maxRunTokens: 12_000 });
    const result = await report;

    // 5,000 tokens per call: the third call passes 12,000, the fourth is refused.
    expect(transport.requests).toHaveLength(3);
    expect(result.stopped).toBe("budget_exceeded");
    expect(result.fixtures).toHaveLength(3);
    expect(result.passed).toBe(false);
    expect(reportToMarkdown(result)).toContain("stopped: budget_exceeded");
  });

  it("records a failed extraction and fails its checks", async () => {
    const invalid = completed({ businessName: "" }, usage);
    const [, ...rest] = goldSteps();
    const { report } = run([invalid, invalid, ...rest]);
    const result = await report;

    const first = result.fixtures[0]!;
    expect(first.error).toMatch(/^LlmOutputError: /);
    expect(first.checks.every((c) => !c.pass)).toBe(true);
    expect(
      result.summary.thresholds.find((t) => t.name === "schema")!.pass,
    ).toBe(false);
    expect(result.passed).toBe(false);
    expect(reportToMarkdown(result)).toContain(
      `**${first.id}**: extraction failed`,
    );
  });

  it("checks grounding against the trimmed text the model saw, not the whole page", async () => {
    const website = fixtures.find((f) => f.source.kind === "website")!;
    const filler = "<p>We love good service and calm mornings.</p>".repeat(
      1_000,
    );
    const longPage: BrandFixture = {
      ...website,
      sourceContent: website.sourceContent.replace(
        "</body>",
        `${filler}<p>Founded in 1987.</p></body>`,
      ),
    };
    const invented: BrandProfile = {
      ...website.goldProfile,
      facts: [...website.goldProfile.facts, "Founded in 1987"],
    };
    const { report, transport } = run([completed(invented, usage)], {
      fixtures: [longPage],
    });
    const result = await report;

    expect(transport.requests[0]!.input[0]!.content).not.toContain("1987");
    const grounding = result.fixtures[0]!.checks.find(
      (c) => c.check === "grounding",
    )!;
    expect(grounding.pass).toBe(false);
    expect(grounding.problems).toContain(
      'number 1987 is not in the source: "Founded in 1987"',
    );
  });

  it("validates description fixtures with the endpoint's input schema", async () => {
    const description = fixtures.find((f) => f.source.kind === "description")!;
    const tooLong: BrandFixture = {
      ...description,
      sourceContent: "a ".repeat(MAX_DESCRIPTION_CHARS),
    };
    const { report, transport } = run([], { fixtures: [tooLong] });
    const result = await report;

    expect(transport.requests).toHaveLength(0);
    expect(result.fixtures[0]!.error).toMatch(/ZodError/);
    expect(result.passed).toBe(false);
  });

  it("sends descriptions trimmed, as the endpoint does", () => {
    const description = fixtures.find((f) => f.source.kind === "description")!;
    expect(
      fixtureInput({ ...description, sourceContent: "  Hello there.\n\n" }),
    ).toEqual({ kind: "text", text: "Hello there." });
  });
});
