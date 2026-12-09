import {
  TransportError,
  type ModelTransport,
  type TokenUsage,
} from "@/lib/llm/transport";

/** The run spent its token budget; no further model calls are made. */
export class BudgetExceededError extends Error {
  override readonly name = "BudgetExceededError";

  constructor(
    readonly spentTokens: number,
    readonly maxTokens: number,
  ) {
    super(`Eval run budget exceeded: ${spentTokens} of ${maxTokens} tokens`);
  }
}

export interface BudgetedTransport extends ModelTransport {
  /** Tokens billed so far, over every call: retries, repairs and failures too. */
  readonly spent: () => TokenUsage;
}

/**
 * Wraps the transport the LLM client uses, so every model call of the run is
 * counted, including the client's own retries and repair calls, which a
 * per-result count would miss. Once the total passes `maxTokens`, the next
 * call is refused. A run can go over by at most one call, which the
 * per-call output cap bounds.
 */
export function createBudgetedTransport(
  inner: ModelTransport,
  maxTokens: number,
): BudgetedTransport {
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  const total = () => usage.inputTokens + usage.outputTokens;
  const add = (more: TokenUsage) => {
    usage.inputTokens += more.inputTokens;
    usage.outputTokens += more.outputTokens;
  };

  return {
    spent: () => ({ ...usage }),
    async send(request, options) {
      if (total() > maxTokens) {
        // Not a TransportError, so the client neither retries nor wraps it.
        throw new BudgetExceededError(total(), maxTokens);
      }
      try {
        const response = await inner.send(request, options);
        add(response.usage);
        return response;
      } catch (error) {
        if (error instanceof TransportError && error.usage) add(error.usage);
        throw error;
      }
    },
  };
}
