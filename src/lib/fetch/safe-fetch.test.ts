import type { LookupAddress } from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createSafeFetch,
  decodeBody,
  guardedLookup,
  parseContentType,
  SafeFetchError,
  type SafeFetchConfig,
  type SafeFetchFailure,
} from "./safe-fetch";

// A local server stands in for the internet. Tests resolve made-up hostnames
// to it and allow only its address, so nothing leaves the machine.
type Route = (
  request: http.IncomingMessage,
  response: http.ServerResponse,
) => void;
const routes = new Map<string, Route>();
let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const route = routes.get(request.url ?? "");
    if (route) route(request, response);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const DNS: Record<string, LookupAddress[]> = {
  "shop.test": [{ address: "127.0.0.1", family: 4 }],
  "internal.test": [{ address: "10.0.0.5", family: 4 }],
  "mixed.test": [
    { address: "127.0.0.1", family: 4 },
    { address: "192.168.1.10", family: 4 },
  ],
};

function testFetch(overrides: Partial<SafeFetchConfig> = {}) {
  const resolve = vi.fn(async (hostname: string) => {
    const addresses = DNS[hostname];
    if (!addresses) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
        code: "ENOTFOUND",
      });
    }
    return addresses;
  });
  const fetch = createSafeFetch({
    allowedPorts: new Set([port]),
    isAllowedAddress: (address) => address === "127.0.0.1",
    resolve,
    ...overrides,
  });
  return { fetch, resolve };
}

const at = (path: string, host = "shop.test") =>
  `http://${host}:${port}${path}`;

function html(body: string, headers: http.OutgoingHttpHeaders = {}): Route {
  return (_request, response) => {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      ...headers,
    });
    response.end(body);
  };
}

function redirect(location: string, status = 302): Route {
  return (_request, response) => {
    response.writeHead(status, { location }).end();
  };
}

async function expectFailure(
  promise: Promise<unknown>,
  reason: SafeFetchFailure,
) {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SafeFetchError);
  expect((error as SafeFetchError).reason).toBe(reason);
}

describe("safeFetch", () => {
  it("fetches an HTML page", async () => {
    routes.set("/page", html("<h1>Välkommen</h1>"));
    const { fetch } = testFetch();

    const result = await fetch(at("/page"));

    expect(result).toEqual({
      url: at("/page"),
      contentType: "text/html",
      text: "<h1>Välkommen</h1>",
      bytes: Buffer.byteLength("<h1>Välkommen</h1>"),
      redirects: 0,
    });
  });

  it("sends a descriptive user agent and asks for uncompressed HTML", async () => {
    let seen: http.IncomingHttpHeaders = {};
    routes.set("/headers", (request, response) => {
      seen = request.headers;
      html("ok")(request, response);
    });

    await testFetch().fetch(at("/headers"));

    expect(seen["user-agent"]).toMatch(/^PostpilotBot\//);
    expect(seen["accept-encoding"]).toBe("identity");
    expect(seen.accept).toContain("text/html");
  });

  describe("URL rules (checked before any connection)", () => {
    // The default config: real policy, real ports. None of these reach DNS or
    // the network, because they fail before a request is made.
    const realFetch = createSafeFetch({
      resolve: () => Promise.reject(new Error("DNS must not be called")),
    });

    it.each<[string, SafeFetchFailure]>([
      ["not a url", "invalid_url"],
      ["file:///etc/passwd", "unsupported_scheme"],
      ["ftp://example.com/", "unsupported_scheme"],
      ["javascript:alert(1)", "unsupported_scheme"],
      ["data:text/html,<h1>x</h1>", "unsupported_scheme"],
      ["https://user:pass@example.com/", "credentials_in_url"],
      ["https://example.com:8080/", "port_not_allowed"],
      ["http://example.com:22/", "port_not_allowed"],
      ["http://127.0.0.1/", "blocked_address"],
      ["http://169.254.169.254/latest/meta-data/", "blocked_address"],
      ["http://10.1.2.3/", "blocked_address"],
      ["http://[::1]/", "blocked_address"],
      ["http://[::ffff:127.0.0.1]/", "blocked_address"],
      ["http://[fd00::1]/", "blocked_address"],
      // Alternative spellings of 127.0.0.1 that URL parsing normalizes
      ["http://0x7f000001/", "blocked_address"],
      ["http://2130706433/", "blocked_address"],
      ["http://0177.0.0.1/", "blocked_address"],
    ])("rejects %s (%s)", async (url, reason) => {
      await expectFailure(realFetch(url), reason);
    });
  });

  describe("DNS checks", () => {
    it("refuses a hostname that resolves to a private address", async () => {
      const { fetch } = testFetch();
      await expectFailure(
        fetch(at("/page", "internal.test")),
        "blocked_address",
      );
    });

    it("refuses a hostname if any of its addresses is private", async () => {
      routes.set("/page", html("should not be fetched"));
      const { fetch } = testFetch();
      await expectFailure(fetch(at("/page", "mixed.test")), "blocked_address");
    });

    it("refuses localhost with the real address policy", async () => {
      const fetch = createSafeFetch({
        allowedPorts: new Set([port]),
        resolve: async () => [{ address: "127.0.0.1", family: 4 }],
      });
      await expectFailure(fetch(at("/page", "localhost")), "blocked_address");
    });

    it("reports an unknown host as a network failure", async () => {
      const { fetch } = testFetch();
      await expectFailure(fetch(at("/page", "nowhere.test")), "network");
    });
  });

  describe("redirects", () => {
    it("follows relative redirects and counts them", async () => {
      routes.set("/old", redirect("/newer"));
      routes.set("/newer", redirect(at("/newest"), 301));
      routes.set("/newest", html("moved"));

      const result = await testFetch().fetch(at("/old"));

      expect(result).toMatchObject({
        url: at("/newest"),
        text: "moved",
        redirects: 2,
      });
    });

    it("checks the target of every redirect", async () => {
      routes.set(
        "/to-metadata",
        // On the allowed port, so the address policy is what stops it.
        redirect(`http://169.254.169.254:${port}/latest/meta-data/`),
      );
      await expectFailure(
        testFetch().fetch(at("/to-metadata")),
        "blocked_address",
      );
    });

    it("re-runs the DNS check for a redirect to another host", async () => {
      routes.set("/to-internal", redirect(at("/page", "internal.test")));
      const { fetch, resolve } = testFetch();

      await expectFailure(fetch(at("/to-internal")), "blocked_address");
      expect(resolve.mock.calls.map(([host]) => host)).toEqual([
        "shop.test",
        "internal.test",
      ]);
    });

    it("rejects a redirect to a disallowed scheme", async () => {
      routes.set("/to-file", redirect("file:///etc/passwd"));
      await expectFailure(
        testFetch().fetch(at("/to-file")),
        "unsupported_scheme",
      );
    });

    it("stops after 3 redirects", async () => {
      routes.set("/r1", redirect("/r2"));
      routes.set("/r2", redirect("/r3"));
      routes.set("/r3", redirect("/r4"));
      routes.set("/r4", redirect("/r5"));
      routes.set("/r5", html("too far"));

      await expectFailure(testFetch().fetch(at("/r1")), "too_many_redirects");
      routes.set("/r4", html("just right"));
      await expect(testFetch().fetch(at("/r1"))).resolves.toMatchObject({
        redirects: 3,
      });
    });
  });

  describe("responses", () => {
    it.each([404, 500, 304])("rejects status %i", async (status) => {
      routes.set(`/status-${status}`, (_request, response) => {
        response.writeHead(status).end();
      });
      await expectFailure(
        testFetch().fetch(at(`/status-${status}`)),
        "http_status",
      );
    });

    it.each([
      ["text/plain; charset=utf-8", true],
      ["application/xhtml+xml", true],
      ["TEXT/HTML", true],
      ["application/json", false],
      ["image/png", false],
      ["application/pdf", false],
    ])("content type %s allowed: %s", async (type, allowed) => {
      const path = `/type-${encodeURIComponent(type)}`;
      routes.set(path, (_request, response) => {
        response.writeHead(200, { "content-type": type }).end("x");
      });
      const result = testFetch().fetch(at(path));
      if (allowed) await expect(result).resolves.toMatchObject({ text: "x" });
      else await expectFailure(result, "unsupported_content_type");
    });

    it("rejects a response without a content type", async () => {
      routes.set("/no-type", (_request, response) => {
        response.removeHeader("content-type");
        response.writeHead(200).end("x");
      });
      await expectFailure(
        testFetch().fetch(at("/no-type")),
        "unsupported_content_type",
      );
    });

    it.each(["gzip", "br", "deflate"])(
      "rejects a %s-compressed body we did not ask for",
      async (encoding) => {
        const path = `/encoded-${encoding}`;
        routes.set(path, (_request, response) => {
          response.writeHead(200, {
            "content-type": "text/html",
            "content-encoding": encoding,
          });
          response.end(Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
        });
        await expectFailure(
          testFetch().fetch(at(path)),
          "unsupported_encoding",
        );
      },
    );

    it("accepts an explicit identity encoding", async () => {
      routes.set(
        "/identity",
        html("plain", { "content-encoding": "identity" }),
      );
      await expect(testFetch().fetch(at("/identity"))).resolves.toMatchObject({
        text: "plain",
      });
    });

    it("rejects a declared content length over the cap", async () => {
      routes.set("/big-declared", html("x".repeat(101)));
      await expectFailure(
        testFetch({ maxBytes: 100 }).fetch(at("/big-declared")),
        "too_large",
      );
    });

    it("stops reading a streamed body once it passes the cap", async () => {
      routes.set("/big-streamed", (_request, response) => {
        // No content-length: chunked, so only the streaming check can catch it.
        response.writeHead(200, { "content-type": "text/html" });
        response.write("x".repeat(80));
        response.write("x".repeat(80));
        response.end();
      });
      await expectFailure(
        testFetch({ maxBytes: 100 }).fetch(at("/big-streamed")),
        "too_large",
      );
    });

    it("accepts a body exactly at the cap", async () => {
      routes.set("/exact", html("x".repeat(100)));
      await expect(
        testFetch({ maxBytes: 100 }).fetch(at("/exact")),
      ).resolves.toMatchObject({ bytes: 100 });
    });
  });

  describe("timeouts and cancellation", () => {
    it("times out a server that never finishes", async () => {
      const timeout = new AbortController();
      routes.set("/hang", (_request, response) => {
        response.writeHead(200, { "content-type": "text/html" });
        response.write("partial");
        // The response is never ended; fire the injected timeout instead of waiting.
        timeout.abort(new DOMException("timed out", "TimeoutError"));
      });
      const { fetch } = testFetch({ timeoutSignal: () => timeout.signal });

      await expectFailure(fetch(at("/hang")), "timeout");
    });

    it("rethrows the caller's abort reason unchanged", async () => {
      const caller = new AbortController();
      const reason = new Error("client went away");
      routes.set("/slow", () => {
        caller.abort(reason);
      });

      await expect(
        testFetch().fetch(at("/slow"), { signal: caller.signal }),
      ).rejects.toBe(reason);
    });
  });

  describe("character sets", () => {
    it("decodes the declared charset", async () => {
      routes.set("/latin1", (_request, response) => {
        response.writeHead(200, {
          "content-type": "text/html; charset=ISO-8859-1",
        });
        response.end(Buffer.from("Smörgåsbord", "latin1"));
      });
      await expect(testFetch().fetch(at("/latin1"))).resolves.toMatchObject({
        text: "Smörgåsbord",
      });
    });
  });
});

describe("parseContentType", () => {
  it.each([
    [undefined, "", undefined],
    ["text/html", "text/html", undefined],
    ["Text/HTML; Charset=UTF-8", "text/html", "UTF-8"],
    ['text/html; charset="iso-8859-1"', "text/html", "iso-8859-1"],
    ["text/html; boundary=x; charset=utf-8", "text/html", "utf-8"],
  ])("parses %s", (header, mediaType, charset) => {
    expect(parseContentType(header)).toEqual({ mediaType, charset });
  });
});

describe("decodeBody", () => {
  it("uses a <meta charset> when the header has none", () => {
    const body = Buffer.concat([
      Buffer.from('<meta charset="windows-1252"><p>'),
      Buffer.from("Kanelbullar för 35 kr", "latin1"),
    ]);
    expect(decodeBody(body, undefined)).toContain("Kanelbullar för 35 kr");
  });

  it("falls back to UTF-8 for an unknown charset label", () => {
    expect(decodeBody(Buffer.from("Hallå"), "not-a-charset")).toBe("Hallå");
  });

  it("defaults to UTF-8", () => {
    expect(decodeBody(Buffer.from("Öppet"), undefined)).toBe("Öppet");
  });
});

describe("guardedLookup", () => {
  const addresses: LookupAddress[] = [
    { address: "2606:4700::1", family: 6 },
    { address: "93.184.216.34", family: 4 },
  ];
  const lookup = guardedLookup({
    resolve: async () => addresses,
    isAllowedAddress: () => true,
  });

  function run(options: Record<string, unknown>) {
    return new Promise<{ error: unknown; result: unknown[] }>((resolve) => {
      lookup("shop.test", options, (error, ...result) =>
        resolve({ error, result }),
      );
    });
  }

  it.each([
    [{ family: 4 }, "93.184.216.34", 4],
    [{ family: "IPv4" }, "93.184.216.34", 4],
    [{ family: 6 }, "2606:4700::1", 6],
    [{}, "2606:4700::1", 6],
  ])("honours %j for a single address", async (options, address, family) => {
    expect(await run(options)).toEqual({
      error: null,
      result: [address, family],
    });
  });

  it("returns only addresses of the requested family with all: true", async () => {
    expect(await run({ all: true, family: 4 })).toEqual({
      error: null,
      result: [[{ address: "93.184.216.34", family: 4 }]],
    });
  });

  it("fails when no address has the requested family", async () => {
    const v6only = guardedLookup({
      resolve: async () => [{ address: "2606:4700::1", family: 6 }],
      isAllowedAddress: () => true,
    });
    const error = await new Promise((resolve) =>
      v6only("shop.test", { family: 4 }, (e) => resolve(e)),
    );
    expect(error).toMatchObject({ reason: "network" });
  });
});
