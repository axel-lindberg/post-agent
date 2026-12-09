import { describe, expect, it } from "vitest";
import {
  AppError,
  LlmOutputError,
  mapError,
  NotFoundError,
  PayloadTooLargeError,
  RateLimitError,
  toErrorResponse,
  UpstreamError,
  ValidationError,
} from "./errors";

const requestId = "req-12345678";

describe("mapError", () => {
  it.each([
    [new ValidationError("Bad input"), 400, "VALIDATION_ERROR"],
    [new NotFoundError("Post not found"), 404, "NOT_FOUND"],
    [new PayloadTooLargeError("Input too large"), 413, "PAYLOAD_TOO_LARGE"],
    [new RateLimitError("session", 60), 429, "RATE_LIMITED"],
    [new UpstreamError(), 502, "UPSTREAM_ERROR"],
    [new LlmOutputError(), 502, "LLM_OUTPUT_ERROR"],
  ] as const)("maps %o to %i %s", (error, status, code) => {
    const mapped = mapError(error, requestId);

    expect(mapped.status).toBe(status);
    expect(mapped.body.error.code).toBe(code);
    expect(mapped.body.error.message).toBe(error.message);
    expect(mapped.body.error.requestId).toBe(requestId);
    expect(mapped.headers["x-request-id"]).toBe(requestId);
  });

  it("includes field issues for validation errors", () => {
    const issues = [{ path: "channels", message: "Pick at least one" }];
    const mapped = mapError(
      new ValidationError("Bad input", issues),
      requestId,
    );

    expect(mapped.body.error.issues).toEqual(issues);
  });

  it("omits the issues key when there are none", () => {
    const mapped = mapError(new ValidationError("Bad input"), requestId);
    expect(mapped.body.error).not.toHaveProperty("issues");
  });

  it("adds scope, retryAfterSeconds and Retry-After for rate limits", () => {
    const mapped = mapError(new RateLimitError("ip", 720), requestId);

    expect(mapped.body.error).toMatchObject({
      code: "RATE_LIMITED",
      scope: "ip",
      retryAfterSeconds: 720,
      message: "Token budget exhausted. Try again in 12 min.",
    });
    expect(mapped.headers["retry-after"]).toBe("720");
  });

  it.each([
    [30, "30 s"],
    [60, "1 min"],
    [61, "2 min"],
    [3600, "1 h"],
    [5400, "2 h"],
  ])("formats a %i s retry as %s", (seconds, text) => {
    expect(new RateLimitError("global", seconds).message).toContain(text);
  });

  it.each([
    [12.4, 13],
    [0.2, 1],
    [0, 1],
    [-5, 1],
    [Number.NaN, 1],
  ])(
    "rounds retryAfterSeconds %d up to a valid Retry-After of %i (regression)",
    (input, expected) => {
      const mapped = mapError(new RateLimitError("session", input), requestId);

      expect(mapped.headers["retry-after"]).toBe(String(expected));
      expect(mapped.body.error.retryAfterSeconds).toBe(expected);
      expect(mapped.body.error.message).toBe(
        `Token budget exhausted. Try again in ${expected} s.`,
      );
    },
  );

  it("hides upstream detail kept in cause", () => {
    const cause = new Error("provider said: invalid key sk-live-abc");
    const mapped = mapError(new UpstreamError({ cause }), requestId);

    expect(JSON.stringify(mapped.body)).not.toContain("sk-live-abc");
  });

  it.each([
    ["an Error", new Error("SELECT * FROM users failed at db.internal")],
    ["a string", "boom"],
    ["null", null],
    ["an object", { prompt: "system prompt text" }],
  ])("maps %s to a generic 500 without leaking details", (_label, thrown) => {
    const mapped = mapError(thrown, requestId);

    expect(mapped.status).toBe(500);
    expect(mapped.body).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong on our side. Please try again.",
        requestId,
      },
    });
  });

  it("names subclasses after their class for logs", () => {
    const error = new LlmOutputError();
    expect(error.name).toBe("LlmOutputError");
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(Error);
  });
});

describe("toErrorResponse", () => {
  it("builds a JSON Response with status and headers", async () => {
    const response = toErrorResponse(
      new RateLimitError("session", 90),
      requestId,
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("retry-after")).toBe("90");
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect(await response.json()).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: "Token budget exhausted. Try again in 2 min.",
        requestId,
        scope: "session",
        retryAfterSeconds: 90,
      },
    });
  });
});
