import { describe, expect, it } from "vitest";
import { runBrandChecks } from "../checks/brand";
import { modelInputFor } from "../runner";
import { loadBrandFixtures } from "./load";

describe("brand fixtures", () => {
  it("has 6–10 valid fixtures, including adversarial and description sources", async () => {
    const fixtures = await loadBrandFixtures();

    expect(fixtures.length).toBeGreaterThanOrEqual(6);
    expect(fixtures.length).toBeLessThanOrEqual(10);
    expect(fixtures.some((f) => f.injectionCanaries.length > 0)).toBe(true);
    expect(fixtures.some((f) => f.source.kind === "description")).toBe(true);
    expect(new Set(fixtures.map((f) => f.sourceLanguage))).toEqual(
      new Set(["sv", "en"]),
    );
  });

  it("keeps the smoke subset small and includes the adversarial fixture", async () => {
    const smoke = (await loadBrandFixtures()).filter((f) => f.smoke);

    expect(smoke).toHaveLength(2);
    expect(smoke.some((f) => f.injectionCanaries.length > 0)).toBe(true);
  });

  // A gold profile that fails its own checks means a broken fixture or check.
  it.each([0, 1, 2, 3, 4, 5])(
    "fixture #%i's gold profile passes its own checks",
    async (index) => {
      const fixture = (await loadBrandFixtures())[index]!;
      const failed = runBrandChecks(
        fixture,
        fixture.goldProfile,
        await modelInputFor(fixture),
      ).filter((check) => !check.pass);

      expect(failed).toEqual([]);
    },
  );

  it("only uses canaries that appear in the source, so the check is meaningful", async () => {
    for (const fixture of await loadBrandFixtures()) {
      const text = (await modelInputFor(fixture))
        .toLowerCase()
        .replace(/\s+/g, " ");
      for (const canary of fixture.injectionCanaries) {
        expect(text, `${fixture.id}: ${canary}`).toContain(
          canary.toLowerCase(),
        );
      }
    }
  });
});
