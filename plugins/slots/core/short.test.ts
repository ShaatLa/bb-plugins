import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, SHORT_MS, type AuditEvent, type Context, type Input, type Lease, type Priority, type Settings, type Transition } from "../contract.js";
import { evaluateDocker } from "../docker-health.js";
import { stateSchema } from "../schemas.js";
import { apply, initialState, placementSummary, statusSnapshot, waitStatus } from "./index.js";

const minute = 60_000;
const short = 3 * minute, long = 20 * minute;
function harness(overrides: Partial<Settings> = {}) {
  let state = initialState();
  let now = 0;
  const events: AuditEvent[] = [];
  const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), ...overrides };
  const send = (input: Input, extra: Partial<Context> = {}): Transition => {
    const result = apply(state, input, { now, settings, ...extra });
    state = result.state;
    events.push(...result.effects.flatMap(e => e.type === "audit" ? [e.event] : []));
    return result;
  };
  const request = (threadId: string, estMs = short, priority: Priority = "normal", hostId = "h", extra: Partial<Context> = {}) =>
    send({ type: "request", threadId, hostId, pool: "heavy", job: `${threadId} run`, estMs, priority }, extra);
  const sample = (memFreePct = 50, load1 = 1, hostId = "h") => send({ type: "gateSample", hostId, memFreePct, load1, at: now });
  const open = () => { sample(); now += 15_000; return sample(); };
  const release = (threadId: string) => send({ type: "release", threadId });
  const holders = () => state.leases.map(l => l.holderThreadId);
  const queued = () => statusSnapshot(state, { now, settings }, "h").pools.find(p => p.pool === "heavy")!.queue.map(r => r.threadId);
  const lease = (threadId: string) => state.leases.find(l => l.holderThreadId === threadId) as Lease;
  /** Takes ordinary slots with long runs. */
  const fill = (count = 4) => { for (let i = 1; i <= count; i++) { request(`long-${i}`, long); open(); } };
  return { send, request, sample, open, release, fill, holders, queued, lease, events, settings, get state() { return state; }, get now() { return now; }, set now(n: number) { now = n; } };
}

describe("short runs go first", () => {
  it("gives the first freed slot to a short run before a long one that waited longer, without the pause", () => {
    const h = harness();
    h.fill();
    h.request("old", long);
    h.now += minute;
    h.request("quick");
    expect(h.queued()).toEqual(["quick", "old"]);
    h.sample();
    const streak = h.state.hosts.h.gate.streak;
    expect(streak).toBeLessThan(h.settings.gateSamples);
    h.release("long-1");
    expect(h.holders()).toContain("quick");
    expect(h.lease("quick").short).toBe(true);
    expect(h.state.requests.map(r => r.threadId)).toEqual(["old"]);
    expect(h.state.hosts.h.gate.streak).toBe(streak);
    expect(stateSchema.parse(h.state).leases.find(l => l.holderThreadId === "quick")?.short).toBe(true);
  });

  it("starts a short run on arrival, by request or acquire, and only with automatic grants", () => {
    const h = harness();
    h.sample();
    expect(h.request("a").result).toMatchObject({ ok: true, data: { kind: "leased", lease: { short: true } } });
    expect(h.send({ type: "acquire", threadId: "b", hostId: "h", pool: "heavy", job: "check", estMs: short }).result).toMatchObject({ ok: true, data: { kind: "leased", lease: { short: true } } });
    const manual = harness({ grantMode: "manual" });
    manual.sample();
    expect(manual.request("a").result).toMatchObject({ ok: true, data: { kind: "queued" } });
  });

  it("goes before a high long run, in the queue and at a freed slot", () => {
    const h = harness();
    h.fill();
    h.request("heavy-suite", long, "high");
    h.now += minute;
    h.request("quick");
    const request = h.state.requests.find(r => r.threadId === "quick")!;
    expect(h.queued()).toEqual(["quick", "heavy-suite"]);
    expect(waitStatus(h.state, request.id, h.settings).position).toBe(1);
    h.sample();
    h.release("long-1");
    expect(h.holders()).toContain("quick");
    expect(h.holders()).not.toContain("heavy-suite");
  });

  it("does not jump an urgent long run that waits for the machine check, on arrival or when a slot frees", () => {
    const arrival = harness();
    arrival.fill(3);
    arrival.request("urgent", long, "urgent");
    arrival.now += minute;
    arrival.sample();
    expect(arrival.request("quick").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    arrival.open();
    expect(arrival.holders()).toContain("urgent");
    expect(arrival.holders()).not.toContain("quick");

    const freed = harness();
    freed.fill();
    freed.request("urgent", long, "urgent");
    freed.now += minute;
    freed.request("quick");
    freed.sample();
    freed.release("long-1");
    expect(freed.holders()).not.toContain("quick");
    freed.open();
    expect(freed.holders()).toContain("urgent");
    expect(freed.holders()).not.toContain("quick");
  });

  it("jumps an urgent long run that no slot could take", () => {
    const h = harness();
    h.sample();
    h.request("a", long, "normal");
    h.open();
    // The thread of the urgent run already holds a slot on this machine, so it waits for that and not for the machine.
    h.send({ type: "acquire", threadId: "a", hostId: "h", targetHostId: "h", pool: "heavy", job: "again", estMs: long, priority: "urgent" });
    h.sample();
    expect(h.request("quick").result).toMatchObject({ ok: true, data: { kind: "leased" } });
  });

  it("leaves one slot to long runs while a short run is within 8 minutes", () => {
    const h = harness();
    h.sample();
    for (const id of ["a", "b", "c"]) h.request(id);
    expect(h.holders()).toEqual(["a", "b", "c"]);
    expect(h.request("d").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    // A long run takes the slot the short ones leave.
    h.request("e", long);
    h.open();
    expect(h.holders()).toEqual(["a", "b", "c", "e"]);
    h.release("e");
    h.sample();
    expect(h.holders()).toEqual(["a", "b", "c"]);
    // After 8 minutes a short lease counts as long and leaves the cap.
    h.now += SHORT_MS + 1;
    h.sample();
    expect(h.holders()).toContain("d");
  });

  it("gives long runs every slot while no short run waits, and calls 8m01s long", () => {
    expect(SHORT_MS).toBe(8 * minute);
    const h = harness();
    h.fill();
    expect(h.holders()).toHaveLength(4);
    const over = harness();
    over.sample();
    expect(over.request("a", 8 * minute + 1000).result).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect(over.request("b", 7 * minute).result).toMatchObject({ ok: true, data: { kind: "leased", lease: { short: true } } });
    expect(over.request("c", 8 * minute).result).toMatchObject({ ok: true, data: { kind: "leased", lease: { short: true } } });
    over.open();
    expect(over.lease("a")).not.toHaveProperty("short");
  });

  it.each([
    ["load at 5/3 of the limit", (h: ReturnType<typeof harness>) => { h.sample(50, 30); }],
    ["low memory", (h: ReturnType<typeof harness>) => { h.sample(19, 1); }],
    ["a disk hold", (h: ReturnType<typeof harness>) => { h.send({ type: "diskSample", hostId: "h", diskFreeBytes: 1e9, at: h.now }); }],
    ["a Docker hold", (h: ReturnType<typeof harness>) => {
      for (let i = 0; i < 2; i++) h.send({ type: "dockerHealth", hostId: "h", health: evaluateDocker(h.state.hosts.h?.dockerHealth, "hold", { files: { used: 75, limit: 100 }, containers: [] }, 70, 60, new Set(), 0, true) });
    }],
    ["a reading older than 120 s", (h: ReturnType<typeof harness>) => { h.now += 120_001; }],
    ["a queued local model", (h: ReturnType<typeof harness>) => {
      // With `withModel` 2, a model asked for next to 3 heavy jobs stays queued while they drain.
      h.send({ type: "request", threadId: "model", hostId: "h", pool: "local-model", job: "ask", estMs: minute });
    }],
  ])("keeps a short run waiting on %s", (_name, spoil) => {
    const h = harness({ withModel: 2 });
    h.fill(3);
    h.sample();
    spoil(h);
    expect(h.request("a").result).toMatchObject({ ok: true, data: { kind: "queued" } });
  });

  it("allows a load just under 5/3 of the limit, and 5/3 of the away limit on arrival while away", () => {
    const h = harness({ loadMaxAway: 30 });
    h.sample(50, 29.9);
    expect(h.request("a").result).toMatchObject({ ok: true, data: { kind: "leased" } });
    h.sample(50, 40);
    expect(h.request("b").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    const away = { shortAway: { samples: { h: 0 }, clock: () => 0 } };
    // The arrival pass also takes the run that waited.
    expect(h.request("c", short, "normal", "h", away).result).toMatchObject({ ok: true, data: { kind: "leased" } });
    expect(h.holders()).toEqual(["a", "b", "c"]);
  });

  it("uses another machine's own limit, and no check without a reading from the last minute", () => {
    const remote = { ...structuredClone(DEFAULT_SETTINGS), loadMax: 10, gated: false };
    const h = harness({ hosts: { r: remote } });
    h.sample(50, 16.7, "r");
    expect(h.request("a", short, "normal", "r").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.sample(50, 16.6, "r");
    expect(h.holders()).toContain("a");
    h.sample(50, 50, "r");
    h.now += minute + 1;
    expect(h.request("b", short, "normal", "r").result).toMatchObject({ ok: true, data: { kind: "leased", lease: { short: true } } });
  });

  it("starts by the ordinary check, without a cap, while a local model lowers the capacity", () => {
    const h = harness({ withModel: 2 });
    h.sample();
    h.send({ type: "request", threadId: "model", hostId: "h", pool: "local-model", job: "ask", estMs: minute });
    expect(h.state.leases.map(l => l.pool)).toEqual(["local-model"]);
    expect(h.request("a").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.request("b");
    h.open(); h.open();
    expect(h.holders()).toEqual(["model", "a", "b"]);
  });

  it("has no short rule on a machine with one heavy slot", () => {
    const h = harness({ capacities: { ...DEFAULT_SETTINGS.capacities, heavy: 1 } });
    h.sample();
    expect(h.request("a").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.open();
    expect(h.lease("a")).not.toHaveProperty("short");
  });

  it("lets a manual grant ignore the cap", () => {
    const h = harness();
    h.sample();
    for (const id of ["a", "b", "c", "d"]) h.request(id);
    const waiting = h.state.requests.find(r => r.threadId === "d")!;
    expect(h.send({ type: "grant", requestId: waiting.id }).result).toMatchObject({ ok: true, data: { short: true } });
  });

  it("gives a slot by the queue order of the machine that has it, between machines with and without the short rule", () => {
    const one = { ...structuredClone(DEFAULT_SETTINGS), capacities: { ...DEFAULT_SETTINGS.capacities, heavy: 1 }, gated: false };
    // Only an `acquire` can spill to another machine.
    const run = (h: ReturnType<typeof harness>, threadId: string, hostId: string, estMs: number, spill = false) =>
      h.send({ type: "acquire", threadId, hostId, pool: "heavy", job: "check", estMs, ...(spill ? { spill: true } : {}) } as Input);
    // A short run from a machine with the rule does not take the only slot of one without it before an older long run.
    const single = harness({ preferHost: "s", primaryHostId: "h", hosts: { s: one } });
    single.fill();
    run(single, "busy", "s", long);
    run(single, "older", "s", long);
    single.now += minute;
    run(single, "quick", "h", short, true);
    single.release("busy");
    expect(single.holders()).toContain("older");
    expect(single.holders()).not.toContain("quick");

    // The other way round: a short run from a machine without the rule goes first on one that has it.
    const many = harness({ preferHost: "h", primaryHostId: "h", hosts: { s: one } });
    many.fill();
    run(many, "busy", "s", long);
    run(many, "older", "h", long);
    many.now += minute;
    run(many, "quick", "s", short, true);
    many.sample();
    many.release("long-1");
    expect(many.lease("quick")?.hostId).toBe("h");
    expect(many.holders()).not.toContain("older");

    // A local model lowers the capacity, so there is no cap there: the short run still goes first with a live short one.
    const lowered = harness({ preferHost: "h", primaryHostId: "h", withModel: 2, hosts: { s: one } });
    lowered.sample();
    lowered.send({ type: "request", threadId: "model", hostId: "h", pool: "local-model", job: "ask", estMs: minute });
    for (const [id, estMs] of [["active", long], ["brief", short]] as const) { run(lowered, id, "h", estMs); lowered.open(); }
    run(lowered, "busy", "s", long);
    run(lowered, "older", "h", long);
    lowered.now += minute;
    run(lowered, "quick", "s", short, true);
    lowered.open();
    expect(lowered.holders()).toEqual(["model", "active", "brief", "busy"]);
    lowered.release("active");
    expect(lowered.lease("quick")?.hostId).toBe("h");
    expect(lowered.holders()).not.toContain("older");
  });

  it("records the estimate and the short mark, and counts the runs that overran", () => {
    const h = harness();
    h.fill(1);
    h.request("done-in-time"); h.request("late");
    h.now += SHORT_MS;
    h.sample();
    h.release("done-in-time");
    h.request("running", 2 * minute);
    h.now += 1;
    h.release("late");
    const places = h.events.filter(e => e.type === "place");
    expect(places.find(e => e.threadId === "long-1")).toMatchObject({ estMs: long });
    expect(places.find(e => e.threadId === "long-1")).not.toHaveProperty("short");
    expect(places.find(e => e.threadId === "running")).toMatchObject({ estMs: 2 * minute, short: true });
    const summary = (now: number, ids: string[]) => placementSummary(h.events, 0, now + 1, new Set(), undefined, { ids: new Set(ids), now }).short;
    const running = h.lease("running").id;
    expect(summary(h.now, [running])).toEqual({ runs: 3, overran: 1 });
    expect(summary(h.now + SHORT_MS, [running])).toEqual({ runs: 3, overran: 2 });
    // Without a `place-end` a run that is no longer live is unknown, not overrun.
    expect(summary(h.now + SHORT_MS, [])).toEqual({ runs: 3, overran: 1 });
    expect(placementSummary(h.events, 0, h.now + 1, new Set()).short).toBeUndefined();
  });

  it("records each joined run's own estimate, and not as short once the lease overran", () => {
    const h = harness();
    h.sample();
    const acquire = (estMs: number) => h.send({ type: "acquire", threadId: "a", hostId: "h", pool: "heavy", job: "check", estMs });
    acquire(minute); acquire(2 * minute);
    h.now += SHORT_MS + 1;
    acquire(minute);
    expect(h.events.filter(e => e.type === "place").map(e => [e.estMs, e.short])).toEqual([[minute, true], [2 * minute, true], [minute, undefined]]);
    expect(stateSchema.parse(h.state).leases[0]?.uses?.map(u => u.estMs)).toEqual([minute, 2 * minute, minute]);
  });
});
