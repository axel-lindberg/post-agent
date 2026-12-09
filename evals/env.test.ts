import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { evalEnvSchema, parseEvalEnv } from "./env";

const base = { OPENAI_API_KEY: "sk-test-123", OPENAI_MODEL: "test-model" };

describe("parseEvalEnv", () => {
  it("defaults the run budget and leaves prices unset", () => {
    const env = parseEvalEnv(base);
    expect(env.EVAL_MAX_TOKENS_PER_RUN).toBe(100_000);
    expect(env.EVAL_INPUT_USD_PER_MTOK).toBeUndefined();
  });

  it("rejects only one of the two prices", () => {
    expect(() =>
      parseEvalEnv({ ...base, EVAL_INPUT_USD_PER_MTOK: "1.5" }),
    ).toThrow(/set both/);
  });

  it("names the problem without echoing the secret", () => {
    const error = (() => {
      try {
        parseEvalEnv({
          ...base,
          OPENAI_API_KEY: "not-a-key-secret",
          EVAL_MAX_TOKENS_PER_RUN: "-5",
        });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toContain("EVAL_MAX_TOKENS_PER_RUN");
    expect(error?.message).not.toContain("not-a-key-secret");
  });
});

describe(".env.example", () => {
  it("documents every eval variable, with values that pass validation", async () => {
    const example = await readFile(
      new URL("../.env.example", import.meta.url),
      "utf8",
    );
    const vars = Object.fromEntries(
      example
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("EVAL_"))
        .map((line) => line.split("=", 2) as [string, string]),
    );
    const evalVars = Object.keys(evalEnvSchema.shape).filter((name) =>
      name.startsWith("EVAL_"),
    );

    expect(Object.keys(vars).sort()).toEqual(evalVars.sort());
    expect(() => parseEvalEnv({ ...base, ...vars })).not.toThrow();
  });
});
