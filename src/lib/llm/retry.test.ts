import { afterEach, describe, expect, it, vi } from "vitest";
import { backoffDelayMs, sleep } from "./retry";

describe("backoffDelayMs", () => {
  it.each([
    // [retry, random, expected]: ceiling doubles from 500 ms, jitter scales it
    [1, 0.5, 250],
    [2, 0.5, 500],
    [3, 0.5, 1_000],
    [1, 0, 0],
    [1, 0.999, 499],
    // Capped at 8 s no matter how many retries
    [10, 0.999, 7_992],
  ])("retry %i with random %d waits %i ms", (retry, random, expected) => {
    expect(backoffDelayMs(retry, undefined, { random: () => random })).toBe(
      expected,
    );
  });

  it("treats retry-after as a minimum", () => {
    expect(backoffDelayMs(1, 2_000, { random: () => 0.5 })).toBe(2_000);
    expect(backoffDelayMs(4, 100, { random: () => 0.5 })).toBe(2_000);
  });

  it("gives up when retry-after exceeds the cap", () => {
    expect(backoffDelayMs(1, 8_001)).toBeUndefined();
    expect(backoffDelayMs(1, 8_000, { random: () => 0 })).toBe(8_000);
  });
});

describe("sleep", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves after the delay", async () => {
    vi.useFakeTimers();
    let done = false;
    const promise = sleep(1_000).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(done).toBe(true);
  });

  it("rejects immediately when the signal aborts", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const promise = sleep(60_000, controller.signal);

    controller.abort(new Error("client left"));

    await expect(promise).rejects.toThrow("client left");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects without waiting if already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("gone"));
    await expect(sleep(60_000, controller.signal)).rejects.toThrow("gone");
  });
});
