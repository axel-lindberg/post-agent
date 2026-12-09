import { z } from "zod";

/**
 * The brand profile extracted from a website or description. Every post is
 * written from it, and the grounding check compares posts against it, so it
 * holds only what the source says.
 */
export const brandProfileSchema = z.object({
  businessName: z.string().min(1).max(120),
  /** What the business sells or does, in one or two sentences. */
  offer: z.string().min(1).max(600),
  /** Who the business serves. */
  audience: z.string().min(1).max(600),
  toneOfVoice: z.object({
    description: z.string().min(1).max(400),
    adjectives: z.array(z.string().min(1).max(40)).min(3).max(5),
  }),
  dos: z.array(z.string().min(1).max(200)).max(8),
  donts: z.array(z.string().min(1).max(200)).max(8),
  keyProducts: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        description: z.string().min(1).max(300),
        /** As written in the source (e.g. "45 kr"), or null if it gives none. */
        price: z.string().min(1).max(60).nullable(),
      }),
    )
    .max(10),
  /**
   * Short statements stated in the source (opening hours, location, founding
   * year, certifications). Posts may only use facts found in the profile.
   */
  facts: z.array(z.string().min(1).max(300)).max(15),
});

export type BrandProfile = z.infer<typeof brandProfileSchema>;

/**
 * Every schema the model must produce, by name. Each is sent to the provider
 * as a strict JSON schema, which means:
 * - every field is required: use `.nullable()`, never `.optional()`
 * - no open-ended objects such as `z.record()`
 * String length limits (`minLength`/`maxLength`) are accepted by the provider:
 * checked with a real call on 2026-12-09.
 * `schemas.test.ts` checks each entry against these rules.
 */
export const llmOutputSchemas: Record<string, z.ZodType> = {
  brand_profile: brandProfileSchema,
};
