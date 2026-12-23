import { describe, expect, it } from "vitest";
import type { TaskThread } from "./contract.js";
import { evaluateThreadHealth, threadHealthJson } from "./thread-health.js";

const T0 = Date.parse("2026-10-28T10:00:00.000Z");
const iso = (minutesAgo: number) => new Date(T0 - minutesAgo * 60_000).toISOString();

function link(threadId: string, liveStatus: TaskThread["liveStatus"], updatedAt: string): TaskThread {
  return { id: `id_${threadId}`, taskId: "task", threadId, presetName: "p", title: `Title ${threadId}`, liveStatus, attachedAt: iso(500), updatedAt, role: null, historicalLead: false };
}

describe("thread health", () => {
  it("reports failed threads only", () => {
    const health = evaluateThreadHealth("in_progress", [link("thr_f", "failed", iso(5)), link("thr_a", "idle", iso(300))]);
    expect(health).toEqual({ failed: [{ threadId: "thr_f", title: "Title thr_f", failedAt: iso(5) }] });
    expect(threadHealthJson(health)).toEqual({ failed: ["thr_f"] });
  });

  it("hides failed threads on finished tasks", () => {
    expect(evaluateThreadHealth("done", [link("thr_f", "failed", iso(5))]).failed).toEqual([]);
  });
});
