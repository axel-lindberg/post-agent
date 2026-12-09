import { describe, expect, it, vi } from "vitest";
import { createPostBrandHandler } from "@/features/brand/post-brand";
import { MAX_DESCRIPTION_CHARS } from "@/features/brand/extract-brand";
import { SafeFetchError, type SafeFetch } from "@/lib/fetch/safe-fetch";
import { createRoute } from "@/lib/http/route";
import { createLlmClient } from "@/lib/llm/client";
import {
  completed,
  createMockTransport,
  type MockStep,
} from "@/lib/llm/mock-transport";
import type { BrandProfile } from "@/lib/llm/schemas";
import { createLogger, type LogLevel } from "@/lib/logger";

const profile: BrandProfile = {
  businessName: "Järnet Gym",
  offer: "An independent strength gym with coached small-group classes.",
  audience: "Adults in Västerås who want to get stronger.",
  toneOfVoice: {
    description: "Direct and encouraging, never preachy.",
    adjectives: ["direct", "encouraging", "friendly"],
  },
  dos: ["Celebrate progress"],
  donts: ["No before/after body shaming"],
  keyProducts: [
    { name: "Monthly card", description: "Unlimited training", price: null },
  ],
  facts: ["Open 05–23 every day"],
};

const page = {
  url: "https://gym.example/",
  contentType: "text/html",
  text: "<title>Järnet</title><p>Strength gym in Västerås.</p>",
  bytes: 60,
  redirects: 0,
};

function setup({
  steps = [completed(profile)],
  fetchPage = vi.fn<SafeFetch>(async () => page),
  maxInputTokens = 8_000,
}: {
  steps?: MockStep[];
  fetchPage?: SafeFetch;
  maxInputTokens?: number;
} = {}) {
  const lines: { level: LogLevel; entry: Record<string, unknown> }[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line, level) => lines.push({ level, entry: JSON.parse(line) }),
  });
  const transport = createMockTransport(steps);
  const POST = createPostBrandHandler({
    fetchPage,
    getLlm: () =>
      createLlmClient({
        transport,
        model: "test-model",
        timeoutMs: 30_000,
        maxInputTokens,
        sleep: async () => {},
      }),
    route: createRoute({ logger, now: () => 0 }),
  });
  return { POST, transport, fetchPage, lines };
}

function post(body: unknown) {
  return new Request("http://localhost/api/brand", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": "req-brand-route",
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/brand", () => {
  it("extracts a profile from a URL", async () => {
    const { POST, transport } = setup();

    const response = await POST(
      post({ source: { kind: "url", url: "https://gym.example" } }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      profile,
      promptVersion: "brand@1",
      source: { kind: "url", trimmed: false },
    });
    expect(transport.requests).toHaveLength(1);
  });

  it("extracts a profile from a pasted description without fetching", async () => {
    const { POST, fetchPage } = setup();

    const response = await POST(
      post({ source: { kind: "text", text: "  Strength gym in Västerås. " } }),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).source).toEqual({
      kind: "text",
      trimmed: false,
    });
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing source", {}],
    ["an unknown kind", { source: { kind: "pdf", url: "https://a.example" } }],
    ["a non-http URL", { source: { kind: "url", url: "file:///etc/passwd" } }],
    ["an empty description", { source: { kind: "text", text: "   " } }],
    [
      "a description over the limit",
      { source: { kind: "text", text: "a".repeat(MAX_DESCRIPTION_CHARS + 1) } },
    ],
  ])("returns 400 for %s without a model call", async (_label, body) => {
    const { POST, transport, fetchPage } = setup();

    const response = await POST(post(body));

    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("VALIDATION_ERROR");
    expect(fetchPage).not.toHaveBeenCalled();
    expect(transport.requests).toHaveLength(0);
  });

  it("returns 422 with a generic message when the site can't be read", async () => {
    const { POST, transport, lines } = setup({
      fetchPage: async () => {
        throw new SafeFetchError(
          "blocked_address",
          "Resolved to a non-public address 192.168.1.10",
        );
      },
    });

    const response = await POST(
      post({ source: { kind: "url", url: "http://router.example" } }),
    );
    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body).toEqual({
      error: {
        code: "SOURCE_UNREADABLE",
        message: "We couldn't read that website. Paste a description instead.",
        requestId: "req-brand-route",
      },
    });
    expect(JSON.stringify(body)).not.toContain("192.168");
    expect(transport.requests).toHaveLength(0);
    // The real reason is kept for us in the logs.
    expect(
      lines.some(
        (line) =>
          line.entry.msg === "brand.source_unreadable" &&
          line.entry.reason === "blocked_address",
      ),
    ).toBe(true);
  });

  it("returns 413 for an input over the token cap without calling the model", async () => {
    const { POST, transport } = setup({ maxInputTokens: 500 });

    const response = await POST(
      post({ source: { kind: "text", text: "Gym. ".repeat(1_000) } }),
    );

    expect(response.status).toBe(413);
    expect((await response.json()).error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(transport.requests).toHaveLength(0);
  });

  it("returns 502 when the model output fails validation twice", async () => {
    const invalid = completed({ ...profile, toneOfVoice: { adjectives: [] } });
    const { POST, transport } = setup({ steps: [invalid, invalid] });

    const response = await POST(
      post({ source: { kind: "text", text: "Strength gym." } }),
    );
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body.error.code).toBe("LLM_OUTPUT_ERROR");
    expect(JSON.stringify(body)).not.toContain("adjectives");
    expect(transport.requests).toHaveLength(2);
  });
});
