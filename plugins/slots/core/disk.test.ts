import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Context, type Input, type Settings, type Transition } from "../contract.js";
import { stateSchema } from "../schemas.js";
import { apply, initialState, REMOTE_READING_MS, statusSnapshot, validateSettings } from "./index.js";

const GB = 1e9, minute = 60_000;
const { hosts: _hosts, ...BASE } = structuredClone(DEFAULT_SETTINGS);
const remote = (over: Partial<Settings> = {}) => ({ ...structuredClone(BASE), capacities: { heavy: 2, "local-model": 0 }, gated: false, connected: true, tools: [], observerThreadId: "obs", ...over });
/** This Mac `h` (gated) and another machine `r` (its probe reading is its check); `obs` is the observer. */
function setup(over: Partial<Settings> = {}, hostNames?: Context["hostNames"]) {
  let state = initialState(), now = 1_000_000;
  const settings = { ...structuredClone(DEFAULT_SETTINGS), primaryHostId: "h", observerThreadId: "obs", gateSamples: 2, hosts: { r: remote() }, ...over } as Settings;
  const send = (input: Input, away?: Context["away"]): Transition => {
    const t = apply(state, input, { now, settings, ...(hostNames ? { hostNames } : {}), ...(away ? { away } : {}) });
    state = t.state; return t;
  };
  /** One probe of a machine: memory and load fine unless told, disk as given (undefined: the field is absent). */
  const probe = (hostId: string, disk?: number | null, load1 = 1, at = now) => send({ type: "gateSample", hostId, memFreePct: 50, load1, at, ...(disk === undefined ? {} : { diskFreeBytes: disk }) });
  const next = (ms = 15_000) => { now += ms; };
  const pinned = (threadId: string, target = "r") => send({ type: "acquire", threadId, hostId: "h", targetHostId: target, pool: "heavy", job: "suite", estMs: 10 * minute });
  const auto = (threadId: string) => send({ type: "acquire", threadId, hostId: "h", pool: "heavy", job: "suite", estMs: 10 * minute, place: "auto" });
  const holders = () => state.leases.map(l => [l.hostId, l.holderThreadId]);
  const titles = (t: Transition) => t.effects.flatMap(e => e.type === "notify" ? [e.title] : []);
  return { send, probe, next, pinned, auto, holders, titles, settings, get state() { return state; }, get now() { return now; }, set now(n: number) { now = n; } };
}
type H = ReturnType<typeof setup>;
const cycle = (h: H, disk: number, host = "r", load1 = 1) => { h.next(); return h.probe(host, disk, load1); };

describe("disk hold", () => {
  it("keeps new heavy work off a machine below the minimum on every path, and leaves running uses and other pools alone", () => {
    const h = setup();
    h.probe("r", 50 * GB);
    const running = h.pinned("running"); expect(running.result).toMatchObject({ ok: true, data: { kind: "leased" } });
    const runningUse = (running.result as { data: { useId: string } }).data.useId;
    cycle(h, 5 * GB);
    expect(h.state.hosts.r.diskHold).toMatchObject({ freeBytes: 5 * GB, okSamples: 0 });
    // pinned: waits, no fallback; the same thread's new use on its held lease: busy; the running use goes on
    expect(h.pinned("waiting").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect(h.pinned("running").result).toMatchObject({ ok: true, data: { kind: "busy" } });
    expect(h.send({ type: "heartbeatUse", threadId: "running", useId: runningUse }).result).toMatchObject({ ok: true });
    // unpinned: goes to this Mac once its gate is open
    h.probe("h", 80 * GB); h.next(); h.probe("h", 80 * GB);
    expect(h.auto("anywhere").result).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "h" } } });
    h.next(); cycle(h, 5 * GB);
    expect(h.holders()).toEqual([["r", "running"], ["h", "anywhere"]]);
    expect(h.state.requests.map(r => r.threadId)).toEqual(["waiting"]);
  });
  it("blocks this Mac the same way, but not its local-model or service pools", () => {
    const h = setup();
    h.probe("h", 5 * GB); h.next(); h.probe("h", 5 * GB); h.next(); h.probe("h", 5 * GB);
    expect(h.state.hosts.h.diskHold).toBeDefined();
    expect(h.send({ type: "request", threadId: "heavy", hostId: "h", pool: "heavy", job: "x", estMs: 10 * minute }).result).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect(h.send({ type: "request", threadId: "model", hostId: "h", pool: "local-model", job: "x", estMs: 10 * minute }).result).toMatchObject({ ok: true, data: { kind: "leased" } });
    expect(h.send({ type: "request", threadId: "server", hostId: "h", pool: "service", job: "x", estMs: 10 * minute }).result).toMatchObject({ ok: true, data: { kind: "leased" } });
    expect(h.state.requests.map(r => r.threadId)).toEqual(["heavy"]);
    // two good readings lift it, and the queued request is granted
    h.next(); h.probe("h", 40 * GB); expect(h.state.requests).toHaveLength(1);
    h.next(); h.probe("h", 40 * GB);
    expect(h.state.hosts.h.diskHold).toBeUndefined(); expect(h.state.requests).toHaveLength(0);
  });
  it("denies on the away path too, whatever the age of the reading", () => {
    const h = setup({ hosts: { r: remote({ heavyAway: 3, capacities: { heavy: 1, "local-model": 0 } }) } });
    h.probe("r", 50 * GB); const use = h.pinned("first"); expect(use.result).toMatchObject({ ok: true, data: { kind: "leased" } });
    cycle(h, 5 * GB);
    h.pinned("second"); h.auto("third");
    const away = { samples: { r: 0 }, clock: () => 1 };
    h.next(); h.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 1, at: h.now, diskFreeBytes: 5 * GB }, away);
    h.send({ type: "tick" }, away);
    expect(h.holders().filter(l => l[0] === "r")).toEqual([["r", "first"]]);
    expect(h.state.requests.some(r => r.threadId === "second")).toBe(true);
    // the reading is two minutes old: the gate of this gated:false machine no longer judges, the disk hold still does
    h.now += 2 * minute;
    h.send({ type: "tick" });
    expect(h.state.requests.some(r => r.threadId === "second")).toBe(true);
  });
  it("admits a pinned request in queue order once the hold is lifted", () => {
    const h = setup();
    h.probe("r", 5 * GB); h.pinned("a"); h.pinned("b");
    expect(h.state.leases).toHaveLength(0);
    cycle(h, 30 * GB); expect(h.state.leases).toHaveLength(0);
    cycle(h, 30 * GB);
    expect(h.holders()).toEqual([["r", "a"], ["r", "b"]]);
  });
  it("never holds a machine that did not report disk space", () => {
    const h = setup();
    h.probe("r"); h.next(); h.probe("r", null); h.next(); h.probe("r", undefined);
    expect(h.state.hosts.r.diskHold).toBeUndefined();
    expect(h.pinned("a").result).toMatchObject({ ok: true, data: { kind: "leased" } });
  });
});

describe("one probe, one transition", () => {
  it("the first low reading admits nothing, even with a request waiting and a healthy previous reading", () => {
    const h = setup();
    h.probe("r", 50 * GB, 100); h.pinned("a"); // gate closed by load: queued
    expect(h.state.requests).toHaveLength(1);
    cycle(h, 5 * GB, "r", 1); // the load is fine now, the disk is not
    expect(h.state.leases).toHaveLength(0);
  });
  it("a probe that clears the disk while reporting high load admits nothing; a healthy one admits exactly once", () => {
    const h = setup();
    h.probe("r", 5 * GB); h.pinned("a");
    cycle(h, 30 * GB); // first good reading
    const lifted = cycle(h, 30 * GB, "r", 100); // the hold goes, the load is high
    expect(h.state.hosts.r.diskHold).toBeUndefined(); expect(h.state.leases).toHaveLength(0);
    expect(lifted.effects.filter(e => e.type === "audit" && e.event.type === "grant")).toHaveLength(0);
    const healthy = cycle(h, 30 * GB);
    expect(healthy.effects.filter(e => e.type === "audit" && e.event.type === "grant")).toHaveLength(1);
    expect(h.holders()).toEqual([["r", "a"]]);
  });
  it("a probe with only a disk reading applies it and schedules once; an applied-first reading does not count twice", () => {
    const h = setup();
    h.probe("r", 5 * GB); h.pinned("a");
    h.next(); const at = h.now;
    h.send({ type: "diskSample", hostId: "r", diskFreeBytes: 30 * GB, at, defer: true });
    expect(h.state.hosts.r.diskHold?.okSamples).toBe(1);
    // the same probe, now with its memory and load: the same reading stays one
    h.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 1, at: h.now, diskFreeBytes: 30 * GB, diskAt: at });
    expect(h.state.hosts.r.diskHold?.okSamples).toBe(1); expect(h.state.leases).toHaveLength(0);
    h.next(); h.send({ type: "diskSample", hostId: "r", diskFreeBytes: 30 * GB, at: h.now });
    expect(h.state.hosts.r.diskHold).toBeUndefined();
    // its probe had no memory or load; the last machine check is still fresh and healthy, so the lift admits the request once
    expect(h.holders()).toEqual([["r", "a"]]);
  });
  // Machine s has a passing gate before the pass, and its only slot is busy until this pass expires its use, so the queued request could start at once if
  // the grants of the pass saw s through its old reading.
  const busyPair = () => {
    const h = setup({ heartbeatIntervalMs: 30_000, hosts: { r: remote({ heartbeatIntervalMs: 30_000 }), s: remote({ heartbeatIntervalMs: 30_000, capacities: { heavy: 1, "local-model": 0 } }) } });
    h.probe("r", 50 * GB); h.probe("s", 50 * GB);
    h.pinned("busy", "s");
    const waiting = h.pinned("waiting", "s");
    expect(h.holders()).toEqual([["s", "busy"]]); expect(waiting.result).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.now += 15_000; h.send({ type: "heartbeatUse", threadId: "waiting", useId: (waiting.result as { data: { useId: string } }).data.useId });
    h.now += 15_000; // the first use is over at the tick of this pass
    return h;
  };
  it("a peer's first low reading in the same pass is applied before the pass grants, so the slot freed by the tick is not taken by the request", () => {
    const h = busyPair();
    h.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 1, at: h.now, diskFreeBytes: 50 * GB, defer: true });
    h.send({ type: "gateSample", hostId: "s", memFreePct: 50, load1: 1, at: h.now, diskFreeBytes: 2 * GB, defer: true });
    h.send({ type: "tick" });
    expect(h.state.hosts.s.diskHold).toBeDefined(); expect(h.holders()).toEqual([]); expect(h.state.requests.map(r => r.threadId)).toEqual(["waiting"]);
    // the contrast the test rests on: the same slot is granted at once when the peer is looked at through its old reading
    const stale = busyPair();
    stale.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 1, at: stale.now, diskFreeBytes: 50 * GB });
    stale.send({ type: "tick" });
    expect(stale.holders()).toEqual([["s", "waiting"]]);
  });
  it("a peer whose disk recovers in a probe with a failing load is not granted on its earlier passing gate", () => {
    const h = busyPair();
    h.send({ type: "diskSample", hostId: "s", diskFreeBytes: 2 * GB, at: h.now - 1 }); h.state.hosts.s.diskHold!.okSamples = 1; // already held, one good reading short of the lift
    h.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 1, at: h.now, diskFreeBytes: 50 * GB, defer: true });
    h.send({ type: "gateSample", hostId: "s", memFreePct: 50, load1: 100, at: h.now, diskFreeBytes: 60 * GB, defer: true });
    expect(h.state.hosts.s.diskHold).toBeUndefined();
    h.send({ type: "tick" });
    expect(h.holders()).toEqual([]); // the load reading of the same probe closes the gate
  });
});

describe("deferred samples and a scoped pass", () => {
  it("a deferred sample applies its readings and grants nothing until a pass runs", () => {
    const h = setup();
    h.probe("r", 5 * GB, 100); h.pinned("a");
    for (let i = 0; i < 2; i++) { h.next(); h.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 1, at: h.now, diskFreeBytes: 40 * GB, defer: true }); }
    expect(h.state.hosts.r.gate.latest?.load1).toBe(1); expect(h.state.hosts.r.diskHold).toBeUndefined();
    expect(h.state.leases).toHaveLength(0);
    h.send({ type: "tick" }); expect(h.holders()).toEqual([["r", "a"]]);
  });
  it("a tick scoped to one machine grants only there, even when the queue holds work for another", () => {
    const h = setup({ hosts: { r: remote(), s: remote() } });
    h.probe("r", 50 * GB, 100); h.probe("s", 50 * GB, 100); h.pinned("onR", "r"); h.pinned("onS", "s");
    h.next(); h.probe("r", 50 * GB); h.probe("s", 50 * GB); // both gates open again; the probe schedules both
    expect(h.holders()).toEqual([["r", "onR"], ["s", "onS"]]);
    const t = setup({ hosts: { r: remote(), s: remote() } });
    t.probe("r", 50 * GB, 100); t.probe("s", 50 * GB, 100); t.pinned("onR", "r"); t.pinned("onS", "s");
    t.next();
    t.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 1, at: t.now, defer: true });
    t.send({ type: "gateSample", hostId: "s", memFreePct: 50, load1: 1, at: t.now, defer: true });
    t.send({ type: "tick", hosts: ["s"] });
    expect(t.holders()).toEqual([["s", "onS"]]);
    t.send({ type: "tick" }); expect(t.holders()).toEqual([["s", "onS"], ["r", "onR"]]);
  });
});

describe("which readings count", () => {
  it("ignores a stale, repeated, out-of-order, future or missing reading, and a missing one never lifts a hold", () => {
    const h = setup();
    h.send({ type: "diskSample", hostId: "r", diskFreeBytes: 5 * GB, at: h.now - REMOTE_READING_MS - 1 }); // older than a probe reading
    expect(h.state.hosts.r?.diskHold).toBeUndefined();
    h.probe("r", 5 * GB); expect(h.state.hosts.r.diskHold).toBeDefined();
    const at = h.now;
    h.next(); h.send({ type: "diskSample", hostId: "r", diskFreeBytes: 30 * GB, at });  // not newer than the last one
    h.send({ type: "diskSample", hostId: "r", diskFreeBytes: 30 * GB, at: at - 5_000 }); // out of order
    expect(h.state.hosts.r.diskHold?.okSamples).toBe(0);
    expect(h.send({ type: "diskSample", hostId: "r", diskFreeBytes: 30 * GB, at: h.now + 1 }).result).toMatchObject({ ok: false }); // from the future
    h.probe("r", null); h.next(); h.probe("r");
    expect(h.state.hosts.r.diskHold).toMatchObject({ freeBytes: 5 * GB, okSamples: 0 });
    h.next(); h.probe("r", 30 * GB); expect(h.state.hosts.r.diskHold?.okSamples).toBe(1);
    h.next(); h.probe("r", 4 * GB); expect(h.state.hosts.r.diskHold).toMatchObject({ okSamples: 0, since: at }); // a low reading restarts the count and keeps the start
    h.next(); h.probe("r", 30 * GB); h.next(); h.probe("r", 30 * GB);
    expect(h.state.hosts.r.diskHold).toBeUndefined();
  });
  it("an off threshold (0) neither sets nor keeps a hold, and diskClear lifts one at once with no notice", () => {
    const h = setup();
    h.probe("r", 5 * GB); h.pinned("a");
    expect(h.state.hosts.r.diskHold).toBeDefined();
    h.settings.hosts.r.diskFreeMinGb = 0; h.settings.diskFreeMinGb = 0;
    const cleared = h.send({ type: "diskClear", hostId: "r" });
    expect(h.state.hosts.r.diskHold).toBeUndefined(); expect(h.titles(cleared)).toEqual([]);
    expect(cleared.effects.some(e => e.type === "audit" && e.event.type === "disk-clear")).toBe(true);
    expect(h.holders()).toEqual([["r", "a"]]); // the hold went and the queued request was admitted on the spot
    h.next(); h.probe("r", 1 * GB); expect(h.state.hosts.r.diskHold).toBeUndefined(); // off: a low reading no longer sets one
  });
});

describe("disk notices", () => {
  it("sends one low-space and one recovery notice through gate-hold, with the machine name and free GB", () => {
    const h = setup({}, { r: "Mac Example" });
    const first = h.probe("r", 3.04 * GB);
    expect(h.titles(first)).toEqual(["Disk space low"]);
    const text = JSON.stringify(first.effects.filter(e => e.type === "notify"));
    expect(text).toContain("Mac Example (`r`)"); expect(text).toContain("3.0 GB free, minimum 20.0 GB");
    expect(first.effects.find(e => e.type === "notify")).toMatchObject({ threadId: "obs", observer: { event: "gate-hold", hostId: "r" } });
    expect(first.effects.some(e => e.type === "audit" && e.event.type === "disk-hold")).toBe(true);
    expect(h.titles(cycle(h, 3 * GB))).toEqual([]); expect(h.titles(cycle(h, 3 * GB))).toEqual([]);
    // a restart reload keeps the hold and repeats nothing; an unknown reading says nothing
    const reload = apply(stateSchema.parse(h.state), { type: "restored" }, { now: h.now, settings: h.settings });
    expect(reload.effects.filter(e => e.type === "notify")).toEqual([]); expect(reload.state.hosts.r.diskHold).toBeDefined();
    h.next(); expect(h.titles(h.probe("r"))).toEqual([]);
    h.next(); expect(h.titles(h.probe("r", 30 * GB))).toEqual([]);
    h.next(); const recovered = h.probe("r", 30 * GB, 100); // load is still too high: only the disk condition ended
    expect(h.titles(recovered)).toEqual(["Disk space recovered"]);
    expect(h.state.hosts.r.diskHold).toBeUndefined();
    expect(recovered.effects.some(e => e.type === "audit" && e.event.type === "disk-clear")).toBe(true);
    h.next(); expect(h.titles(h.probe("r", 30 * GB))).toEqual([]);
  });
  it("names an unnamed machine by its id, and follows the gate-hold event setting", () => {
    const off = setup({ observerEvents: ["warn"], hosts: { r: remote({ observerEvents: ["warn"] }) } });
    const low = off.probe("r", 3 * GB);
    expect(off.titles(low)).toEqual([]); expect(low.effects.some(e => e.type === "audit" && e.event.type === "disk-hold")).toBe(true);
    const on = setup();
    expect(JSON.stringify(on.probe("r", 3 * GB).effects)).toContain("`r` has 3.0 GB free");
  });
  it("records a reclaim result in the audit only", () => {
    const h = setup();
    const t = h.send({ type: "diskReclaim", hostId: "r", result: "ok", removed: 2, freedBytes: 4 * GB });
    expect(t.effects).toMatchObject([{ type: "audit", event: { type: "disk-reclaim", hostId: "r", outcome: "ok", files: 2, bytes: 4 * GB } }]);
    expect(h.state.audit).toEqual([]);
    expect(h.send({ type: "diskReclaim", hostId: "r", result: "failed", removed: -1, freedBytes: 0 }).result).toMatchObject({ ok: false });
  });
});

describe("the setting, the state and the status", () => {
  it("validates 0 to 10000 whole GB and accepts a setting that is absent", () => {
    for (const ok of [undefined, 0, 1, 20, 10000]) expect(validateSettings({ ...structuredClone(DEFAULT_SETTINGS), diskFreeMinGb: ok })).toBeNull();
    for (const bad of [-1, 10001, 1.5, Number.NaN]) expect(validateSettings({ ...structuredClone(DEFAULT_SETTINGS), diskFreeMinGb: bad })).not.toBeNull();
    expect(DEFAULT_SETTINGS.diskFreeMinGb).toBe(20);
  });
  it("loads a stored state with and without the disk fields, and keeps a hold through a reload", () => {
    const h = setup();
    h.probe("r", 3 * GB);
    const stored = JSON.parse(JSON.stringify(h.state));
    expect(stateSchema.parse(stored).hosts.r.diskHold).toMatchObject({ freeBytes: 3 * GB, okSamples: 0 });
    delete stored.hosts.r.diskHold; delete stored.hosts.r.diskAt; delete stored.hosts.r.diskFreeBytes;
    expect(stateSchema.parse(stored).hosts.r.diskHold).toBeUndefined();
    expect(h.state.audit.some(e => (e.type as string).startsWith("disk-"))).toBe(false); // older releases can still read the ring
  });
  it("shows each machine's reading, threshold and hold in the status", () => {
    const h = setup();
    h.probe("r", 3 * GB); h.probe("h", 80 * GB);
    const view = statusSnapshot(h.state, { now: h.now, settings: h.settings }).disk;
    expect(view).toMatchObject({ r: { freeBytes: 3 * GB, minBytes: 20 * GB, hold: { since: h.now } }, h: { freeBytes: 80 * GB, minBytes: 20 * GB } });
    expect(view!.h.hold).toBeUndefined();
    expect(statusSnapshot(initialState(), { now: 0, settings: h.settings }).disk).toBeUndefined();
  });
});
