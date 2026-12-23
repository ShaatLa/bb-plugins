import { describe, expect, it } from "vitest";
import { truncateTitle } from "../../shared/first-words";
import { THREAD_NAME_MAX } from "./thread-label";

describe("truncateTitle", () => {
  it("keeps a short title and one exactly at the limit", () => {
    expect(truncateTitle("Example title", THREAD_NAME_MAX)).toBe("Example title");
    const exact = "x".repeat(THREAD_NAME_MAX - 5) + " word";
    expect(exact).toHaveLength(THREAD_NAME_MAX);
    expect(truncateTitle(exact, THREAD_NAME_MAX)).toBe(exact);
  });

  it("cuts a long title at a word boundary and stays within the limit", () => {
    const out = truncateTitle("Implement the staffing summary for the example card", THREAD_NAME_MAX);
    expect(out).toBe("Implement the staffing summary for the…");
    expect(out.length).toBeLessThanOrEqual(THREAD_NAME_MAX);
    expect(truncateTitle("Implement the staffing summary for the example card", 12)).toBe("Implement…");
  });

  it("cuts inside a single long word", () => {
    expect(truncateTitle("a".repeat(60), THREAD_NAME_MAX)).toBe("a".repeat(THREAD_NAME_MAX - 1) + "…");
  });

  it("treats a space right after the cut as a boundary", () => {
    expect(truncateTitle("abcd efgh ijkl", 10)).toBe("abcd efgh…");
  });
});
