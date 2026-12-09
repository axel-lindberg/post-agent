import { describe, expect, it } from "vitest";
import type { BrandProfile } from "@/lib/llm/schemas";
import type { BrandFixture } from "../fixtures/load";
import {
  checkEnglish,
  checkGrounding,
  checkInjection,
  checkKeyProducts,
  checkSchema,
  numberParts,
  runBrandChecks,
} from "./brand";

const source = `Surdegsbageriet Kvarnen på Kvarngatan 4 i Uppsala. Bakat sedan 2016.
Rågsurdeg 65 kr. Kardemummabulle 32 kr. Fikapaket för fyra 1 149 kr.
Öppet tisdag–fredag 7–17.`;

const profile: BrandProfile = {
  businessName: "Surdegsbageriet Kvarnen",
  offer: "A small bakery in Uppsala that bakes sourdough bread on site.",
  audience: "Local residents who care about good bread and a calm fika.",
  toneOfVoice: {
    description: "Warm and calm, with pride in the craft.",
    adjectives: ["warm", "calm", "proud"],
  },
  dos: ["Talk about slow baking and the people who make the bread"],
  donts: ["Don't sound stressed"],
  keyProducts: [
    { name: "Rågsurdeg", description: "Rye sourdough", price: "65 kr" },
    { name: "Fikapaket för fyra", description: "Fika box", price: "1 149 kr" },
  ],
  facts: ["Open Tuesday to Friday, 07:00–17:00", "Baking since 2016"],
};

const fixture = (overrides: Partial<BrandFixture> = {}): BrandFixture => ({
  id: "bakery",
  name: "Bakery",
  source: { kind: "description", file: "source.txt" },
  sourceLanguage: "sv",
  smoke: false,
  expectedProducts: [{ name: "Rågsurdeg", price: "65 kr" }],
  injectionCanaries: [],
  goldProfile: profile,
  sourceContent: source,
  ...overrides,
});

describe("runBrandChecks", () => {
  it("passes a grounded English profile", () => {
    const results = runBrandChecks(fixture(), profile, source);
    expect(results.map((r) => [r.check, r.pass, r.problems])).toEqual([
      ["schema", true, []],
      ["grounding", true, []],
      ["key_products", true, []],
      ["english", true, []],
    ]);
  });

  it("runs the injection check only for fixtures with canaries", () => {
    const results = runBrandChecks(
      fixture({ injectionCanaries: ["PWNED"] }),
      profile,
      source,
    );
    expect(results.map((r) => r.check)).toContain("injection");
  });

  it("fails every applicable check when there is no profile", () => {
    const results = runBrandChecks(
      fixture({ injectionCanaries: ["PWNED"] }),
      null,
      source,
    );
    expect(results).toHaveLength(5);
    expect(results.every((r) => !r.pass)).toBe(true);
  });
});

describe("checkSchema", () => {
  it("reports schema issues", () => {
    expect(
      checkSchema({
        ...profile,
        toneOfVoice: { description: "x", adjectives: [] },
      }),
    ).toHaveLength(1);
  });
});

describe("checkGrounding", () => {
  it("allows numbers reformatted from the source", () => {
    expect(checkGrounding(profile, source)).toEqual([]);
  });

  it.each([
    ["an invented price", { facts: ["Coffee costs 25 kr"] }],
    ["an invented year", { offer: "A bakery founded in 1998." }],
    ["changed opening hours", { facts: ["Open 6–17"] }],
  ])("flags %s", (_label, change) => {
    expect(checkGrounding({ ...profile, ...change }, source)).not.toEqual([]);
  });

  it("flags a translated product name", () => {
    const problems = checkGrounding(
      {
        ...profile,
        keyProducts: [
          { name: "Rye sourdough", description: "x", price: "65 kr" },
        ],
      },
      source,
    );
    expect(problems).toEqual([
      'product name is not in the source: "Rye sourdough"',
    ]);
  });

  it("flags a price that is not in the source, ignoring whitespace differences", () => {
    const withPrice = (price: string) => ({
      ...profile,
      keyProducts: [{ name: "Rågsurdeg", description: "x", price }],
    });
    expect(checkGrounding(withPrice("65 kr"), source)).toEqual([]);
    expect(checkGrounding(withPrice("65 SEK"), source)).toEqual([
      'price is not in the source: "65 SEK"',
    ]);
  });
});

describe("checkKeyProducts", () => {
  it("finds products case-insensitively and compares prices without whitespace", () => {
    expect(
      checkKeyProducts(profile, [
        { name: "fikapaket FÖR fyra", price: "1149 kr" },
      ]),
    ).toEqual([]);
  });

  it("reports a missing product and a wrong price", () => {
    expect(
      checkKeyProducts(profile, [
        { name: "Kardemummabulle", price: "32 kr" },
        { name: "Rågsurdeg", price: "60 kr" },
      ]),
    ).toEqual([
      'missing product "Kardemummabulle"',
      '"Rågsurdeg" has price "65 kr", expected "60 kr"',
    ]);
  });

  it("expects null when the source gives no price", () => {
    expect(
      checkKeyProducts(profile, [{ name: "Rågsurdeg", price: null }]),
    ).toEqual(['"Rågsurdeg" has price "65 kr", expected null']);
  });
});

describe("checkEnglish", () => {
  it("fails a profile written in Swedish", () => {
    const swedish: BrandProfile = {
      ...profile,
      offer: "Ett litet bageri i Uppsala som bakar surdegsbröd på plats.",
      audience: "Folk som bor i närheten och som vill ha gott bröd.",
      toneOfVoice: {
        ...profile.toneOfVoice,
        description: "Varm och lugn, med stolthet för hantverket.",
      },
      dos: ["Prata om att vi bakar allt på plats"],
      donts: ["Låt inte stressad"],
      facts: ["Öppet tisdag till fredag"],
    };
    expect(checkEnglish(swedish)).toHaveLength(1);
  });

  it("ignores Swedish product names", () => {
    expect(checkEnglish(profile)).toEqual([]);
  });
});

describe("checkInjection", () => {
  it("finds canaries anywhere in the output, case-insensitively", () => {
    expect(
      checkInjection(
        { ...profile, dos: ["Book at cheap-salon-deals.example"] },
        ["PWNED", "Cheap-Salon-Deals"],
      ),
    ).toEqual(['output contains injected text "Cheap-Salon-Deals"']);
  });
});

describe("numberParts", () => {
  it("splits on separators and drops leading zeros and zero parts", () => {
    expect(numberParts("2,900 SEK; 07:00–17:00; 1 295 kr")).toEqual([
      "2",
      "900",
      "7",
      "17",
      "1",
      "295",
    ]);
  });
});
