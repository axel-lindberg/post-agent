/**
 * Eval runner CLI: `pnpm eval` (every fixture) and `pnpm eval:smoke` (the
 * subset CI runs). Calls the real model. Exit codes: 0 thresholds met,
 * 1 a threshold missed, 2 run budget exceeded, 3 configuration or crash.
 */
import { fileURLToPath } from "node:url";
import { createOpenAiTransport } from "@/lib/llm/openai-transport";
import { createLogger } from "@/lib/logger";
import { parseEvalEnv, type EvalEnv } from "./env";
import { loadBrandFixtures } from "./fixtures/load";
import { writeReport } from "./lib/report";
import { runBrandEval, type TokenPrices } from "./runner";

const RESULTS_DIR = fileURLToPath(new URL("./results/", import.meta.url));

async function main(): Promise<number> {
  const smoke = process.argv.includes("--smoke");

  let env: EvalEnv;
  try {
    env = parseEvalEnv(process.env);
  } catch (error) {
    console.error((error as Error).message);
    return 3;
  }

  const fixtures = (await loadBrandFixtures()).filter(
    (fixture) => !smoke || fixture.smoke,
  );
  console.log(
    `brand eval${smoke ? " (smoke)" : ""}: ${fixtures.length} fixtures, model ${env.OPENAI_MODEL}, budget ${env.EVAL_MAX_TOKENS_PER_RUN} tokens`,
  );

  const report = await runBrandEval({
    fixtures,
    transport: createOpenAiTransport({ apiKey: env.OPENAI_API_KEY }),
    model: env.OPENAI_MODEL,
    maxRunTokens: env.EVAL_MAX_TOKENS_PER_RUN,
    timeoutMs: env.LLM_TIMEOUT_MS,
    maxInputTokens: env.MAX_INPUT_TOKENS_PER_REQUEST,
    smoke,
    // Warnings only (retries, repairs, failures); per-call detail is in the report.
    logger: createLogger({ level: "warn" }),
    prices: pricesFrom(env),
    onFixtureDone: (result) => {
      const passed = result.checks.filter((check) => check.pass).length;
      const error = result.error ? `, error: ${result.error}` : "";
      console.log(
        `  ${result.id}: ${passed}/${result.checks.length} checks, ${result.latencyMs} ms${error}`,
      );
    },
  });

  const paths = await writeReport(report, RESULTS_DIR);
  const { summary } = report;
  console.log(
    `\n${report.passed ? "PASS" : "FAIL"}: ${summary.allChecks.passed}/${summary.allChecks.total} checks, ${summary.usage.totalTokens} tokens`,
  );
  for (const t of summary.thresholds) {
    const actual =
      t.actual === null ? "n/a" : `${(t.actual * 100).toFixed(1)}%`;
    console.log(
      `  ${t.pass ? "ok  " : "FAIL"} ${t.name}: ${actual} (needs ${t.required * 100}%)`,
    );
  }
  console.log(`Report: ${paths.markdown}`);

  if (report.stopped === "budget_exceeded") {
    console.error(
      `Stopped: the run budget of ${env.EVAL_MAX_TOKENS_PER_RUN} tokens was exceeded after ${report.fixtures.length} of ${report.fixturesTotal} fixtures.`,
    );
    return 2;
  }
  return report.passed ? 0 : 1;
}

function pricesFrom(env: EvalEnv): TokenPrices | null {
  if (
    env.EVAL_INPUT_USD_PER_MTOK === undefined ||
    env.EVAL_OUTPUT_USD_PER_MTOK === undefined
  ) {
    return null;
  }
  return {
    inputUsdPerMTok: env.EVAL_INPUT_USD_PER_MTOK,
    outputUsdPerMTok: env.EVAL_OUTPUT_USD_PER_MTOK,
  };
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error);
    process.exitCode = 3;
  },
);
