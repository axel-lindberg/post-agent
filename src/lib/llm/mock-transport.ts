import type {
  ModelRequest,
  ModelResponse,
  ModelTransport,
  SendOptions,
} from "./transport";

/** One scripted step: a response to return, or an error to throw. */
export type MockStep =
  | ModelResponse
  | { throw: unknown }
  | ((request: ModelRequest, options: SendOptions) => Promise<ModelResponse>);

export interface MockTransport extends ModelTransport {
  /** Every request received, in order. */
  readonly requests: ModelRequest[];
}

/**
 * Scripted transport for tests: returns the steps in order and fails loudly if
 * the code under test makes more calls than the script expects.
 */
export function createMockTransport(steps: readonly MockStep[]): MockTransport {
  const requests: ModelRequest[] = [];
  let next = 0;

  return {
    requests,
    async send(request, options) {
      requests.push(request);
      const step = steps[next++];
      if (step === undefined) {
        throw new Error(
          `Mock transport: unexpected call #${next} (script has ${steps.length})`,
        );
      }
      if (typeof step === "function") return step(request, options);
      if ("throw" in step) throw step.throw;
      return step;
    },
  };
}

/** A completed response whose text is `data` as JSON. */
export function completed(
  data: unknown,
  usage = { inputTokens: 100, outputTokens: 50 },
): ModelResponse {
  return { kind: "completed", text: JSON.stringify(data), usage };
}
