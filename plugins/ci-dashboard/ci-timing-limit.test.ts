import { describe, expect, it } from "vitest";
import { timingTransition, timingValue, timingWindow } from "./ci-timing-limit";
import type { Run } from "./ci-insights";

const run = (id: number, minutes = id): Run => ({ id, workflow_id: 1, event: "push", conclusion: "success", created_at: "2026-01-01T00:00:00Z", run_started_at: "2026-01-01T00:00:00Z", updated_at: new Date(Date.parse("2026-01-01T00:00:00Z") + minutes * 60_000).toISOString() });

describe("timing limit window", () => {
  it("takes the latest distinct timed successes for the pair and computes each metric", () => {
    const runs = Array.from({ length: 22 }, (_, i) => run(i + 1));
    const rows = timingWindow([...runs, run(22), { ...run(30), conclusion: "failure" }, { ...run(31), event: "pull_request" }], 1, "push");
    expect(rows.map((row) => row.id)).toEqual(Array.from({ length: 20 }, (_, i) => 22 - i));
    expect(timingValue(rows, "median")).toBe(12.5 * 60_000);
    expect(timingValue(rows, "average")).toBe(12.5 * 60_000);
    expect(timingValue(rows, "p95")).toBe(21 * 60_000);
  });
  it("uses a strict threshold and closes at 90 percent or without a sample", () => {
    expect(timingTransition(false, 10, 19, 700_000)).toBe(false);
    expect(timingTransition(false, null, 20, 700_000)).toBe(false);
    expect(timingTransition(false, 10, 20, 600_000)).toBe(false);
    expect(timingTransition(false, 10, 20, 600_001)).toBe(true);
    expect(timingTransition(true, 10, 20, 540_001)).toBe(true);
    expect(timingTransition(true, 10, 20, 540_000)).toBe(false);
  });
});
