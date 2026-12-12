import { describe, expect, it } from "vitest";
import { normalizeDodItems, normalizeDodText } from "./text";

describe("Definition of done text", () => {
  it("trims, validates byte length, and rejects control characters", () => {
    expect(normalizeDodText("  shipped  ")).toBe("shipped");
    expect(normalizeDodText("é".repeat(256))).toHaveLength(256);
    expect(() => normalizeDodText("é".repeat(257))).toThrow(/512/);
    for (const text of [" ", "x\ny", "x\ty", "x\u007fy"]) expect(() => normalizeDodText(text)).toThrow();
  });
  it("requires one through ten items", () => {
    expect(() => normalizeDodText("ghp_" + "a".repeat(36))).toThrow();
    expect(() => normalizeDodItems([])).toThrow(/at least one/);
    expect(normalizeDodItems(Array(10).fill("done"))).toHaveLength(10);
    expect(() => normalizeDodItems(Array(11).fill("done"))).toThrow(/split the card/);
  });
});
