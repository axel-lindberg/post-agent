import "server-only";
import { z } from "zod";

const positiveInt = z.coerce.number().int().positive();

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),

  OPENAI_API_KEY: z.string().min(1),
  OPENAI_MODEL: z.string().min(1),
  LLM_TIMEOUT_MS: positiveInt.default(30_000),

  UPSTASH_REDIS_REST_URL: z.url({ protocol: /^https$/ }),
  UPSTASH_REDIS_REST_TOKEN: z.string().min(1),

  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),

  // Signs the anonymous `sid` cookie. 32+ chars so it can't be brute-forced.
  SESSION_SECRET: z.string().min(32),

  RATE_LIMIT_SESSION_TOKENS_PER_HOUR: positiveInt.default(50_000),
  RATE_LIMIT_IP_TOKENS_PER_HOUR: positiveInt.default(150_000),
  RATE_LIMIT_GLOBAL_TOKENS_PER_DAY: positiveInt.default(2_000_000),
  MAX_INPUT_TOKENS_PER_REQUEST: positiveInt.default(8_000),
});

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  override readonly name = "EnvValidationError";

  constructor(readonly problems: readonly string[]) {
    super(
      `Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
  }
}

type EnvSource = Record<string, string | undefined>;

/**
 * Validates an env source. Pure: does not read `process.env` or cache.
 * Error messages name the variable and the problem but never echo the value,
 * because the value may be a secret.
 */
export function parseEnv(source: EnvSource): Env {
  // `FOO=` in a .env file yields "", which should mean "unset" (so defaults apply
  // and required vars are reported as missing rather than as malformed).
  const normalized = Object.fromEntries(
    Object.entries(source).filter(
      ([, value]) => value !== undefined && value !== "",
    ),
  );

  const result = envSchema.safeParse(normalized);
  if (result.success) return result.data;

  const problems = result.error.issues.map((issue) => {
    const name = issue.path.join(".");
    const isMissing =
      issue.code === "invalid_type" && normalized[name] === undefined;
    return isMissing
      ? `${name}: required but not set`
      : `${name}: ${issue.message}`;
  });
  throw new EnvValidationError(problems);
}

let cachedEnv: Env | undefined;

/** Validated env for server code. Throws `EnvValidationError` on the first call if invalid. */
export function getEnv(): Env {
  cachedEnv ??= parseEnv(process.env);
  return cachedEnv;
}
