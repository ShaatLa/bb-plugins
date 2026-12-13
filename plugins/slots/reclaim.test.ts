import { describe, expect, it } from "vitest";
import { DAY, RUN_MAX, RUN_TTL_MS, emptyRegistry, reclaim, type RunEntry } from "./orphans.js";
const now = 100 * DAY;
function entry(id: string, phase: RunEntry["phase"], patch: Partial<RunEntry> = {}): RunEntry {
  return { regId: id, hostId: "host_example", threadId: "thread_example", useId: id, leaseId: id, issuedAt: now - 100, expiresAt: now + DAY, phase, groups: [], nextCheckAt: null, reason: "registered", checks: 0, ...patch };
}
describe("registration reclaim", () => {
  it("deletes past-retention rows in every phase and audits only previously unexpired phases", () => {
    const registry = emptyRegistry();
    const old = ["issued", "bound", "unbound", "expired", "clean"].map(phase => entry(phase, phase as RunEntry["phase"], { expiresAt: now - RUN_TTL_MS }));
    const clean = entry("old-clean", "clean", { issuedAt: now - DAY - 1 });
    const protectedRow = entry("retained", "bound");
    registry.entries.push(...old, clean, protectedRow);
    expect(reclaim(registry, "host_example", now).expired.map(e => e.regId)).toEqual(["issued", "bound", "unbound"]);
    expect(registry.entries).toEqual([protectedRow]);
    expect(protectedRow.phase).toBe("bound");
  });
  it("retains a full mixture of live and evidence-bearing expired or unbound rows", () => {
    const registry = emptyRegistry();
    const retained = ["bound", "expired", "unbound"].map(phase => entry(phase, phase as RunEntry["phase"], { expiresAt: now - RUN_TTL_MS + 1, groups: [{ pgid: 3, origin: "launcher", leaderStart: null, startedAt: 0, members: [] }] }));
    registry.entries.push(...retained, ...Array.from({ length: RUN_MAX - retained.length }, (_, n) => entry(`live-${n}`, "issued")));
    expect(reclaim(registry, "host_example", now).expired).toEqual([]);
    expect(registry.entries).toHaveLength(RUN_MAX);
    for (const row of retained) expect(registry.entries).toContain(row);
  });
  it("removes the oldest eligible clean row first without changing phases", () => {
    const registry = emptyRegistry();
    const oldest = entry("oldest", "clean", { issuedAt: now - 1000 });
    const newer = entry("newer", "unbound", { issuedAt: now - 500 });
    registry.entries.push(oldest, newer, ...Array.from({ length: RUN_MAX - 2 }, (_, n) => entry(`live-${n}`, "bound")));
    reclaim(registry, "host_example", now);
    expect(registry.entries).not.toContain(oldest);
    expect(registry.entries).toContain(newer); expect(newer.phase).toBe("unbound");
  });
  it("reclaims the oldest evidence-free row only at capacity and preserves live and retained evidence", () => {
    const registry = emptyRegistry();
    const removable = entry("discard", "unbound", { issuedAt: 1 });
    const evidence = entry("evidence", "expired", { groups: [{ pgid: 2, origin: "launcher", leaderStart: null, startedAt: 0, members: [] }] });
    registry.entries.push(removable, evidence, ...Array.from({ length: RUN_MAX - 2 }, (_, n) => entry(`live-${n}`, "issued")));
    expect(reclaim(registry, "host_example", now).expired).toEqual([]);
    expect(registry.entries).toHaveLength(RUN_MAX - 1);
    expect(registry.entries).toContain(evidence);
    expect(registry.entries).not.toContain(removable);
    expect(evidence.phase).toBe("expired");
  });
});
