import { z } from "zod";
import { envSchema } from "@/lib/env";

const positiveInt = z.coerce.number().int().positive();
const price = z.coerce.number().nonnegative();

/**
 * The app's env plus the eval-only variables, so a run fails fast on a
 * missing key or model, with the same rules as the app.
 */
export const evalEnvSchema = envSchema
  .extend({
    // Stops the run (non-zero exit) once its total tokens pass this.
    EVAL_MAX_TOKENS_PER_RUN: positiveInt.default(100_000),
    // Optional USD prices per million tokens, for the report's cost estimate.
    // Not hardcoded: prices change, and the model is configurable.
    EVAL_INPUT_USD_PER_MTOK: price.optional(),
    EVAL_OUTPUT_USD_PER_MTOK: price.optional(),
  })
  .refine(
    (env) =>
      (env.EVAL_INPUT_USD_PER_MTOK === undefined) ===
      (env.EVAL_OUTPUT_USD_PER_MTOK === undefined),
    {
      message:
        "set both EVAL_INPUT_USD_PER_MTOK and EVAL_OUTPUT_USD_PER_MTOK, or neither",
      path: ["EVAL_INPUT_USD_PER_MTOK"],
    },
  );

export type EvalEnv = z.infer<typeof evalEnvSchema>;

export function parseEvalEnv(
  source: Record<string, string | undefined>,
): EvalEnv {
  // As in the app: `FOO=` means unset.
  const normalized = Object.fromEntries(
    Object.entries(source).filter(
      ([, value]) => value !== undefined && value !== "",
    ),
  );
  const result = evalEnvSchema.safeParse(normalized);
  if (result.success) return result.data;
  // Names and problems only: values may be secrets.
  const problems = result.error.issues.map(
    (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
  );
  throw new Error(`Invalid eval environment:\n${problems.join("\n")}`);
}
