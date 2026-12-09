import type { z } from "zod";

/**
 * Every schema the model must produce, by name. Each is sent to the provider
 * as a strict JSON schema, which means:
 * - every field is required: use `.nullable()`, never `.optional()`
 * - no open-ended objects such as `z.record()`
 * `schemas.test.ts` checks each entry against these rules.
 */
export const llmOutputSchemas: Record<string, z.ZodType> = {};
