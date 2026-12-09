import { describe, expect, it } from "vitest";
import {
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
  ValidationError,
} from "@/lib/errors";
import { DEFAULT_MAX_BODY_BYTES, readJsonBody } from "./read-json-body";

const URL = "http://localhost/api/test";

function jsonRequest(body: BodyInit, headers: Record<string, string> = {}) {
  return new Request(URL, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** A body with no Content-Length, delivered in chunks, like a chunked upload. */
function streamedRequest(chunks: string[]) {
  const encoder = new TextEncoder();
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[pulled++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
  });
  const init = {
    method: "POST",
    body: stream,
    headers: { "content-type": "application/json" },
    // Required by Node's fetch for streaming request bodies.
    duplex: "half",
  };
  return {
    request: new Request(URL, init as RequestInit),
    pulledCount: () => pulled,
  };
}

describe("readJsonBody", () => {
  it("parses JSON and reports the byte size", async () => {
    const result = await readJsonBody(jsonRequest('{"name":"Café"}'));

    expect(result.value).toEqual({ name: "Café" });
    // "é" is two bytes in UTF-8.
    expect(result.bytes).toBe(16);
  });

  it.each([
    "application/json; charset=utf-8",
    "Application/JSON",
    "application/merge-patch+json",
  ])("accepts content type %s", async (contentType) => {
    const result = await readJsonBody(
      jsonRequest("{}", { "content-type": contentType }),
    );
    expect(result.value).toEqual({});
  });

  it.each([
    ["text/plain", "text/plain"],
    ["form data", "application/x-www-form-urlencoded"],
  ])("rejects %s with 415", async (_label, contentType) => {
    const request = jsonRequest("{}", { "content-type": contentType });
    await expect(readJsonBody(request)).rejects.toBeInstanceOf(
      UnsupportedMediaTypeError,
    );
  });

  it("rejects a missing content type with 415", async () => {
    const request = new Request(URL, { method: "POST", body: "{}" });
    request.headers.delete("content-type");
    await expect(readJsonBody(request)).rejects.toBeInstanceOf(
      UnsupportedMediaTypeError,
    );
  });

  it("rejects an oversized declared Content-Length before reading", async () => {
    const request = jsonRequest("{}", { "content-length": "999999" });
    await expect(readJsonBody(request, 1024)).rejects.toThrow(
      new PayloadTooLargeError("Request body is too large (limit 1 KiB)."),
    );
  });

  it("rejects an oversized body even without Content-Length, and stops reading", async () => {
    const chunk = "x".repeat(600);
    const { request, pulledCount } = streamedRequest([
      `{"a":"${chunk}`,
      chunk,
      chunk,
      chunk,
      `"}`,
    ]);

    await expect(readJsonBody(request, 1024)).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
    // Gave up after the chunk that crossed the limit, not after all five.
    expect(pulledCount()).toBeLessThan(5);
  });

  it("still returns 413 when cancelling the upload fails (regression)", async () => {
    const chunk = new TextEncoder().encode("x".repeat(800));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        throw new Error("socket already reset");
      },
    });
    const request = new Request(URL, {
      method: "POST",
      body: stream,
      headers: { "content-type": "application/json" },
      duplex: "half",
    } as RequestInit);

    await expect(readJsonBody(request, 1024)).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });

  it("accepts a body exactly at the limit", async () => {
    const body = JSON.stringify({ a: "x".repeat(1024 - 8) }); // {"a":""} is 8 bytes
    expect(body).toHaveLength(1024);
    await expect(readJsonBody(jsonRequest(body), 1024)).resolves.toMatchObject({
      bytes: 1024,
    });
  });

  it.each([
    ["empty", ""],
    ["whitespace", "  \n "],
    ["malformed", '{"a":'],
  ])("rejects a %s body with 400", async (_label, body) => {
    await expect(readJsonBody(jsonRequest(body))).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("rejects invalid UTF-8 with 400", async () => {
    const invalid = new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]); // {"\xff"}
    await expect(readJsonBody(jsonRequest(invalid))).rejects.toThrow(
      "Request body is not valid UTF-8.",
    );
  });

  it("defaults to a 64 KiB limit", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(65_536);
  });
});
