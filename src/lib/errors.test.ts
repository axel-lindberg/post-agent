import { describe, expect, it } from "vitest";
import {
  AppError,
  LlmOutputError,
  mapError,
  NotFoundError,
  PayloadTooLargeError,
  SourceUnreadableError,
  toErrorResponse,
  UnsupportedMediaTypeError,
  UpstreamError,
  ValidationError,
} from "./errors";

const requestId = "req-12345678";

describe("mapError", () => {
  it.each([
    [new ValidationError("Bad input"), 400, "VALIDATION_ERROR"],
    [new NotFoundError("Post not found"), 404, "NOT_FOUND"],
    [new PayloadTooLargeError("Input too large"), 413, "PAYLOAD_TOO_LARGE"],
    [new UnsupportedMediaTypeError("Send JSON"), 415, "UNSUPPORTED_MEDIA_TYPE"],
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

  it("hides upstream detail kept in cause", () => {
    const cause = new Error("provider said: invalid key sk-live-abc");
    const mapped = mapError(new UpstreamError({ cause }), requestId);

    expect(JSON.stringify(mapped.body)).not.toContain("sk-live-abc");
  });

  it("maps an unreadable source to 422 without the fetch reason", () => {
    const cause = new Error("blocked_address: 10.0.0.5");
    const mapped = mapError(new SourceUnreadableError({ cause }), requestId);

    expect(mapped.status).toBe(422);
    expect(mapped.body.error.code).toBe("SOURCE_UNREADABLE");
    expect(JSON.stringify(mapped.body)).not.toContain("10.0.0.5");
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
      new ValidationError("Bad input", [
        { path: "description", message: "Required" },
      ]),
      requestId,
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect(await response.json()).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "Bad input",
        requestId,
        issues: [{ path: "description", message: "Required" }],
      },
    });
  });
});
