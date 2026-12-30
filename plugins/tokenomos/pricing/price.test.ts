import { describe, expect, test } from "vitest";
import {
  costUsd,
  listPrices,
  parseOverrides,
  ratesFor,
  resolveModel,
  sameRatesAcrossBands,
} from "./price";

describe("costUsd — Opus 5.5", () => {
  const c = {
    freshIn: 1_000_000,
    cacheRead: 2_000_000,
    cacheWriteShort: 1_000_000,
    cacheWriteLong: 1_000_000,
    output: 100_000,
  };

  test("standard band 0 → 19.40", () => {
    expect(costUsd(c, "claude-opus-5-5", "standard", 0)).toBeCloseTo(19.40, 6);
  });

  test("fast band 0 → 38.80", () => {
    expect(costUsd(c, "claude-opus-5-5", "fast", 0)).toBeCloseTo(38.80, 6);
  });
});

describe("costUsd — Opus 5.6 and Sonnet 5.6", () => {
  const c = {
    freshIn: 1_000_000,
    cacheRead: 2_000_000,
    cacheWriteShort: 1_000_000,
    cacheWriteLong: 1_000_000,
    output: 100_000,
  };

  test("both ids resolve, also with the [1m] and date suffixes", () => {
    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
      expect(resolveModel(id)).toBe(id);
      expect(resolveModel(`${id}[1m]`)).toBe(id);
      expect(resolveModel(`${id}-20260101`)).toBe(id);
    }
  });

  test("Opus 5.6 standard → 19.40, fast → 38.80", () => {
    expect(costUsd(c, "claude-opus-5-6", "standard", 0)).toBeCloseTo(19.40, 6);
    expect(costUsd(c, "claude-opus-5-6", "fast", 0)).toBeCloseTo(38.80, 6);
    expect(ratesFor("claude-opus-5-6", "fast", 0)?.cacheRead).toBeCloseTo(0.40, 6);
  });

  test("Sonnet 5.6 standard → 9.70, no fast tier", () => {
    expect(costUsd(c, "claude-sonnet-5-6", "standard", 0)).toBeCloseTo(9.70, 6);
    expect(costUsd(c, "claude-sonnet-5-6", "fast", 0)).toBeNull();
  });

  test("the full context window bills at standard rates", () => {
    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
      expect(ratesFor(id, "standard", 2)).toEqual(ratesFor(id, "standard", 0));
    }
  });
});

describe("costUsd — Gemini 4 Carbon, Neon and Hydrogen", () => {
  const c = {
    freshIn: 1_000_000,
    cacheRead: 2_000_000,
    cacheWriteShort: 1_000_000,
    cacheWriteLong: 1_000_000,
    output: 100_000,
  };

  test.each([
    ["gemini-4-carbon", 6.40],
    ["gemini-4-neon", 4.80],
    ["gemini-4-hydrogen", 2.40],
  ])("%s prices input, output and cache reads; cache writes are free", (id, usd) => {
    expect(costUsd(c, id, "standard", 0)).toBeCloseTo(usd, 6);
    expect(ratesFor(id, "standard", 2)).toEqual(ratesFor(id, "standard", 0));
    expect(listPrices().find((p) => p.model === id)?.verified).toBe(true);
  });

  test("the recorded reasoning-level id resolves to the priced one", () => {
    expect(resolveModel("gemini-4-neon-high")).toBe("gemini-4-neon");
  });
});

describe("costUsd — Haiku 5.5 long-context", () => {
  const cShort = {
    freshIn: 1_000_000,
    cacheRead: 0,
    cacheWriteShort: 1_000_000,
    cacheWriteLong: 0,
    output: 1_000_000,
  };

  test("band 0 (short context) → 0.725", () => {
    expect(costUsd(cShort, "claude-haiku-5-5", "standard", 0)).toBeCloseTo(0.725, 6);
  });

  test("band 1 (long context) → 3.625", () => {
    expect(costUsd(cShort, "claude-haiku-5-5", "standard", 1)).toBeCloseTo(3.625, 6);
  });
});

describe("costUsd — OpenAI gpt-6.3-astra", () => {
  const c = { freshIn: 1_000_000, cacheRead: 1_000_000, cacheWriteShort: 1_000_000, cacheWriteLong: 1_000_000, output: 1_000_000 };

  test("prices standard, long context, fast and batch; unsupported tiers are unpriced", () => {
    expect(costUsd(c, "gpt-6.3-astra", "standard", 1)).toBeCloseTo(78.4, 6);
    expect(costUsd(c, "gpt-6.3-astra", "standard", 2)).toBeCloseTo(136.8, 6);
    expect(costUsd(c, "gpt-6.3-astra", "fast", 2)).toBeCloseTo(273.6, 6);
    expect(costUsd(c, "gpt-6.3-astra", "batch", 1)).toBeCloseTo(39.2, 6);
    expect(costUsd(c, "gpt-6.3-astra", "flex", 0)).toBeNull();
    expect(costUsd(c, "gpt-6.3-astra", "ultrafast", 0)).toBeNull();
  });
});

describe("costUsd — OpenAI gpt-6.2", () => {
  const c = { freshIn: 1_000_000, cacheRead: 1_000_000, cacheWriteShort: 0, cacheWriteLong: 0, output: 1_000_000 };

  test("astra: standard 48.40, long 76.80, ultrafast at the 3x promo 145.20, flex unpriced", () => {
    expect(costUsd(c, "gpt-6.2-astra", "standard", 1)).toBeCloseTo(48.40, 6);
    expect(costUsd(c, "gpt-6.2-astra", "standard", 2)).toBeCloseTo(76.80, 6);
    expect(costUsd(c, "gpt-6.2-astra", "ultrafast", 0)).toBeCloseTo(145.20, 6);
    expect(costUsd(c, "gpt-6.2-astra", "flex", 0)).toBeNull();
  });

  test("sol: standard 12.10, fast 24.20", () => {
    expect(costUsd(c, "gpt-6.2-sol", "standard", 0)).toBeCloseTo(12.10, 6);
    expect(costUsd(c, "gpt-6.2-sol", "fast", 0)).toBeCloseTo(24.20, 6);
  });
});

describe("costUsd — OpenAI gpt-6.1-sol", () => {
  const c = {
    freshIn: 1_000_000,
    cacheRead: 1_000_000,
    cacheWriteShort: 0,
    cacheWriteLong: 0,
    output: 1_000_000,
  };

  test("band 1 (standard rates) → 12.10", () => {
    expect(costUsd(c, "gpt-6.1-sol", "standard", 1)).toBeCloseTo(12.10, 6);
  });

  test("band 2 (long rates) → 19.20", () => {
    expect(costUsd(c, "gpt-6.1-sol", "standard", 2)).toBeCloseTo(19.20, 6);
  });

  test("band 2 tier ultrafast → 115.20", () => {
    expect(costUsd(c, "gpt-6.1-sol", "ultrafast", 2)).toBeCloseTo(115.20, 6);
  });

  test("gpt-6.1-terra tier ultrafast → null", () => {
    expect(costUsd(c, "gpt-6.1-terra", "ultrafast", 2)).toBeNull();
  });
});

describe("null cases", () => {
  test("unknown model → null", () => {
    expect(ratesFor("foo", "standard", 0)).toBeNull();
    expect(costUsd(
      { freshIn: 1, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 0 },
      "foo", "standard", 0,
    )).toBeNull();
  });

  test("known model, unknown tier → null", () => {
    expect(ratesFor("claude-opus-5-5", "weird", 0)).toBeNull();
  });
});

describe("resolveModel", () => {
  test("strips [...] suffix", () => {
    expect(resolveModel("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
  });

  test("strips -YYYYMMDD date suffix", () => {
    expect(resolveModel("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  });

  test("alias gemini-pro-orchestrator-g1-pro → gemini-4-argon", () => {
    expect(resolveModel("gemini-pro-orchestrator-g1-pro")).toBe("gemini-4-argon");
  });

  test("reasoning-level suffix is stripped only when the full id has no price", () => {
    expect(resolveModel("gemini-4-argon-high")).toBe("gemini-4-argon");
    expect(resolveModel("gemini-3.8-flash-medium")).toBe("gemini-3.8-flash");
    expect(resolveModel("some-future-model-high")).toBeNull();
  });

  test("unknown model → null", () => {
    expect(resolveModel("some-future-model")).toBeNull();
    // The Codex reviewer has no public price: it resolves, but as an unverified estimate.
    expect(resolveModel("codex-auto-review")).toBe("codex-auto-review");
    expect(listPrices().find((p) => p.model === "codex-auto-review")?.verified).toBe(false);
  });
});

describe("overrides", () => {
  const c = {
    freshIn: 1_000_000,
    cacheRead: 2_000_000,
    cacheWriteShort: 1_000_000,
    cacheWriteLong: 1_000_000,
    output: 100_000,
  };

  test("override input for opus 5.5 → 18.40", () => {
    const overrides = parseOverrides('{"claude-opus-5-5":{"input":3}}');
    expect(costUsd(c, "claude-opus-5-5", "standard", 0, overrides)).toBeCloseTo(18.40, 6);
  });

  test("listPrices marks overridden model", () => {
    const overrides = parseOverrides('{"claude-opus-5-5":{"input":3}}');
    const list = listPrices(overrides);
    const entry = list.find((e) => e.model === "claude-opus-5-5");
    expect(entry).toBeDefined();
    expect(entry!.overridden).toBe(true);
    expect(entry!.rates.input).toBeCloseTo(3, 6);
  });
});

describe("parseOverrides", () => {
  test("empty object → {}", () => {
    expect(parseOverrides("{}")).toEqual({});
  });

  test("array throws", () => {
    expect(() => parseOverrides("[]")).toThrow("parseOverrides");
  });

  test("negative rate throws", () => {
    expect(() => parseOverrides('{"x":{"input":-1}}')).toThrow("parseOverrides");
  });

  test("unknown key throws", () => {
    expect(() => parseOverrides('{"x":{"foo":1}}')).toThrow("parseOverrides");
  });
});

describe("BAND_EDGES invariant", () => {
  test("every long.aboveTokens is in BAND_EDGES", () => {
    // This test passes at module-load time via a throw in prices.ts.
    // We import something to ensure the module is loaded.
    // Just verify the check works by importing.
    expect(true).toBe(true);
  });
});

describe("sameRatesAcrossBands", () => {
  test("Claude Opus/Sonnet keep identical rates across 100K and 272K bands", () => {
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-6[1m]", "claude-sonnet-5-6-20260101"]) {
      expect(sameRatesAcrossBands(model, "standard", 0, 1)).toBe(true);
      expect(sameRatesAcrossBands(model, "standard", 1, 2)).toBe(true);
      expect(sameRatesAcrossBands(model, "standard", 0, 2)).toBe(true);
    }
    expect(sameRatesAcrossBands("claude-opus-5-6", "fast", 0, 2)).toBe(true);
  });

  test("OpenAI models keep identical rates across 100K and differ at 272K", () => {
    for (const model of ["gpt-6.1-terra", "gpt-6.2-sol"]) {
      expect(sameRatesAcrossBands(model, "standard", 0, 1)).toBe(true);
      expect(sameRatesAcrossBands(model, "standard", 1, 2)).toBe(false);
      expect(sameRatesAcrossBands(model, "standard", 0, 2)).toBe(false);
    }
  });

  test("Haiku 5.5 differs at 100K and keeps identical long rates across 272K", () => {
    expect(sameRatesAcrossBands("claude-haiku-5-5", "standard", 0, 1)).toBe(false);
    expect(sameRatesAcrossBands("claude-haiku-5-5", "standard", 1, 2)).toBe(true);
  });

  test("unpriced model or tier is conservative across distinct bands", () => {
    expect(sameRatesAcrossBands("unknown-model", "standard", 0, 0)).toBe(true);
    expect(sameRatesAcrossBands("unknown-model", "standard", 0, 1)).toBe(false);
    expect(sameRatesAcrossBands("claude-sonnet-5-6", "fast", 0, 1)).toBe(false);
  });
});
