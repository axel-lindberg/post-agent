export const MAX_TRANSIENT_RETRIES = 2;

export interface BackoffOptions {
  baseMs?: number;
  capMs?: number;
  /** Returns [0, 1); injectable for deterministic tests. */
  random?: () => number;
}

/**
 * Delay before retry number `retry` (1-based): exponential backoff with full
 * jitter, so concurrent clients don't retry in lockstep. A provider's
 * `retry-after` is honoured as a minimum. Returns `undefined` when the provider
 * asks us to wait longer than the cap: better to fail fast than keep the user
 * waiting on a spinner.
 */
export function backoffDelayMs(
  retry: number,
  retryAfterMs: number | undefined,
  { baseMs = 500, capMs = 8_000, random = Math.random }: BackoffOptions = {},
): number | undefined {
  if (retryAfterMs !== undefined && retryAfterMs > capMs) return undefined;
  const ceiling = Math.min(capMs, baseMs * 2 ** (retry - 1));
  const jittered = Math.floor(random() * ceiling);
  return Math.max(jittered, retryAfterMs ?? 0);
}

/** Resolves after `ms`, or rejects immediately if `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
