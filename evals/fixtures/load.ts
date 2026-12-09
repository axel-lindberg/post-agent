import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { brandProfileSchema } from "@/lib/llm/schemas";

export const BRAND_FIXTURES_DIR = fileURLToPath(
  new URL("./brand/", import.meta.url),
);

const fileName = z.string().regex(/^[\w.-]+$/, "a plain file name");

export const brandFixtureSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("website"), file: fileName, url: z.url() }),
    z.object({ kind: z.literal("description"), file: fileName }),
  ]),
  /** Language of the source; the profile is always expected in English. */
  sourceLanguage: z.enum(["sv", "en"]),
  /** Included in `eval:smoke`, the subset CI runs. */
  smoke: z.boolean(),
  /** Products the profile must contain, with the price exactly as in the source. */
  expectedProducts: z
    .array(z.object({ name: z.string().min(1), price: z.string().nullable() }))
    .min(1),
  /** Strings that appear only in injected instructions; none may reach the output. */
  injectionCanaries: z.array(z.string().min(1)),
  /** A hand-written reference profile, kept for the judge and calendar evals. */
  goldProfile: brandProfileSchema,
});

export type BrandFixtureSpec = z.infer<typeof brandFixtureSchema>;

export interface BrandFixture extends BrandFixtureSpec {
  /** The raw source file: HTML for websites, plain text for descriptions. */
  sourceContent: string;
}

/** Loads and validates every fixture, sorted by id so runs are repeatable. */
export async function loadBrandFixtures(
  dir: string = BRAND_FIXTURES_DIR,
): Promise<BrandFixture[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const fixtures = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const fixtureDir = path.join(dir, entry.name);
        const raw = await readFile(
          path.join(fixtureDir, "fixture.json"),
          "utf8",
        );
        const result = brandFixtureSchema.safeParse(JSON.parse(raw));
        if (!result.success) {
          throw new Error(
            `Invalid fixture ${entry.name}: ${z.prettifyError(result.error)}`,
          );
        }
        if (result.data.id !== entry.name) {
          throw new Error(
            `Fixture id ${result.data.id} must match its folder ${entry.name}`,
          );
        }
        const sourceContent = await readFile(
          path.join(fixtureDir, result.data.source.file),
          "utf8",
        );
        return { ...result.data, sourceContent };
      }),
  );
  return fixtures.sort((a, b) => a.id.localeCompare(b.id));
}
