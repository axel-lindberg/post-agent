import "server-only";
import { z } from "zod";
import {
  LlmOutputError,
  PayloadTooLargeError,
  UpstreamError,
} from "@/lib/errors";
import { getEnv } from "@/lib/env";
import type { Logger } from "@/lib/logger";
import { estimatePromptTokens, PER_MESSAGE_OVERHEAD } from "./estimate-tokens";
import { createOpenAiTransport } from "./openai-transport";
import type { Prompt } from "./prompts/prompt";
import { backoffDelayMs, MAX_TRANSIENT_RETRIES, sleep } from "./retry";
import {
  TransportError,
  type ModelMessage,
  type ModelTransport,
  type TokenUsage,
} from "./transport";

/** What a call needs from the request. The route wrapper's `ctx` fits as is. */
export interface LlmCallContext {
  /** Bound into every LLM log line, whatever logger the caller passes. */
  requestId: string;
  logger: Logger;
  signal?: AbortSignal;
}

export interface StructuredRequest<S extends z.ZodType> {
  /** Feature name for logs and evals, e.g. "brand". */
  feature: string;
  prompt: Prompt;
  /** Validates the output; also sent to the model as a strict JSON schema. */
  schema: S;
  schemaName: string;
  maxOutputTokens: number;
  ctx: LlmCallContext;
}

export type ValidationOutcome = "ok" | "repaired" | "failed";

export interface StructuredResult<T> {
  data: T;
  /** Summed over every attempt, including retries and the repair call. */
  usage: TokenUsage;
  model: string;
  promptVersion: string;
  /** Model calls made (1 = first try succeeded). */
  attempts: number;
  validation: Exclude<ValidationOutcome, "failed">;
}

export interface LlmClient {
  generateStructured<S extends z.ZodType>(
    request: StructuredRequest<S>,
  ): Promise<StructuredResult<z.output<S>>>;
  /**
   * Estimated input tokens a call may use, including room for the one repair
   * call (the model's output and the repair message are sent back). The same
   * estimate the input guard applies, so features that trim untrusted input
   * can size it to always get the repair attempt.
   */
  estimateInputTokens(
    prompt: Prompt,
    schema: z.ZodType,
    maxOutputTokens: number,
  ): number;
  /** Calls estimated above this are rejected with 413 before any model call. */
  readonly maxInputTokens: number;
}

export interface LlmClientDeps {
  transport: ModelTransport;
  model: string;
  timeoutMs: number;
  maxInputTokens: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

const MAX_ISSUES_IN_REPAIR = 10;

type CallOutcome =
  | ValidationOutcome
  | "input_too_large"
  | "incomplete"
  | "refused"
  | "upstream_error"
  | "internal_error"
  | "aborted";

export function createLlmClient(deps: LlmClientDeps): LlmClient {
  const now = deps.now ?? (() => performance.now());
  const wait = deps.sleep ?? sleep;

  return {
    maxInputTokens: deps.maxInputTokens,

    estimateInputTokens(prompt, schema, maxOutputTokens) {
      return (
        estimatePromptTokens(
          prompt.instructions,
          prompt.input,
          schemaJsonForEstimate(schema),
        ) + repairReserveTokens(maxOutputTokens)
      );
    },

    async generateStructured(request) {
      const { feature, prompt, schema, schemaName, maxOutputTokens, ctx } =
        request;
      const log = ctx.logger.child({ requestId: ctx.requestId });
      const schemaJson = schemaJsonForEstimate(schema);
      const startedAt = now();
      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
      let attempts = 0;
      let retries = 0;
      let repaired = false;
      const estimatedInputTokens = estimatePromptTokens(
        prompt.instructions,
        prompt.input,
        schemaJson,
      );

      const finish = (outcome: CallOutcome, extra: object = {}) => {
        const fields = {
          feature,
          promptVersion: prompt.version,
          model: deps.model,
          outcome,
          attempts,
          retries,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          estimatedInputTokens,
          maxOutputTokens,
          latencyMs: Math.round(now() - startedAt),
          ...extra,
        };
        if (outcome === "ok" || outcome === "repaired") {
          log.info("llm.call", fields);
        } else {
          log.warn("llm.call", fields);
        }
      };

      if (estimatedInputTokens > deps.maxInputTokens) {
        finish("input_too_large", { maxInputTokens: deps.maxInputTokens });
        throw new PayloadTooLargeError(
          "The input is too long. Shorten it and try again.",
        );
      }

      let messages: readonly ModelMessage[] = prompt.input;

      for (;;) {
        let response;
        try {
          attempts += 1;
          response = await deps.transport.send(
            {
              model: deps.model,
              instructions: prompt.instructions,
              input: messages,
              maxOutputTokens,
              schema,
              schemaName,
            },
            { signal: ctx.signal, timeoutMs: deps.timeoutMs },
          );
        } catch (error) {
          if (error instanceof TransportError && error.usage) {
            usage.inputTokens += error.usage.inputTokens;
            usage.outputTokens += error.usage.outputTokens;
          }
          if (ctx.signal?.aborted) {
            finish("aborted");
            throw error;
          }
          if (
            error instanceof TransportError &&
            error.retryable &&
            retries < MAX_TRANSIENT_RETRIES
          ) {
            const delayMs = backoffDelayMs(retries + 1, error.retryAfterMs, {
              random: deps.random,
            });
            if (delayMs !== undefined) {
              retries += 1;
              log.warn("llm.retry", {
                feature,
                retry: retries,
                delayMs,
                status: error.status,
              });
              try {
                await wait(delayMs, ctx.signal);
              } catch (abortReason) {
                finish("aborted");
                throw abortReason;
              }
              continue;
            }
          }
          if (!(error instanceof TransportError)) {
            // Not a provider failure (e.g. a schema strict mode rejects): a bug
            // on our side, so it surfaces as a 500 rather than a 502.
            finish("internal_error", { err: error });
            throw error;
          }
          finish("upstream_error", {
            status: error.status,
            err: error,
          });
          throw new UpstreamError({ cause: error });
        }

        usage.inputTokens += response.usage.inputTokens;
        usage.outputTokens += response.usage.outputTokens;

        if (response.kind === "incomplete") {
          // Truncated JSON. Retrying with the same cap would fail the same way.
          finish("incomplete", { reason: response.reason });
          throw new LlmOutputError({
            cause: new Error(`Model output incomplete: ${response.reason}`),
          });
        }
        if (response.kind === "refusal") {
          finish("refused");
          throw new LlmOutputError({ cause: new Error("Model refused") });
        }

        const validation = validateOutput(schema, response.text);
        if (validation.ok) {
          const outcome = repaired ? "repaired" : "ok";
          finish(outcome, { outputChars: response.text.length });
          return {
            data: validation.data,
            usage,
            model: deps.model,
            promptVersion: prompt.version,
            attempts,
            validation: outcome,
          };
        }

        if (repaired) {
          finish("failed", { issues: validation.issues.length });
          throw new LlmOutputError({
            cause: new Error(
              `Output failed validation after repair: ${validation.issues.join("; ")}`,
            ),
          });
        }

        // One repair attempt: show the model its output and what was wrong.
        const repairMessages: readonly ModelMessage[] = [
          ...messages,
          { role: "assistant", content: response.text },
          { role: "user", content: repairMessage(validation.issues) },
        ];
        // The repair resends the model's output, so check the input cap again.
        const repairInputTokens = estimatePromptTokens(
          prompt.instructions,
          repairMessages,
          schemaJson,
        );
        if (repairInputTokens > deps.maxInputTokens) {
          finish("failed", {
            issues: validation.issues.length,
            repairSkipped: "input_too_large",
            repairInputTokens,
          });
          throw new LlmOutputError({
            cause: new Error(
              "Output failed validation; repair would exceed the input cap",
            ),
          });
        }
        repaired = true;
        log.warn("llm.repair", {
          feature,
          issues: validation.issues.length,
        });
        messages = repairMessages;
      }
    },
  };
}

type Validation<T> = { ok: true; data: T } | { ok: false; issues: string[] };

function validateOutput<S extends z.ZodType>(
  schema: S,
  text: string,
): Validation<z.output<S>> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, issues: ["(root): output is not valid JSON"] };
  }
  const result = schema.safeParse(json);
  if (result.success) return { ok: true, data: result.data };
  return {
    ok: false,
    issues: result.error.issues.map(
      (issue) =>
        `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`,
    ),
  };
}

/** The schema as JSON, only for size estimation; never fails the call. */
function schemaJsonForEstimate(schema: z.ZodType): string {
  try {
    return JSON.stringify(z.toJSONSchema(schema));
  } catch {
    return "";
  }
}

/**
 * What a repair call adds to the input: the model's previous output (at most
 * `maxOutputTokens`, which at ~4 real chars per token is ~4/3 as many
 * estimated tokens at 3 chars per token) plus the repair message listing up to
 * MAX_ISSUES_IN_REPAIR issues.
 */
export function repairReserveTokens(maxOutputTokens: number): number {
  const previousOutput = Math.ceil((maxOutputTokens * 4) / 3);
  const repairPrompt = 500;
  return previousOutput + repairPrompt + 2 * PER_MESSAGE_OVERHEAD;
}

function repairMessage(issues: readonly string[]): string {
  const listed = issues.slice(0, MAX_ISSUES_IN_REPAIR).map((i) => `- ${i}`);
  return [
    "Your previous response did not match the required schema:",
    ...listed,
    "Return the complete corrected JSON. Do not add new facts.",
  ].join("\n");
}

let defaultClient: LlmClient | undefined;

/** The app's client, built from validated env on first use. */
export function getLlmClient(): LlmClient {
  if (!defaultClient) {
    const env = getEnv();
    defaultClient = createLlmClient({
      transport: createOpenAiTransport({ apiKey: env.OPENAI_API_KEY }),
      model: env.OPENAI_MODEL,
      timeoutMs: env.LLM_TIMEOUT_MS,
      maxInputTokens: env.MAX_INPUT_TOKENS_PER_REQUEST,
    });
  }
  return defaultClient;
}
