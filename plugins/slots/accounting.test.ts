import { describe, expect, it } from "vitest";
import { changedAccountingHosts } from "./server.js";
import type { Effect, Lease, State } from "./contract.js";
import { DEFAULT_SETTINGS } from "./contract.js";
import { apply, initialState } from "./core/index.js";

const lease = (id: string, hostId = "host_a", pool = "heavy"): Lease => ({ id, requestId: `request_${id}`, hostId, pool: pool as Lease["pool"], slotIndex: 0, ownerThreadId: "thread_a", holderThreadId: "thread_a", job: "test", estMs: 1000, grantedAt: 1, lastHeartbeatAt: 1, expiresAt: 1000, warnedAt: null, uses: [] });
const state = (...leases: Lease[]) => ({ leases, requests: [] }) as unknown as State;
const use = { id: "use_a", threadId: "thread_a", startedAt: 1, expiresAt: 1000 };
const changed = (a: State, b: State, effects: Effect[] = []) => changedAccountingHosts(a, b, effects);

describe("accounting inventory revisions", () => {
  it.each(["heavy", "service", "local-model"])("counts inventory changes in %s", pool => {
    const a = lease("lease_a", "host_a", pool), b = lease("lease_b", "host_b");
    const empty = state(b), present = state(a, b);
    expect(changed(empty, present)).toEqual(["host_a"]);
    expect(changed(present, empty)).toEqual(["host_a"]);
    const withUse = state({ ...a, uses: [use] }, b);
    expect(changed(present, withUse)).toEqual(["host_a"]);
    expect(changed(withUse, present)).toEqual(["host_a"]);
    expect(changed(present, state({ ...a, holderThreadId: "thread_b" }, b))).toEqual(["host_a"]);
    expect(changed(present, state({ ...a, pool: pool === "service" ? "heavy" : "service" }, b))).toEqual(["host_a"]);
  });
  it("counts a grant even if the lease ends in the same transition", () => {
    const a = state(lease("other", "host_b"));
    const effects = [{ type: "audit", event: { type: "grant", hostId: "host_a", seq: 1, at: 1 } }] as Effect[];
    expect(changed(a, a, effects)).toEqual(["host_a"]);
  });
  it("ignores time, ordering, queue and non-grant audit changes", () => {
    const a = lease("lease_a"); a.uses = [use, { ...use, id: "use_b" }];
    const b = structuredClone(a); b.lastHeartbeatAt = 200; b.expiresAt = 5000; b.uses!.reverse(); b.uses![0]!.expiresAt = 9000;
    const first = state(a), second = state(b); second.requests = [{ id: "queued" }] as State["requests"];
    const effects = ["release", "use-expired", "gate"].map(type => ({ type: "audit", event: { type, hostId: "host_a", seq: 1, at: 1 } })) as Effect[];
    expect(changed(first, second, effects)).toEqual([]);
  });
  it("ignores real queue-only acquire, cancellation and expired-use audit events", () => {
    const settings = structuredClone(DEFAULT_SETTINGS), initial = initialState();
    const queued = apply(initial, { type: "acquire", threadId: "thread_a", hostId: "host_a", pool: "heavy", job: "test", estMs: 60000 }, { now: 0, settings });
    expect(queued.result).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect(changed(initial, queued.state, queued.effects)).toEqual([]);
    const canceled = apply(queued.state, { type: "release", threadId: "thread_a", all: true }, { now: 1, settings });
    expect(canceled.result.ok).toBe(true); expect(changed(queued.state, canceled.state, canceled.effects)).toEqual([]);
    const expired = apply(queued.state, { type: "tick" }, { now: 600000, settings });
    expect(expired.effects).toEqual(expect.arrayContaining([expect.objectContaining({ type: "audit", event: expect.objectContaining({ type: "use-expired" }) }), expect.objectContaining({ type: "audit", event: expect.objectContaining({ type: "release" }) })]));
    expect(changed(queued.state, expired.state, expired.effects)).toEqual([]);
  });
});
