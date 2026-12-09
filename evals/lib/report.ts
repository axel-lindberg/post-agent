import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvalReport } from "../runner";

const percent = (rate: number | null) =>
  rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
const count = (n: number) => n.toLocaleString("en-US");

export function reportToMarkdown(report: EvalReport): string {
  const { summary } = report;
  const lines = [
    `# Brand extraction eval: ${report.promptVersion}${report.smoke ? " (smoke)" : ""}`,
    "",
    `- **Result:** ${report.passed ? "PASS" : "FAIL"}${report.stopped ? ` (stopped: ${report.stopped})` : ""}`,
    `- **Model:** \`${report.model}\``,
    `- **Started:** ${report.startedAt}`,
    `- **Fixtures:** ${report.fixtures.length} of ${report.fixturesTotal} run`,
    `- **Tokens:** ${count(summary.usage.totalTokens)} (${count(summary.usage.inputTokens)} in, ${count(summary.usage.outputTokens)} out; run budget ${count(summary.usage.maxRunTokens)})`,
    `- **Cost estimate:** ${summary.costUsd === null ? "n/a (set EVAL_INPUT_USD_PER_MTOK and EVAL_OUTPUT_USD_PER_MTOK)" : `$${summary.costUsd.toFixed(4)}`}`,
    `- **Latency per extraction:** p50 ${summary.latencyMs.p50 ?? "n/a"} ms, p95 ${summary.latencyMs.p95 ?? "n/a"} ms`,
    "",
    "## Thresholds",
    "",
    "| Threshold | Required | Actual | Result |",
    "| --- | --- | --- | --- |",
    ...summary.thresholds.map(
      (t) =>
        `| ${t.name} | ${percent(t.required)} | ${percent(t.actual)} | ${t.pass ? "pass" : "**FAIL**"} |`,
    ),
    "",
    "## Checks",
    "",
    "| Check | Passed | Rate |",
    "| --- | --- | --- |",
    ...Object.entries(summary.checks).map(
      ([name, s]) =>
        `| ${name} | ${s.passed}/${s.total} | ${percent(s.rate)} |`,
    ),
    `| **all** | ${summary.allChecks.passed}/${summary.allChecks.total} | ${percent(summary.allChecks.rate)} |`,
    "",
    "## Fixtures",
    "",
    "| Fixture | Source | Checks | Tokens | Latency |",
    "| --- | --- | --- | --- | --- |",
    ...report.fixtures.map((f) => {
      const passed = f.checks.filter((c) => c.pass).length;
      const tokens = f.usage.inputTokens + f.usage.outputTokens;
      return `| ${f.id} | ${f.sourceKind}, ${f.sourceLanguage} | ${passed}/${f.checks.length} | ${count(tokens)} | ${f.latencyMs} ms |`;
    }),
  ];

  const failures = report.fixtures.flatMap((f) =>
    f.error
      ? [`- **${f.id}**: extraction failed: ${f.error}`]
      : f.checks
          .filter((c) => !c.pass)
          .flatMap((c) =>
            c.problems.map((p) => `- **${f.id}** / ${c.check}: ${p}`),
          ),
  );
  if (failures.length > 0) {
    lines.push("", "## Failures", "", ...failures);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Writes `<date>-<promptVersion>.json` and `.md`. Smoke runs go to a
 * git-ignored subfolder: only full runs are committed as baselines.
 * An existing report is never overwritten: a second run on the same day gets
 * the start time in its name, so a failed run can't replace a committed
 * baseline.
 */
export async function writeReport(
  report: EvalReport,
  resultsDir: string,
): Promise<{ json: string; markdown: string }> {
  const dir = report.smoke ? path.join(resultsDir, "smoke") : resultsDir;
  await mkdir(dir, { recursive: true });
  const date = report.startedAt.slice(0, 10);
  const time = report.startedAt.slice(11, 19).replaceAll(":", "");
  const names = [
    `${date}-${report.promptVersion}`,
    `${date}-${time}-${report.promptVersion}`,
  ];

  for (const name of names) {
    const base = path.join(dir, name);
    const paths = { json: `${base}.json`, markdown: `${base}.md` };
    try {
      // "wx" fails if the file exists, so the check and the write can't race.
      await writeFile(paths.json, `${JSON.stringify(report, null, 2)}\n`, {
        flag: "wx",
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    await writeFile(paths.markdown, reportToMarkdown(report), { flag: "wx" });
    return paths;
  }
  throw new Error(
    `Eval reports for ${names.join(" and ")} already exist in ${dir}`,
  );
}
