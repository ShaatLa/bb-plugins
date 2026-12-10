import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, OBSERVER_EVENTS, type Effect, type Input, type ObserverEvent, type Settings, type Transition } from "../contract.js";
import { apply, initialState, observerRecipient, validateSettings } from "./index.js";

const minute = 60_000;
type Notify = Extract<Effect, { type: "notify" }>;
const notices = (t: Transition, reason?: string): Notify[] => t.effects.filter((e): e is Notify => e.type === "notify" && (reason === undefined || e.reason === reason));
const summary = (t: Transition, reason?: string) => notices(t, reason).map(e => `${e.reason}:${e.threadId}${e.observer ? `:${e.observer.via}` : ""}`);
function harness(overrides: Partial<Settings> = {}) {
  let state = initialState(), now = 0;
  const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), idleLeaseMinutes: 10, ...overrides };
  const send = (input: Input): Transition => { const result = apply(state, input, { now, settings }); state = result.state; return result; };
  const sample = (memFreePct = 50, load1 = 1) => send({ type: "gateSample", hostId: "h", memFreePct, load1, at: now });
  const open = () => { sample(); now += 15_000; return sample(); };
  const usage = (startAt: number, endAt: number, cores = 4, threadIds = ["x"]) => { now = endAt; return send({ type: "usage", hostId: "h", startAt, endAt, cores: undefined, valid: true, unknownCores: 0, subjects: [{ key: "/repo", threadIds, cores }] } as Extract<Input, { type: "usage" }>); };
  const lease = (threadId = "owner") => { send({ type: "request", threadId, hostId: "h", pool: "heavy", job: "suite", estMs: minute }); open(); return state.leases.find(l => l.ownerThreadId === threadId)!; };
  return { send, sample, open, usage, lease, settings, get state() { return state; }, get now() { return now; }, set now(n: number) { now = n; } };
}
const ROLLOUT_KINDS = ["warn", "expire", "revoke", "queue-wait", "gate-hold", "idle-lease", "clock-resync"] as const;

describe("observer recipient choice", () => {
  const base = (over: Partial<Settings> = {}) => ({ ...structuredClone(DEFAULT_SETTINGS), ...over });
  it("takes the kind's own recipient, else the general observer, else nobody", () => {
    const settings = base({ observerThreadId: "general", observerEventThreads: { "unleased-load": "thr_a", expire: "thr_b" } });
    expect(observerRecipient(settings, "unleased-load")).toEqual({ threadId: "thr_a", via: "event-setting" });
    expect(observerRecipient(settings, "expire")).toEqual({ threadId: "thr_b", via: "event-setting" });
    expect(observerRecipient(settings, "warn")).toEqual({ threadId: "general", via: "general-observer" });
    expect(observerRecipient(base({ observerEventThreads: { warn: "thr_a" } }), "expire")).toBeNull();
    expect(observerRecipient(base({ observerEventThreads: { warn: "thr_a" } }), "warn")).toEqual({ threadId: "thr_a", via: "event-setting" });
  });
  it("sends the seven rollout kinds to the project manager and the other two to the general observer", () => {
    const settings = base({ observerThreadId: "general", observerEventThreads: Object.fromEntries(ROLLOUT_KINDS.map(event => [event, "thr_routed"])) });
    for (const event of ROLLOUT_KINDS) expect(observerRecipient(settings, event)).toEqual({ threadId: "thr_routed", via: "event-setting" });
    for (const event of ["unleased-load", "placement-digest"] as const) expect(observerRecipient(settings, event)).toEqual({ threadId: "general", via: "general-observer" });
  });
  it("sends nothing for a kind switched off in observerEvents, routed or not", () => {
    const settings = base({ observerThreadId: "general", observerEvents: ["warn"], observerEventThreads: { expire: "thr_b", warn: "thr_a" } });
    expect(observerRecipient(settings, "expire")).toBeNull();
    expect(observerRecipient(settings, "revoke")).toBeNull();
    expect(observerRecipient(settings, "warn")?.threadId).toBe("thr_a");
  });
  it("is covered for every kind", () => {
    const settings = base({ observerThreadId: "general", observerEvents: [...OBSERVER_EVENTS], observerEventThreads: { grant: "thr_a" } });
    for (const event of OBSERVER_EVENTS) expect(observerRecipient(settings, event)?.threadId).toBe(event === "grant" ? "thr_a" : "general");
  });
  it("rejects a malformed route map in settings", () => {
    expect(validateSettings(base({ observerEventThreads: { warn: "thr_a" } }))).toBeNull();
    expect(validateSettings(base({ observerEventThreads: { nope: "thr_a" } as never }))).not.toBeNull();
    expect(validateSettings(base({ observerEventThreads: { warn: " " } }))).not.toBeNull();
  });
});

describe("observer copies in the engine", () => {
  const routes: Partial<Settings> = { observerThreadId: "general", observerEventThreads: { "unleased-load": "thr_a", expire: "thr_b" } };
  it("sends unleased-load to one recipient, expire to another and a kind without a route to the general observer", () => {
    const h = harness(routes);
    h.usage(0, 0);
    const load = h.usage(0, 120_000);
    expect(summary(load, "unleased-load").sort()).toEqual(["unleased-load:thr_a:event-setting", "unleased-load:x"]);
    const lease = h.lease();
    h.now = lease.expiresAt - h.settings.heartbeatIntervalMs + 1;
    expect(summary(h.send({ type: "tick" }), "warn").sort()).toEqual(["warn:general:general-observer", "warn:owner"]);
    h.now = lease.expiresAt;
    expect(summary(h.send({ type: "tick" }), "expire").sort()).toEqual(["expire:owner", "expire:thr_b:event-setting"]);
    const second = h.lease("second");
    expect(summary(h.send({ type: "revoke", leaseId: second.id, reason: "needed" }), "revoke").sort()).toEqual(["revoke:general:general-observer", "revoke:second"]);
  });
  it("records the host on the delivery marker of an observer copy only", () => {
    const h = harness(routes);
    const copies = notices(h.usage(0, 0)).concat(notices(h.usage(0, 120_000)));
    expect(copies.find(c => c.observer)?.observer).toEqual({ event: "unleased-load", via: "event-setting", hostId: "h" });
    expect(copies.filter(c => !c.observer).map(c => c.threadId)).toEqual(["x"]);
  });
  it("does not change a single effect while the route setting is empty or absent", () => {
    const run = (over: Partial<Settings>) => {
      const h = harness({ observerThreadId: "general", ...over });
      h.usage(0, 0);
      const lease = h.lease();
      const out: Transition[] = [h.usage(0, 120_000)];
      h.now = lease.expiresAt - h.settings.heartbeatIntervalMs + 1; out.push(h.send({ type: "tick" }));
      h.now = lease.expiresAt; out.push(h.send({ type: "tick" }));
      return out.map(t => t.effects.map(e => e.type === "notify" ? { ...e, observer: undefined } : e));
    };
    const absent = run({ observerEventThreads: undefined });
    expect(run({ observerEventThreads: {} })).toEqual(absent);
    const h = harness({ observerThreadId: "general" }); h.usage(0, 0);
    expect(notices(h.usage(0, 120_000)).filter(e => e.observer).map(e => [e.threadId, e.observer!.via])).toEqual([["general", "general-observer"]]);
    // The settings default carries an empty map, not a route.
    expect(DEFAULT_SETTINGS.observerEventThreads).toEqual({});
  });
  it("sends one copy when the route equals the general observer, the holder or the owner", () => {
    for (const recipient of ["general", "owner"]) {
      const h = harness({ observerThreadId: "general", observerEventThreads: { expire: recipient } });
      const lease = h.lease(); h.now = lease.expiresAt;
      const expire = summary(h.send({ type: "tick" }), "expire");
      expect(expire.filter(n => n.includes(`:${recipient}`))).toHaveLength(1);
      expect(expire).toHaveLength(recipient === "owner" ? 1 : 2);
    }
  });
  it("still notifies the holder of a kind switched off in observerEvents, and nobody else", () => {
    const h = harness({ observerThreadId: "general", observerEvents: ["warn"], observerEventThreads: { expire: "thr_b" } });
    const lease = h.lease(); h.now = lease.expiresAt;
    expect(summary(h.send({ type: "tick" }), "expire")).toEqual(["expire:owner"]);
  });
  it("delivers a routed kind with no general observer and drops the kinds that have no recipient", () => {
    const h = harness({ observerThreadId: null, observerEventThreads: { expire: "thr_b" } });
    const lease = h.lease();
    h.now = lease.expiresAt - h.settings.heartbeatIntervalMs + 1;
    expect(summary(h.send({ type: "tick" }), "warn")).toEqual(["warn:owner"]);
    h.now = lease.expiresAt;
    expect(summary(h.send({ type: "tick" }), "expire").sort()).toEqual(["expire:owner", "expire:thr_b:event-setting"]);
  });
  it("sends queue-wait and gate-hold to the kind's route", () => {
    const h = harness({ observerThreadId: "general", grantMode: "manual", observerEventThreads: { "queue-wait": "thr_q", "gate-hold": "thr_g" } });
    h.sample(10, 30); h.send({ type: "request", threadId: "a", hostId: "h", pool: "heavy", job: "suite", estMs: minute });
    h.now = 20 * minute; h.sample(9, 40);
    const tick = h.send({ type: "tick" });
    expect(summary(tick, "queue-wait")).toEqual(expect.arrayContaining(["queue-wait:thr_q:event-setting"]));
    expect(summary(tick, "gate-hold")).toEqual(["gate-hold:thr_g:event-setting"]);
  });
  it("sends idle-lease through the same choice", () => {
    const h = harness({ observerThreadId: "general", observerEventThreads: { "idle-lease": "thr_i" } });
    h.usage(0, 0); h.lease("x");
    const seen: string[] = [];
    for (let t = 0; t < 1_800_000; t += 120_000) seen.push(...summary(h.usage(t, t + 120_000, 0), "idle-lease"));
    expect(seen).toEqual(["idle-lease:thr_i:event-setting"]);
  });
  it("audits a route change with the kinds, the old and the new recipient", () => {
    const h = harness();
    const t = h.send({ type: "observerRoutes", hostId: "h", cause: "ended", changes: [{ event: "warn", from: "thr_a", to: null }, { event: "expire", from: "thr_a", to: null }] });
    expect(t.effects.filter(e => e.type === "audit").map(e => e.type === "audit" && e.event)).toEqual([expect.objectContaining({ type: "observer", hostId: "h", reason: "routes cleared (thread ended): warn thr_a → none, expire thr_a → none" })]);
    expect(h.send({ type: "observerRoutes", hostId: "h", cause: "set", changes: [] }).effects).toEqual([]);
  });
});
