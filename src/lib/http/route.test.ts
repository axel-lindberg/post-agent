import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LlmOutputError, ValidationError } from "@/lib/errors";
import { createLogger, type LogLevel } from "@/lib/logger";
import { createRoute, type RequestContext } from "./route";

function setup() {
  const lines: { level: LogLevel; entry: Record<string, unknown> }[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line, level) => lines.push({ level, entry: JSON.parse(line) }),
  });
  let clock = 1_000;
  const route = createRoute({
    logger,
    // Each call advances 25 ms, so a request measures exactly 25 ms.
    now: () => (clock += 25) - 25,
  });
  const entries = (msg: string) =>
    lines.filter((line) => line.entry.msg === msg);
  return { route, lines, entries };
}

function post(body: string, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/brand?debug=1", {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });
}

const brandSchema = z.object({
  description: z.string().min(1),
  language: z.enum(["sv", "en"]),
});

describe("route", () => {
  it("passes the validated body to the handler and returns its data as JSON", async () => {
    const { route } = setup();
    const handler = route(
      { feature: "brand", body: brandSchema },
      async ({ body }) => ({ received: body.description, lang: body.language }),
    );

    const response = await handler(
      post(JSON.stringify({ description: "Bakery", language: "sv", x: 1 })),
    );

    expect(response.status).toBe(200);
    // Zod strips unknown keys, so `x` never reaches the handler.
    expect(await response.json()).toEqual({ received: "Bakery", lang: "sv" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBeTruthy();
  });

  it("passes a handler-returned Response through, adding standard headers", async () => {
    const { route } = setup();
    const handler = route({ feature: "posts" }, async () =>
      Response.json(
        { id: 7 },
        { status: 201, headers: { "cache-control": "private" } },
      ),
    );

    const response = await handler(
      new Request("http://localhost/api/posts", {
        headers: { "x-request-id": "client-req-0001" },
      }),
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: 7 });
    expect(response.headers.get("x-request-id")).toBe("client-req-0001");
    // A handler's own cache policy wins over the default.
    expect(response.headers.get("cache-control")).toBe("private");
  });

  it("returns 400 with field issues when the body fails the schema", async () => {
    const { route } = setup();
    let called = false;
    const handler = route({ feature: "brand", body: brandSchema }, async () => {
      called = true;
      return {};
    });

    const response = await handler(
      post(JSON.stringify({ description: "", language: "de" })),
    );
    const body = await response.json();

    expect(called).toBe(false);
    expect(response.status).toBe(400);
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.issues.map((i: { path: string }) => i.path)).toEqual([
      "description",
      "language",
    ]);
    expect(body.error.requestId).toBe(response.headers.get("x-request-id"));
  });

  it.each([
    {
      label: "invalid JSON",
      request: () => post("{nope"),
      status: 400,
      code: "VALIDATION_ERROR",
    },
    {
      label: "wrong content type",
      request: () => post("{}", { "content-type": "text/plain" }),
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
    },
    {
      label: "oversized body",
      request: () =>
        post(JSON.stringify({ description: "x".repeat(2000), language: "en" })),
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
    },
  ])("maps $label to $status", async ({ request, status, code }) => {
    const { route } = setup();
    const handler = route(
      { feature: "brand", body: brandSchema, maxBodyBytes: 1024 },
      async () => ({}),
    );

    const response = await handler(request());

    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(code);
  });

  it("validates route params and treats malformed ones as 404", async () => {
    const { route } = setup();
    const handler = route(
      { feature: "posts", params: z.object({ id: z.coerce.number().int() }) },
      async ({ params }) => ({ id: params.id }),
    );
    const request = () => new Request("http://localhost/api/posts/x");

    const ok = await handler(request(), {
      params: Promise.resolve({ id: "42" }),
    });
    const bad = await handler(request(), {
      params: Promise.resolve({ id: "abc" }),
    });

    expect(await ok.json()).toEqual({ id: 42 });
    expect(bad.status).toBe(404);
    expect((await bad.json()).error.code).toBe("NOT_FOUND");
  });

  it("maps expected errors and logs them as warnings without a stack", async () => {
    const { route, entries } = setup();
    const handler = route({ feature: "posts" }, async () => {
      throw new ValidationError("Post is already published.");
    });

    const response = await handler(new Request("http://localhost/api/posts"));

    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toBe(
      "Post is already published.",
    );
    const [rejected] = entries("request.rejected");
    expect(rejected?.level).toBe("warn");
    expect(rejected?.entry).toMatchObject({
      code: "VALIDATION_ERROR",
      status: 400,
    });
    expect(rejected?.entry).not.toHaveProperty("err");
  });

  it("turns unexpected errors into a generic 500 and logs the cause", async () => {
    const { route, entries } = setup();
    const handler = route({ feature: "calendar" }, async () => {
      throw new TypeError(
        "Cannot read properties of undefined (reading 'posts')",
      );
    });

    const response = await handler(
      new Request("http://localhost/api/calendar"),
    );
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(JSON.stringify(body)).not.toContain("Cannot read properties");
    const [failed] = entries("request.failed");
    expect(failed?.level).toBe("error");
    expect(failed?.entry).toMatchObject({
      requestId: body.error.requestId,
      feature: "calendar",
      err: { name: "TypeError" },
    });
  });

  it("logs 5xx AppErrors with their cause", async () => {
    const { route, entries } = setup();
    const handler = route({ feature: "calendar" }, async () => {
      throw new LlmOutputError({ cause: new Error("schema mismatch twice") });
    });

    const response = await handler(
      new Request("http://localhost/api/calendar"),
    );

    expect(response.status).toBe(502);
    expect(entries("request.failed")[0]?.entry).toMatchObject({
      err: { cause: { message: "schema mismatch twice" } },
    });
  });

  it("writes one completion line with status, duration and size, but never the body", async () => {
    const { route, entries, lines } = setup();
    const handler = route(
      { feature: "brand", body: brandSchema },
      async ({ ctx }) => {
        ctx.logger.info("brand.extracted");
        return { ok: true };
      },
    );
    const secretText = "Our secret recipe uses cardamom";

    const json = JSON.stringify({ description: secretText, language: "en" });
    const response = await handler(post(json));

    const completed = entries("request.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]?.entry).toEqual({
      time: expect.any(String),
      level: "info",
      msg: "request.completed",
      requestId: response.headers.get("x-request-id"),
      feature: "brand",
      method: "POST",
      // No query string: it can carry user data.
      path: "/api/brand",
      status: 200,
      durationMs: 25,
      bodyBytes: new TextEncoder().encode(json).byteLength,
    });
    // The handler's own logs carry the same requestId and feature.
    expect(entries("brand.extracted")[0]?.entry).toMatchObject({
      requestId: response.headers.get("x-request-id"),
      feature: "brand",
    });
    expect(JSON.stringify(lines)).not.toContain(secretText);
  });

  it("logs completion for failed requests too", async () => {
    const { route, entries } = setup();
    const handler = route(
      { feature: "brand", body: brandSchema },
      async () => ({}),
    );

    await handler(post("{nope"));

    expect(entries("request.completed")[0]?.entry).toMatchObject({
      status: 400,
    });
  });

  it("returns the standard error shape when the handler's Response can't be rebuilt (regression)", async () => {
    const { route, entries } = setup();
    // Response.error() has status 0, which `new Response()` rejects.
    const handler = route({ feature: "posts" }, async () => Response.error());

    const response = await handler(new Request("http://localhost/api/posts"));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(response.headers.get("x-request-id")).toBe(body.error.requestId);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(entries("request.failed")).toHaveLength(1);
    expect(entries("request.completed")[0]?.entry).toMatchObject({
      status: 500,
    });
  });

  it("logs a client disconnect as aborted (499), not as a server failure (regression)", async () => {
    const { route, entries } = setup();
    const controller = new AbortController();
    const handler = route({ feature: "calendar" }, async ({ ctx }) => {
      // Simulate an LLM call that is cancelled when the client leaves.
      controller.abort();
      ctx.signal.throwIfAborted();
      return {};
    });

    const response = await handler(
      new Request("http://localhost/api/calendar", {
        signal: controller.signal,
      }),
    );

    expect(response.status).toBe(499);
    expect(entries("request.failed")).toHaveLength(0);
    expect(entries("request.aborted")[0]?.level).toBe("warn");
    expect(entries("request.completed")[0]?.entry).toMatchObject({
      status: 499,
    });
  });

  it("still treats non-client aborts (e.g. our own timeout) as failures", async () => {
    const { route, entries } = setup();
    const handler = route({ feature: "calendar" }, async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });

    const response = await handler(
      new Request("http://localhost/api/calendar"),
    );

    expect(response.status).toBe(500);
    expect(entries("request.failed")).toHaveLength(1);
    expect(entries("request.aborted")).toHaveLength(0);
  });

  it("logs the body size even when the body is rejected (regression)", async () => {
    const { route, entries } = setup();
    const handler = route(
      { feature: "brand", body: brandSchema },
      async () => ({}),
    );
    const malformed = `{"description": "${"x".repeat(500)}"`;

    const response = await handler(post(malformed));

    expect(response.status).toBe(400);
    expect(entries("request.completed")[0]?.entry).toMatchObject({
      status: 400,
      bodyBytes: malformed.length,
    });
  });

  it("gives the handler the request's abort signal", async () => {
    const { route } = setup();
    const controller = new AbortController();
    let seen: RequestContext["signal"] | undefined;
    const handler = route({ feature: "calendar" }, async ({ ctx }) => {
      seen = ctx.signal;
      return {};
    });

    await handler(
      new Request("http://localhost/api/calendar", {
        signal: controller.signal,
      }),
    );
    controller.abort();

    expect(seen?.aborted).toBe(true);
  });
});
