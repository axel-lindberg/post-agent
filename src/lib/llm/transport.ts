import type { z } from "zod";

/**
 * The seam between our LLM client and a provider SDK. Only the OpenAI adapter
 * imports the SDK; tests use a scripted fake behind this same interface.
 */

export interface ModelMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ModelRequest {
  model: string;
  instructions: string;
  input: readonly ModelMessage[];
  maxOutputTokens: number;
  /** Constrains the model to this schema (strict JSON). Validation is still ours. */
  schema: z.ZodType;
  schemaName: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export type ModelResponse =
  | { kind: "completed"; text: string; usage: TokenUsage }
  /** Stopped early, e.g. by `max_output_tokens`; the JSON is truncated. */
  | { kind: "incomplete"; reason: string; usage: TokenUsage }
  | { kind: "refusal"; usage: TokenUsage };

export interface SendOptions {
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface ModelTransport {
  send(request: ModelRequest, options: SendOptions): Promise<ModelResponse>;
}

/** A provider failure, normalized so the client can decide whether to retry. */
export class TransportError extends Error {
  override readonly name = "TransportError";
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  /** Tokens the provider billed before failing, so accounting stays complete. */
  readonly usage: TokenUsage | undefined;

  constructor(
    message: string,
    options: {
      retryable: boolean;
      status?: number;
      retryAfterMs?: number;
      usage?: TokenUsage;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.usage = options.usage;
  }
}
