export const REQUEST_ID_HEADER = "x-request-id";

// Accept an upstream ID (e.g. from a proxy) only if it's short and log-safe.
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

export function getRequestId(headers: Headers): string {
  const incoming = headers.get(REQUEST_ID_HEADER);
  return incoming && VALID_REQUEST_ID.test(incoming)
    ? incoming
    : crypto.randomUUID();
}
