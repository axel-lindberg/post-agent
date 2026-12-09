import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EnvValidationError, envSchema, parseEnv } from "./env";

const validEnv = {
  OPENAI_API_KEY: "sk-test-secret-value",
  OPENAI_MODEL: "test-model",
  UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
  UPSTASH_REDIS_REST_TOKEN: "redis-token",
  DATABASE_URL: "postgresql://user:pw@localhost:5432/postpilot",
  SESSION_SECRET: "x".repeat(32),
};

function problemsFor(source: Record<string, string | undefined>): string[] {
  try {
    parseEnv(source);
  } catch (error) {
    if (error instanceof EnvValidationError) return [...error.problems];
    throw error;
  }
  throw new Error("expected parseEnv to throw");
}

describe("parseEnv", () => {
  it("accepts a valid env and applies defaults", () => {
    const env = parseEnv(validEnv);

    expect(env.OPENAI_MODEL).toBe("test-model");
    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.LLM_TIMEOUT_MS).toBe(30_000);
    expect(env.RATE_LIMIT_SESSION_TOKENS_PER_HOUR).toBe(50_000);
    expect(env.RATE_LIMIT_IP_TOKENS_PER_HOUR).toBe(150_000);
    expect(env.RATE_LIMIT_GLOBAL_TOKENS_PER_DAY).toBe(2_000_000);
    expect(env.MAX_INPUT_TOKENS_PER_REQUEST).toBe(8_000);
  });

  it("coerces numeric strings", () => {
    const env = parseEnv({
      ...validEnv,
      RATE_LIMIT_SESSION_TOKENS_PER_HOUR: "1234",
    });
    expect(env.RATE_LIMIT_SESSION_TOKENS_PER_HOUR).toBe(1234);
  });

  it("reports every missing required variable at once", () => {
    expect(problemsFor({})).toEqual([
      "OPENAI_API_KEY: required but not set",
      "OPENAI_MODEL: required but not set",
      "UPSTASH_REDIS_REST_URL: required but not set",
      "UPSTASH_REDIS_REST_TOKEN: required but not set",
      "DATABASE_URL: required but not set",
      "SESSION_SECRET: required but not set",
    ]);
  });

  it("treats empty strings as unset", () => {
    expect(problemsFor({ ...validEnv, OPENAI_API_KEY: "" })).toEqual([
      "OPENAI_API_KEY: required but not set",
    ]);
    expect(parseEnv({ ...validEnv, LOG_LEVEL: "" }).LOG_LEVEL).toBe("info");
  });

  it.each([
    ["UPSTASH_REDIS_REST_URL", "not a url"],
    ["UPSTASH_REDIS_REST_URL", "http://insecure.upstash.io"],
    ["DATABASE_URL", "mysql://user:pw@localhost/db"],
    ["SESSION_SECRET", "too-short"],
    ["LOG_LEVEL", "verbose"],
    ["NODE_ENV", "staging"],
    ["RATE_LIMIT_GLOBAL_TOKENS_PER_DAY", "-5"],
    ["MAX_INPUT_TOKENS_PER_REQUEST", "1.5"],
    ["LLM_TIMEOUT_MS", "soon"],
  ])("rejects malformed %s=%s", (name, value) => {
    const problems = problemsFor({ ...validEnv, [name]: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(new RegExp(`^${name}: `));
  });

  it("never echoes variable values in the error", () => {
    const secret = "postgres-secret-pw";
    let message = "";
    try {
      parseEnv({
        ...validEnv,
        DATABASE_URL: `mysql://admin:${secret}@db.internal/app`,
        SESSION_SECRET: "short-secret",
      });
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toContain("DATABASE_URL");
    expect(message).not.toContain(secret);
    expect(message).not.toContain("short-secret");
  });
});

describe(".env.example", () => {
  const example = readFileSync(
    new URL("../../.env.example", import.meta.url),
    "utf8",
  );
  const exampleVars = Object.fromEntries(
    example
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );

  it("documents every variable in the schema", () => {
    // NODE_ENV is set by Next.js/Node tooling, not by the developer.
    const schemaVars = Object.keys(envSchema.shape).filter(
      (name) => name !== "NODE_ENV",
    );
    expect(Object.keys(exampleVars).sort()).toEqual(schemaVars.sort());
  });

  it("contains placeholder values that pass validation", () => {
    expect(() => parseEnv(exampleVars)).not.toThrow();
  });
});
