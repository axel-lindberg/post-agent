import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EnvValidationError, envSchema, parseEnv } from "./env";

const validEnv = {
  OPENAI_API_KEY: "sk-test-secret-value",
  OPENAI_MODEL: "test-model",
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
    expect(env.DATABASE_PATH).toBe("data/postpilot.db");
    expect(env.MAX_INPUT_TOKENS_PER_REQUEST).toBe(8_000);
  });

  it("coerces numeric strings", () => {
    const env = parseEnv({ ...validEnv, MAX_INPUT_TOKENS_PER_REQUEST: "1234" });
    expect(env.MAX_INPUT_TOKENS_PER_REQUEST).toBe(1234);
  });

  it("reports every missing required variable at once", () => {
    expect(problemsFor({})).toEqual([
      "OPENAI_API_KEY: required but not set",
      "OPENAI_MODEL: required but not set",
    ]);
  });

  it("treats empty strings as unset", () => {
    expect(problemsFor({ ...validEnv, OPENAI_API_KEY: "" })).toEqual([
      "OPENAI_API_KEY: required but not set",
    ]);
    expect(parseEnv({ ...validEnv, LOG_LEVEL: "" }).LOG_LEVEL).toBe("info");
    expect(parseEnv({ ...validEnv, DATABASE_PATH: "" }).DATABASE_PATH).toBe(
      "data/postpilot.db",
    );
  });

  it.each([
    ["OPENAI_API_KEY", "not-an-openai-key"],
    ["LOG_LEVEL", "verbose"],
    ["NODE_ENV", "staging"],
    ["MAX_INPUT_TOKENS_PER_REQUEST", "-5"],
    ["MAX_INPUT_TOKENS_PER_REQUEST", "1.5"],
    ["LLM_TIMEOUT_MS", "soon"],
  ])("rejects malformed %s=%s", (name, value) => {
    const problems = problemsFor({ ...validEnv, [name]: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(new RegExp(`^${name}: `));
  });

  it("never echoes variable values in the error", () => {
    // A malformed secret is the case that matters: a real key with a typo or
    // the wrong prefix must not end up in startup logs.
    const almostSecret = "pk-live-0123456789abcdef";
    let message = "";
    try {
      parseEnv({
        ...validEnv,
        OPENAI_API_KEY: almostSecret,
        LOG_LEVEL: "leaked-level-value",
      });
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toContain("OPENAI_API_KEY");
    expect(message).toContain("LOG_LEVEL");
    expect(message).not.toContain(almostSecret);
    expect(message).not.toContain("leaked-level-value");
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
    // EVAL_* variables are the eval runner's; evals/env.test.ts checks those.
    const appVars = Object.keys(exampleVars).filter(
      (name) => !name.startsWith("EVAL_"),
    );
    expect(appVars.sort()).toEqual(schemaVars.sort());
  });

  it("contains placeholder values that pass validation", () => {
    expect(() => parseEnv(exampleVars)).not.toThrow();
  });
});
