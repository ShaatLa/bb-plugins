import { describe, expect, it } from "vitest";
import { decideWindow } from "./window-check.js";
import type { RefreshResult } from "./orphan-manager.js";
import type { FreshObservation } from "./orphans.js";
const row = { regId: "run_a", useId: "use_a", leaseId: "lease_a", thread: "thread_a", reason: "deadline" };
function result(): RefreshResult { return { entries: [], at: 100, good: true, unchecked: [], uncheckedReasons: {}, observations: new Map(), lastRefresh: { at: 100, status: "complete", unchecked: [], uncheckedRows: [] }, accounting: { revStart: 1, revFinal: 1, leases: [] }, preparedReport: { ageMs: 0 } as RefreshResult["preparedReport"] }; }
function obs(state: FreshObservation["state"], extra: Partial<FreshObservation> = {}): FreshObservation { return { regId: row.regId, useId: row.useId, leaseId: row.leaseId, threadId: row.thread, entry: {} as FreshObservation["entry"], at: 100, state, groups: 1, members: 1, verdict: "live-thread", verdictReason: "live", launcherGone: true, ...extra }; }
const decide = (r: RefreshResult, leaseId?: string, caller?: string) => decideWindow({ hostId: "host_a", result: r, leaseId, caller });
describe("window decisions", () => {
  it("requires a complete refresh", () => { expect(decide(result()).clean).toBe(true); });
  it.each(["live-thread", "would-stop", "wait-launcher", "unknown"] as const)("blocks present groups with verdict %s", verdict => { const r = result(); r.observations.set(row.regId, obs("present", { verdict })); expect(decide(r)).toMatchObject({ clean: false, blockers: [{ kind: "processes-present", verdict }] }); });
  it.each(["pid-reuse", "shared-group"])("counts members in a conflict-only %s group", conflict => {
    const r = result();
    const member = { pid: 101, ppid: 1, pgid: 100, start: "example", startedAt: 1, sess: "example" };
    r.observations.set(row.regId, obs("present", { verdict: "unknown", verdictReason: conflict, groups: 0, members: 0, unconfirmed: 0, groupViews: [{ pgid: 100, origin: "launcher", conflict, members: [member, { ...member, pid: 102 }] }] }));
    expect(decide(r)).toMatchObject({ clean: false, blockers: [{ kind: "processes-present", reason: conflict, groups: 1, members: 2, unconfirmed: 0 }] });
  });
  it("distinguishes confirmed missing proofs and rejected proofs", () => {
    const r = result(); r.observations.set(row.regId, obs("unknown", { reason: "no-proof", proofState: "missing" })); expect(decide(r)).toMatchObject({ clean: true, notes: [{ reason: "no-proof" }] });
    r.observations.set(row.regId, obs("unknown", { reason: "no-proof", proofState: "ok", proofRejected: "proof-mismatch" })); expect(decide(r).refusal?.code).toBe("partial");
    r.observations.set(row.regId, obs("gone", { proofRejected: "proof-mismatch" })); expect(decide(r).refusal?.code).toBe("partial");
    r.observations.set(row.regId, obs("present", { proofRejected: "proof-mismatch" })); expect(decide(r).blockers[0]?.kind).toBe("processes-present");
  });
  it("orders refusals and uses the five minute boundary", () => {
    const r = result(); r.good = false; r.at = 0; r.reason = "sweep-busy"; expect(decide(r).refusal?.code).toBe("sweep-busy");
    r.reason = "timeout"; expect(decide(r).refusal).toEqual({ code: "report-stale", detail: "timeout" }); r.at = 100; r.preparedReport!.ageMs = 120000; expect(decide(r)).toMatchObject({ at: 100, refusal: { code: "probe-failed", detail: "timeout" } }); r.preparedReport!.ageMs = 300000; expect(decide(r).refusal?.code).toBe("probe-failed");
    r.preparedReport!.ageMs = 300001; r.accounting!.revFinal++; expect(decide(r)).toMatchObject({ at: 100, refusal: { code: "report-stale", detail: "timeout" } }); r.good = true; expect(decide(r).refusal?.code).toBe("changed-during-check"); r.lastRefresh.uncheckedRows = [row]; expect(decide(r).refusal?.code).toBe("partial");
    r.lastRefresh.uncheckedRows = []; expect(decide(r).refusal?.code).toBe("changed-during-check"); delete r.accounting; expect(decide(r).refusal).toEqual({ code: "probe-failed", detail: "internal" });
  });
  it("does not refuse a good refresh because the prior report was old", () => {
    const r = result(); r.preparedReport!.ageMs = 300001;
    expect(decide(r)).toMatchObject({ clean: true, at: 100 });
  });
  it("exempts only live uses in the caller's selected lease", () => {
    const r = result(); r.accounting!.leases = [{ id: row.leaseId, pool: "heavy", holderThreadId: row.thread, uses: [{ id: row.useId, threadId: row.thread }] }, { id: "other", pool: "service", holderThreadId: row.thread, uses: [] }]; r.lastRefresh.uncheckedRows = [row]; r.observations.set(row.regId, obs("present"));
    expect(decide(r, row.leaseId, row.thread)).toMatchObject({ unchecked: [], blockers: [{ kind: "lease", leaseId: "other" }] }); expect(decide(r, row.leaseId, "other").refusal?.code).toBe("partial"); r.accounting!.leases[0]!.uses = []; expect(decide(r, row.leaseId, row.thread).refusal?.code).toBe("partial");
  });
  it("considers every observation beyond the report display cap", () => {
    const r = result();
    for (let i = 0; i < 101; i++) r.observations.set(`run_${i}`, obs("gone", { regId: `run_${i}` }));
    r.observations.set("run_101", obs("present", { regId: "run_101", verdict: "would-stop" }));
    expect(decide(r)).toMatchObject({ clean: false, blockers: [{ regId: "run_101", verdict: "would-stop" }] });
  });
  it("treats an unchecked registration as unchecked even if an observation is present", () => {
    const r = result(); r.lastRefresh.uncheckedRows = [row]; r.observations.set(row.regId, obs("present"));
    expect(decide(r)).toMatchObject({ clean: false, blockers: [], refusal: { code: "partial" }, unchecked: [row] });
  });
  it("decides different caller exemptions against one unchanged result", () => {
    const r = result(); r.accounting!.leases = [{ id: row.leaseId, pool: "heavy", holderThreadId: row.thread, uses: [{ id: row.useId, threadId: row.thread }] }];
    r.observations.set(row.regId, obs("present"));
    expect(decide(r, row.leaseId, row.thread).clean).toBe(true);
    expect(decide(r, undefined, "thread_b").blockers).toHaveLength(2);
    expect(r.observations.size).toBe(1); expect(r.accounting!.leases).toHaveLength(1);
  });
  it("refuses a validated lease that disappeared or whose accounting changed before the probe", () => {
    const r = result();
    expect(decideWindow({ hostId: "host_a", result: r, leaseId: row.leaseId, caller: row.thread, validationRev: 1 })).toMatchObject({ clean: false, refusal: { code: "changed-during-check" } });
    r.accounting!.leases = [{ id: row.leaseId, pool: "heavy", holderThreadId: row.thread, uses: [] }];
    r.accounting!.revEntry = 0;
    expect(decideWindow({ hostId: "host_a", result: r, leaseId: row.leaseId, caller: row.thread, validationRev: 0 })).toMatchObject({ clean: false, refusal: { code: "changed-during-check" } });
    r.accounting!.revEntry = 1;
    expect(decideWindow({ hostId: "host_a", result: r, leaseId: row.leaseId, caller: row.thread, validationRev: 1 }).clean).toBe(true);
  });
  it("gives identical decisions to callers sharing frozen accounting", () => {
    const r = result(); r.accounting!.leases = [{ id: row.leaseId, pool: "heavy", holderThreadId: row.thread, uses: [] }];
    const a = decideWindow({ hostId: "host_a", result: r, leaseId: row.leaseId, caller: row.thread, validationRev: 0 });
    const b = decideWindow({ hostId: "host_a", result: r, leaseId: row.leaseId, caller: row.thread, validationRev: 1 });
    expect(a).toEqual(b);
  });
  it("blocks an ended sibling use even while the selected lease stays exempt", () => {
    const r = result(); r.accounting!.leases = [{ id: row.leaseId, pool: "heavy", holderThreadId: row.thread, uses: [{ id: row.useId, threadId: row.thread }] }];
    r.observations.set("ended", obs("present", { regId: "ended", useId: "use_ended", verdict: "would-stop" }));
    expect(decide(r, row.leaseId, row.thread)).toMatchObject({ clean: false, blockers: [{ kind: "processes-present", useId: "use_ended", verdict: "would-stop" }] });
  });
  it.each(["proof-unreadable", "proof-invalid", "proof-mismatch", "leader-outside-window", "no-proof"])("treats unverified %s as unchecked", reason => {
    const r = result(); r.observations.set(row.regId, obs("unknown", { reason }));
    expect(decide(r)).toMatchObject({ clean: false, refusal: { code: "partial" }, unchecked: [{ reason }] });
  });
  it("never returns clean for failed prerequisites", () => { for (let bits = 0; bits < 128; bits++) { const r = result(); r.good = !(bits & 1); if (bits & 2) r.reason = "sweep-busy"; if (bits & 4) r.preparedReport!.ageMs = 300001; if (bits & 8) r.lastRefresh.uncheckedRows = [row]; if (bits & 16) r.observations.set(row.regId, obs("unknown", { reason: "no-proof" })); if (bits & 32) r.accounting!.revFinal++; if (bits & 64) r.accounting!.leases.push({ id: "lease_b", pool: "service", holderThreadId: "thread_b", uses: [] }); const v = decide(r); if (v.clean) expect(bits & (1 | 2 | 8 | 16 | 32 | 64)).toBe(0); } });
});
