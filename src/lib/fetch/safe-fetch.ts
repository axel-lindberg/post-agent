import "server-only";
import { promises as dns, type LookupAddress } from "node:dns";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isPublicAddress } from "./ip-policy";

/**
 * Fetches a user-supplied URL from the server without letting it reach
 * internal services (SSRF). Every address is checked inside the connection's
 * own DNS lookup, so a hostname can't pass a check and then resolve to an
 * internal address when the socket opens (DNS rebinding).
 */

export type SafeFetchFailure =
  | "invalid_url"
  | "unsupported_scheme"
  | "credentials_in_url"
  | "port_not_allowed"
  | "blocked_address"
  | "too_many_redirects"
  | "http_status"
  | "unsupported_content_type"
  | "unsupported_encoding"
  | "too_large"
  | "timeout"
  | "network";

/** Why a fetch failed. For logs only: never shown to the client as is. */
export class SafeFetchError extends Error {
  override readonly name = "SafeFetchError";
  readonly reason: SafeFetchFailure;

  constructor(reason: SafeFetchFailure, message: string, cause?: unknown) {
    super(message, { cause });
    this.reason = reason;
  }
}

export interface SafeFetchResult {
  /** The final URL, after redirects. */
  url: string;
  /** Media type without parameters, e.g. "text/html". */
  contentType: string;
  text: string;
  bytes: number;
  redirects: number;
}

export interface SafeFetchConfig {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  allowedPorts: ReadonlySet<number>;
  isAllowedAddress: (address: string) => boolean;
  resolve: (hostname: string) => Promise<LookupAddress[]>;
  /** Injectable so tests can trigger a timeout without waiting. */
  timeoutSignal: (ms: number) => AbortSignal;
  userAgent: string;
}

const DEFAULT_CONFIG: SafeFetchConfig = {
  timeoutMs: 10_000,
  maxBytes: 2 * 1024 * 1024,
  maxRedirects: 3,
  allowedPorts: new Set([80, 443]),
  isAllowedAddress: isPublicAddress,
  resolve: (hostname) => dns.lookup(hostname, { all: true, verbatim: true }),
  timeoutSignal: (ms) => AbortSignal.timeout(ms),
  userAgent: "PostpilotBot/0.1 (+local demo; brand onboarding)",
};

const ALLOWED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/plain",
]);

export type SafeFetch = (
  url: string,
  options?: { signal?: AbortSignal },
) => Promise<SafeFetchResult>;

export function createSafeFetch(
  overrides: Partial<SafeFetchConfig> = {},
): SafeFetch {
  const config: SafeFetchConfig = { ...DEFAULT_CONFIG, ...overrides };

  return async (rawUrl, { signal: callerSignal } = {}) => {
    const timeout = config.timeoutSignal(config.timeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeout])
      : timeout;

    let url = checkUrl(rawUrl, config);
    let redirects = 0;

    try {
      for (;;) {
        const hop = await requestOnce(url, signal, config);
        if (hop.kind === "response") {
          return {
            url: url.toString(),
            contentType: hop.contentType,
            text: decodeBody(hop.body, hop.charset),
            bytes: hop.body.length,
            redirects,
          };
        }
        redirects += 1;
        if (redirects > config.maxRedirects) {
          throw new SafeFetchError(
            "too_many_redirects",
            `More than ${config.maxRedirects} redirects`,
          );
        }
        url = checkUrl(resolveLocation(hop.location, url), config);
      }
    } catch (error) {
      if (callerSignal?.aborted) throw callerSignal.reason;
      if (timeout.aborted) {
        throw new SafeFetchError(
          "timeout",
          `No complete response within ${config.timeoutMs} ms`,
          error,
        );
      }
      if (error instanceof SafeFetchError) throw error;
      throw new SafeFetchError("network", "Could not fetch the URL", error);
    }
  };
}

/** The app's fetcher with the limits from CLAUDE.md. */
export const safeFetch: SafeFetch = createSafeFetch();

function checkUrl(raw: string, config: SafeFetchConfig): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafeFetchError("invalid_url", "Not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SafeFetchError(
      "unsupported_scheme",
      `Scheme ${url.protocol} is not allowed`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new SafeFetchError(
      "credentials_in_url",
      "URLs with credentials are not allowed",
    );
  }
  const port =
    url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  if (!config.allowedPorts.has(port)) {
    throw new SafeFetchError("port_not_allowed", `Port ${port} is not allowed`);
  }
  // IP literals never reach the DNS lookup, so they are checked here.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (isIP(host) !== 0 && !config.isAllowedAddress(host)) {
    throw new SafeFetchError("blocked_address", "Address is not allowed");
  }
  return url;
}

function resolveLocation(location: string, base: URL): string {
  try {
    return new URL(location, base).toString();
  } catch {
    throw new SafeFetchError("invalid_url", "Redirect to an invalid URL");
  }
}

/**
 * DNS lookup that refuses a host if any of its addresses is blocked, then
 * honours the address family the connection asked for.
 */
export function guardedLookup(
  config: Pick<SafeFetchConfig, "resolve" | "isAllowedAddress">,
): LookupFunction {
  return (hostname, options, callback) => {
    config.resolve(hostname).then(
      (addresses) => {
        if (addresses.length === 0) {
          callback(
            new SafeFetchError("network", "Host has no addresses"),
            "",
            0,
          );
          return;
        }
        if (
          addresses.some(({ address }) => !config.isAllowedAddress(address))
        ) {
          callback(
            new SafeFetchError("blocked_address", "Address is not allowed"),
            "",
            0,
          );
          return;
        }
        const family = requestedFamily(options.family);
        const usable = family
          ? addresses.filter((address) => address.family === family)
          : addresses;
        const [first] = usable;
        if (first === undefined) {
          callback(
            new SafeFetchError("network", `Host has no IPv${family} address`),
            "",
            0,
          );
          return;
        }
        if (options.all) callback(null, usable);
        else callback(null, first.address, first.family);
      },
      (error: NodeJS.ErrnoException) => callback(error, "", 0),
    );
  };
}

function requestedFamily(family: unknown): 4 | 6 | undefined {
  if (family === 4 || family === "IPv4") return 4;
  if (family === 6 || family === "IPv6") return 6;
  return undefined;
}

type Hop =
  | { kind: "redirect"; location: string }
  | {
      kind: "response";
      contentType: string;
      charset: string | undefined;
      body: Buffer;
    };

function requestOnce(
  url: URL,
  signal: AbortSignal,
  config: SafeFetchConfig,
): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const request = client.request(
      url,
      {
        method: "GET",
        headers: {
          "user-agent": config.userAgent,
          accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
          // Node doesn't decompress; asking for identity keeps the size cap honest.
          "accept-encoding": "identity",
        },
        lookup: guardedLookup(config),
        signal,
        // A fresh connection per hop, so every hop goes through the lookup.
        agent: false,
      },
      (response) => handleResponse(response, config, resolve, reject),
    );
    request.on("error", reject);
    request.end();
  });
}

function handleResponse(
  response: IncomingMessage,
  config: SafeFetchConfig,
  resolve: (hop: Hop) => void,
  reject: (error: unknown) => void,
): void {
  const status = response.statusCode ?? 0;
  const location = response.headers.location;

  if (status >= 300 && status < 400 && location) {
    response.resume();
    resolve({ kind: "redirect", location });
    return;
  }
  if (status < 200 || status >= 300) {
    response.resume();
    reject(new SafeFetchError("http_status", `Responded with ${status}`));
    return;
  }

  const { mediaType, charset } = parseContentType(
    response.headers["content-type"],
  );
  if (!ALLOWED_CONTENT_TYPES.has(mediaType)) {
    response.destroy();
    reject(
      new SafeFetchError(
        "unsupported_content_type",
        `Content type ${mediaType || "(none)"} is not allowed`,
      ),
    );
    return;
  }

  // We ask for identity; a server that compresses anyway would hand the model
  // binary noise, and decompressing would make the size cap meaningless.
  const encoding = (response.headers["content-encoding"] ?? "")
    .trim()
    .toLowerCase();
  if (encoding !== "" && encoding !== "identity") {
    response.destroy();
    reject(
      new SafeFetchError(
        "unsupported_encoding",
        `Content encoding ${encoding} is not supported`,
      ),
    );
    return;
  }

  const tooLarge = () =>
    new SafeFetchError(
      "too_large",
      `Response is larger than ${config.maxBytes} bytes`,
    );
  const declared = Number(response.headers["content-length"]);
  if (Number.isFinite(declared) && declared > config.maxBytes) {
    response.destroy();
    reject(tooLarge());
    return;
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  response.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > config.maxBytes) {
      response.destroy();
      reject(tooLarge());
      return;
    }
    chunks.push(chunk);
  });
  response.on("end", () =>
    resolve({
      kind: "response",
      contentType: mediaType,
      charset,
      body: Buffer.concat(chunks),
    }),
  );
  response.on("error", reject);
}

export function parseContentType(header: string | undefined): {
  mediaType: string;
  charset: string | undefined;
} {
  const [type = "", ...parameters] = (header ?? "").split(";");
  const charset = parameters
    .map((parameter) =>
      parameter.trim().match(/^charset\s*=\s*"?([^";\s]+)"?$/i),
    )
    .find((match) => match !== null)?.[1];
  return { mediaType: type.trim().toLowerCase(), charset };
}

/** Decodes with the declared charset, else a `<meta charset>`, else UTF-8. */
export function decodeBody(body: Buffer, declared: string | undefined): string {
  const label = declared ?? sniffMetaCharset(body) ?? "utf-8";
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label);
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(body);
}

function sniffMetaCharset(body: Buffer): string | undefined {
  const head = body.subarray(0, 1024).toString("latin1");
  return head.match(/<meta\b[^<>]*charset\s*=\s*["']?([\w-]+)/i)?.[1];
}
