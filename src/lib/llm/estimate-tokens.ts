import type { ModelMessage } from "./transport";

// Deliberately conservative: real tokenizers average ~4 chars per token for
// English and somewhat fewer for Swedish. Over-estimating only means rejecting
// a borderline input; under-estimating would let oversized inputs through.
export const CHARS_PER_TOKEN = 3;
// Role markers and message framing the provider adds per message.
export const PER_MESSAGE_OVERHEAD = 4;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Estimated input tokens for a call. `schemaJson` matters: the provider bills
 * the structured-output JSON schema as input. Measured on a real call: 94
 * actual input tokens, of which the schema was roughly half.
 */
export function estimatePromptTokens(
  instructions: string,
  input: readonly ModelMessage[],
  schemaJson = "",
): number {
  return input.reduce(
    (total, message) =>
      total + estimateTokens(message.content) + PER_MESSAGE_OVERHEAD,
    estimateTokens(instructions) + estimateTokens(schemaJson),
  );
}
