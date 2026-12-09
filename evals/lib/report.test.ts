import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalReport } from "../runner";
import { writeReport } from "./report";

const report = (overrides: Partial<EvalReport> = {}): EvalReport =>
  ({
    suite: "brand",
    promptVersion: "brand@1",
    model: "test-model",
    smoke: false,
    startedAt: "2026-12-09T14:05:09.000Z",
    fixturesTotal: 0,
    stopped: null,
    fixtures: [],
    summary: {
      checks: {},
      allChecks: { passed: 0, total: 0, rate: null },
      thresholds: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        maxRunTokens: 1,
      },
      costUsd: null,
      latencyMs: { p50: null, p95: null },
    },
    passed: true,
    ...overrides,
  }) as EvalReport;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "eval-report-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("writeReport", () => {
  it("names a full run by date and prompt version", async () => {
    const paths = await writeReport(report(), dir);

    expect(path.basename(paths.json)).toBe("2026-12-09-brand@1.json");
    expect(path.basename(paths.markdown)).toBe("2026-12-09-brand@1.md");
  });

  it("never overwrites a committed baseline from the same day", async () => {
    const baseline = path.join(dir, "2026-12-09-brand@1.json");
    await writeFile(baseline, "baseline");

    const paths = await writeReport(report({ passed: false }), dir);

    expect(await readFile(baseline, "utf8")).toBe("baseline");
    expect(path.basename(paths.json)).toBe("2026-12-09-140509-brand@1.json");
    expect(JSON.parse(await readFile(paths.json, "utf8")).passed).toBe(false);
  });

  it("puts smoke runs in the git-ignored subfolder", async () => {
    await writeReport(report({ smoke: true }), dir);

    expect(await readdir(path.join(dir, "smoke"))).toEqual([
      "2026-12-09-brand@1.json",
      "2026-12-09-brand@1.md",
    ]);
  });
});
