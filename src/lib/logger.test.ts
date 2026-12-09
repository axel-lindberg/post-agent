import { describe, expect, it } from "vitest";
import { createLogger, resolveLogLevel, type LogLevel } from "./logger";

function captureLogger(level: LogLevel = "debug") {
  const lines: { level: LogLevel; entry: Record<string, unknown> }[] = [];
  const logger = createLogger({
    level,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    write: (line, entryLevel) =>
      lines.push({ level: entryLevel, entry: JSON.parse(line) }),
  });
  return { logger, lines };
}

describe("createLogger", () => {
  it("writes one JSON object per entry", () => {
    const { logger, lines } = captureLogger();
    logger.info("llm.call", { feature: "calendar", inputTokens: 120 });

    expect(lines).toEqual([
      {
        level: "info",
        entry: {
          time: "2026-01-01T00:00:00.000Z",
          level: "info",
          msg: "llm.call",
          feature: "calendar",
          inputTokens: 120,
        },
      },
    ]);
  });

  it("drops entries below the configured level", () => {
    const { logger, lines } = captureLogger("warn");
    logger.debug("a");
    logger.info("b");
    logger.warn("c");
    logger.error("d");

    expect(lines.map((line) => line.entry.msg)).toEqual(["c", "d"]);
  });

  it("adds child bindings such as requestId to every entry", () => {
    const { logger, lines } = captureLogger();
    const requestLogger = logger.child({ requestId: "req-1" });
    requestLogger.child({ feature: "brand" }).info("done");

    expect(lines[0]?.entry).toMatchObject({
      requestId: "req-1",
      feature: "brand",
    });
  });

  it("redacts sensitive keys at any depth", () => {
    const { logger, lines } = captureLogger();
    logger.info("request", {
      apiKey: "sk-1",
      headers: { authorization: "Bearer x", cookie: "sid=abc", accept: "*/*" },
      upstash: { token: "t" },
      SESSION_SECRET: "s",
    });

    expect(lines[0]?.entry).toMatchObject({
      apiKey: "[REDACTED]",
      headers: {
        authorization: "[REDACTED]",
        cookie: "[REDACTED]",
        accept: "*/*",
      },
      upstash: { token: "[REDACTED]" },
      SESSION_SECRET: "[REDACTED]",
    });
  });

  it("keeps token usage metrics visible (regression: 'token' substring)", () => {
    const { logger, lines } = captureLogger();
    logger.info("llm.call", {
      inputTokens: 1,
      outputTokens: 2,
      maxTokens: 3,
      remainingTokens: 4,
      accessToken: "secret",
      "set-cookie": "sid=1",
    });

    expect(lines[0]?.entry).toMatchObject({
      inputTokens: 1,
      outputTokens: 2,
      maxTokens: 3,
      remainingTokens: 4,
      accessToken: "[REDACTED]",
      "set-cookie": "[REDACTED]",
    });
  });

  it("serializes errors including their cause", () => {
    const { logger, lines } = captureLogger();
    const cause = new Error("socket hang up");
    logger.error("llm.failed", { err: new Error("upstream", { cause }) });

    expect(lines[0]?.entry.err).toMatchObject({
      name: "Error",
      message: "upstream",
      cause: { message: "socket hang up" },
    });
  });

  it("truncates deeply nested values", () => {
    const { logger, lines } = captureLogger();
    logger.info("deep", { a: { b: { c: { d: { e: { f: 1 } } } } } });

    expect(JSON.stringify(lines[0]?.entry)).toContain("[Truncated]");
  });
});

describe("createLogger robustness (regressions)", () => {
  it("survives an error whose cause chain loops back on itself", () => {
    const { logger, lines } = captureLogger();
    const error = new Error("self");
    error.cause = error;
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;

    expect(() => logger.error("fail", { error, a })).not.toThrow();
    expect(lines[0]?.entry).toMatchObject({
      error: { message: "self", cause: "[Circular]" },
      a: { message: "a", cause: { message: "b", cause: "[Circular]" } },
    });
  });

  it("marks circular objects but logs shared references in full", () => {
    const { logger, lines } = captureLogger();
    const shared = { id: 1 };
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    logger.info("refs", { first: shared, second: shared, loop });

    expect(lines[0]?.entry).toMatchObject({
      first: { id: 1 },
      second: { id: 1 },
      loop: { name: "loop", self: "[Circular]" },
    });
  });

  it("converts BigInt, Date, Map and Set instead of throwing or emptying", () => {
    const { logger, lines } = captureLogger();
    logger.info("types", {
      id: 10n,
      resetAt: new Date("2026-02-03T04:05:06.000Z"),
      bad: new Date("nope"),
      scopes: new Map([["session", { remaining: 5, token: "t" }]]),
      tags: new Set(["a", "b"]),
    });

    expect(lines[0]?.entry).toMatchObject({
      id: "10",
      resetAt: "2026-02-03T04:05:06.000Z",
      bad: "Invalid Date",
      scopes: { session: { remaining: 5, token: "[REDACTED]" } },
      tags: ["a", "b"],
    });
  });

  it("never throws even if serialization fails", () => {
    const { logger, lines } = captureLogger();
    // An own toJSON survives sanitize (functions are copied as-is), so
    // JSON.stringify calls it and throws; the logger must fall back.
    const hostile = {
      toJSON() {
        throw new Error("nope");
      },
    };

    expect(() => logger.info("x", { hostile })).not.toThrow();
    expect(lines[0]?.entry).toEqual({
      time: "2026-01-01T00:00:00.000Z",
      level: "info",
      msg: "x",
      logSerializationError: "nope",
    });
  });

  it("does not let fields override time, level or msg", () => {
    const { logger, lines } = captureLogger();
    logger.error("llm.call.failed", {
      level: "debug",
      msg: "spoofed",
      time: "1999-01-01",
    });

    expect(lines[0]?.entry).toMatchObject({
      level: "error",
      msg: "llm.call.failed",
      time: "2026-01-01T00:00:00.000Z",
    });
  });

  it("redacts sid and passwords inside connection strings", () => {
    const { logger, lines } = captureLogger();
    logger.error("db.connect.failed", {
      sid: "signed-session-value",
      databaseUrl: "postgresql://app:hunter2@db.internal:5432/postpilot",
      detail: "connect to redis://default:s3cret@cache:6379 failed",
      plainUrl: "https://example.com/path",
    });

    const entry = lines[0]?.entry;
    expect(entry).toMatchObject({
      sid: "[REDACTED]",
      databaseUrl: "postgresql://app:[REDACTED]@db.internal:5432/postpilot",
      detail: "connect to redis://default:[REDACTED]@cache:6379 failed",
      plainUrl: "https://example.com/path",
    });
    expect(JSON.stringify(entry)).not.toMatch(/hunter2|s3cret/);
  });
});

describe("resolveLogLevel", () => {
  it.each([
    ["debug", "debug"],
    ["error", "error"],
    [undefined, "info"],
    ["verbose", "info"],
  ] as const)("resolves %s to %s", (raw, expected) => {
    expect(resolveLogLevel(raw)).toBe(expected);
  });
});
