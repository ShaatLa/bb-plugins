import { placementTime } from "../placement-time.js";
import { evaluateDocker } from "../docker-health.js";
import { formatNotification } from "../server.js";
import type { Effect } from "../contract.js";
const rendered = (effect: Effect | undefined) => effect?.type === "notify" ? formatNotification(effect) : "";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type AuditEvent, type Context, type Input, type Settings, type Transition } from "../contract.js";
import { stateSchema } from "../schemas.js";
import { apply, capacityFor, initialState, inputTransportSummary, logSince, mineStatus, placementSummary, portCandidates, statusSnapshot, validateSettings, voidedRuns } from "./index.js";

const minute = 60_000;
function harness(overrides: Partial<Settings> = {}) {
  let state = initialState();
  let now = 0;
  const settings = { ...structuredClone(DEFAULT_SETTINGS), ...overrides };
  const send = (input: Input, away?: Context["away"]): Transition => {
    const result = apply(state, input, { now, settings, ...(away ? { away } : {}) });
    state = result.state;
    return result;
  };
  const request = (threadId: string, priority: "urgent" | "high" | "normal" = "normal", pool: "heavy" | "local-model" | "service" = "heavy", hostId = "h") =>
    send({ type: "request", threadId, hostId, pool, priority, job: `${threadId} tests`, estMs: 10 * minute });
  const sample = (memFreePct = 20, load1 = 17.9, hostId = "h") => send({ type: "gateSample", hostId, memFreePct, load1, at: now });
  const open = (hostId = "h") => { sample(50, 1, hostId); now += 15_000; return sample(50, 1, hostId); };
  return { send, request, sample, open, settings, get state() { return state; }, get now() { return now; }, set now(n: number) { now = n; } };
}

describe("Slots deterministic engine", () => {
  it("observes without changing grants, holds new work across reload, and preserves existing uses", () => {
    const h = harness();
    const applySample = (mode: "observe" | "hold", used: number) => {
      const current = h.state.hosts.h?.dockerHealth;
      const health = evaluateDocker(current, mode, { files: { used, limit: 100 }, containers: [] }, 70, 60, new Set(), 0, true);
      h.send({ type: "dockerHealth", hostId: "h", health });
    };
    applySample("observe", 75);
    applySample("observe", 75);
    const acquire = { type: "acquire", threadId: "current", hostId: "h", pool: "heavy", job: "Existing use", estMs: 10 * minute } as const;
    h.send(acquire);
    h.open();
    const existing = h.state.leases[0];
    const useId = existing.uses![0].id;
    applySample("hold", 75);
    expect(h.state.hosts.h.dockerHealth?.fileTable.active).toBe(false);
    applySample("hold", 75);
    expect(h.send(acquire).result).toMatchObject({ ok: true, data: { kind: "busy" } });
    expect(h.send({ type: "heartbeatUse", threadId: acquire.threadId, useId }).result).toMatchObject({ ok: true });
    h.now += 1000;
    expect(h.request(acquire.threadId).result).toMatchObject({ ok: true, data: { kind: "leased", lease: { lastHeartbeatAt: h.now } } });
    h.request("new");
    const reload = apply(stateSchema.parse(h.state), { type: "restored" }, { now: h.now, settings: h.settings });
    expect(reload.state.hosts.h.dockerHealth?.fileTable.active).toBe(true);
    h.open();
    expect(h.state.requests).toHaveLength(1);
    expect(h.state.leases.map(lease => lease.id)).toEqual([existing.id]);
    applySample("hold", 30);
    applySample("hold", 30);
    expect(h.state.leases.map(lease => lease.holderThreadId)).toEqual(["current", "new"]);
  });

  it("orders urgent/high/normal then FIFO, preserving idempotent requests and leases", () => {
    const h = harness();
    h.request("n"); h.request("high", "high"); h.request("first", "urgent"); h.request("second", "urgent");
    const nextId = h.state.nextId;
    h.request("first", "normal");
    expect(h.state.nextId).toBe(nextId);
    expect(h.state.requests).toHaveLength(4);
    for (const thread of ["first", "second", "high", "n"]) {
      h.open(); expect(h.state.leases.at(-1)?.holderThreadId).toBe(thread);
    }
    h.now += 100;
    const duplicate = h.request("first");
    expect(duplicate.result).toMatchObject({ ok: true, data: { kind: "leased", lease: { lastHeartbeatAt: h.now } } });
    expect(h.state.leases).toHaveLength(4);
    expect(h.state.leases.map(l => l.slotIndex)).toEqual([0, 1, 2, 3]);
    expect(duplicate.effects).toEqual([]);
  });

  it("counts spaced passing samples, audits fast ones, resets on failure and on every grant", () => {
    const h = harness(); h.request("a"); h.request("b");
    h.sample(); h.now = 10_000; h.sample();
    expect(h.state.hosts.h.gate.streak).toBe(1);
    expect(h.state.audit.filter(e => e.type === "gate")).toHaveLength(0);
    expect(h.sample().effects).toContainEqual(expect.objectContaining({ type: "audit", event: expect.objectContaining({ type: "gate" }) }));
    h.now = 15_000; h.sample(19, 1);
    expect(h.state.hosts.h.gate.streak).toBe(0);
    h.sample(50, 18); expect(h.state.hosts.h.gate.streak).toBe(0);
    h.open();
    expect(h.state.leases).toHaveLength(1);
    expect(h.state.hosts.h.gate.streak).toBe(0);
    h.send({ type: "tick" }); expect(h.state.leases).toHaveLength(1);
    h.now += 15_000; h.sample(); expect(h.state.leases).toHaveLength(1);
    h.now += 15_000; h.sample(); expect(h.state.leases).toHaveLength(2);
  });

  it("manual grant bypasses queue and streak but refuses failed/absent metrics and capacity", () => {
    const h = harness({ capacities: { heavy: 1, "local-model": 1 } });
    h.request("first", "urgent"); h.request("second");
    const second = h.state.requests[1].id;
    expect(h.send({ type: "grant", requestId: second }).result).toMatchObject({ ok: false, error: { code: "gate-closed" } });
    h.sample(10, 22);
    expect(h.send({ type: "grant", requestId: second }).result).toMatchObject({ ok: false, error: { readings: { memFreePct: 10, load1: 22 } } });
    h.sample();
    const result = h.send({ type: "grant", requestId: second });
    expect(h.state.leases[0].holderThreadId).toBe("second");
    expect(result.effects).toContainEqual(expect.objectContaining({ type: "audit", event: expect.objectContaining({ type: "grant", manual: true }) }));
    expect(h.send({ type: "grant", requestId: h.state.requests[0].id }).result).toMatchObject({ ok: false, error: { code: "capacity" } });
  });

  it("warns once per heartbeat window, clears warning and expires with holder/observer notifications", () => {
    const h = harness({ observerThreadId: "manager" }); h.request("a");
    const granted = h.open();
    expect(granted.effects.filter(e => e.type === "notify").map(e => e.threadId)).toEqual(["a"]);
    const firstExpiry = h.state.leases[0].expiresAt;
    h.now = firstExpiry - 10 * minute;
    expect(h.send({ type: "tick" }).effects.filter(e => e.type === "notify" && e.reason === "warn")).toHaveLength(2);
    expect(h.send({ type: "tick" }).effects).toEqual([]);
    h.send({ type: "heartbeat", threadId: "a" }); expect(h.state.leases[0].warnedAt).toBeNull();
    expect(h.state.leases[0].expiresAt).toBe(h.now + 30 * minute);
    h.now = h.state.leases[0].expiresAt - 10 * minute;
    expect(h.send({ type: "tick" }).effects.filter(e => e.type === "notify" && e.reason === "warn")).toHaveLength(2);
    h.now = h.state.leases[0].expiresAt;
    const expiry = h.send({ type: "tick" });
    expect(h.state.leases).toEqual([]);
    expect(expiry.effects.filter(e => e.type === "notify").map(e => e.threadId)).toEqual(["a", "manager"]);
    expect(h.state.audit.at(-1)?.type).toBe("expire");
  });

  it("uses estimate plus 15 minutes for a 60-minute job, including heartbeat extension", () => {
    const h = harness();
    h.send({ type: "request", hostId: "h", threadId: "long", pool: "heavy", job: "long suite", estMs: 60 * minute });
    h.open(); const at = h.now;
    expect(h.state.leases[0].expiresAt).toBe(at + 75 * minute);
    h.now = at + 30 * minute;
    expect(h.send({ type: "tick" }).effects).toEqual([]);
    h.now = at + 65 * minute;
    expect(h.send({ type: "tick" }).effects).toContainEqual(expect.objectContaining({ type: "notify", threadId: "long", reason: "warn" }));
    h.now = at + 75 * minute; h.send({ type: "tick" }); expect(h.state.leases).toEqual([]);
    h.request("other"); h.open();
    h.send({ type: "request", hostId: "h2", threadId: "long", pool: "heavy", job: "long", estMs: 60 * minute });
    h.open("h2"); h.now += minute;
    h.send({ type: "heartbeat", threadId: "long" });
    expect(h.state.leases.find(l => l.hostId === "h2")?.expiresAt).toBe(h.now + 75 * minute);
  });

  it("refuses estimates above the ceiling and caps a stored long estimate's lease time", () => {
    const h = harness();
    for (const type of ["request", "acquire"] as const) {
      const r = h.send({ type, hostId: "h", threadId: "big", pool: "heavy", job: "suite", estMs: 1_100_000 * minute } as Input);
      expect(r.result).toMatchObject({ ok: false, error: { code: "invalid-input", message: expect.stringContaining("--est 45m") } });
    }
    expect(h.state.requests).toEqual([]);
    h.send({ type: "request", hostId: "h", threadId: "big", pool: "heavy", job: "suite", estMs: 12 * 60 * minute });
    h.state.requests[0].estMs = 1_100_000 * minute; // state written before the ceiling existed
    h.open(); expect(h.state.leases[0].expiresAt).toBe(h.now + 12 * 60 * minute + 15 * minute);
  });

  it("archive/deletion frees owned leases and cancels queued requests", () => {
    for (const reason of ["archived", "deleted"] as const) {
      const h = harness(); h.request("a"); h.open(); h.request("a", "normal", "heavy", "h2");
      const ended = h.send({ type: "threadEnded", threadId: "a", reason });
      expect(h.state.requests).toEqual([]); expect(h.state.leases).toEqual([]);
      expect(ended.result).toMatchObject({ ok: true, data: { released: [expect.any(String)], canceled: [expect.any(String)] } });
    }
  });

  it("sends no thread notice for a local-model transfer or its return; the observer and audit still see it", () => {
    const h = harness({ observerThreadId: "obs", observerEvents: ["transfer"] }); h.sample(50, 1);
    h.send({ type: "request", threadId: "owner", hostId: "h", pool: "local-model", job: "ask", estMs: minute });
    const given = h.send({ type: "transfer", threadId: "owner", toThreadId: "child", isChild: true });
    expect(given.result.ok).toBe(true);
    expect(given.effects.filter(e => e.type === "notify").map(e => e.type === "notify" && e.threadId)).toEqual(["obs"]);
    expect(given.effects).toContainEqual(expect.objectContaining({ type: "audit", event: expect.objectContaining({ type: "transfer" }) }));
    const back = h.send({ type: "release", threadId: "child" });
    expect(back.effects.filter(e => e.type === "notify").map(e => e.type === "notify" && e.threadId)).toEqual(["obs"]);
    expect(h.state.leases[0].holderThreadId).toBe("owner");
    // The parent's release, an expiry warning and a revoke never wake the child; the owner hears the warning and the revoke.
    const notified = (t: Transition) => t.effects.flatMap(e => e.type === "notify" && e.threadId !== "obs" ? [`${e.reason}:${e.threadId}`] : []);
    h.send({ type: "transfer", threadId: "owner", toThreadId: "child", isChild: true });
    expect(notified(h.send({ type: "release", threadId: "owner" }))).toEqual([]);
    h.send({ type: "request", threadId: "owner", hostId: "h", pool: "local-model", job: "ask", estMs: minute }); h.send({ type: "transfer", threadId: "owner", toThreadId: "child", isChild: true });
    h.now = h.state.leases[0].expiresAt - 60_000;
    expect(notified(h.send({ type: "tick" }))).toEqual(["warn:owner"]);
    const before = h.state.leases[0].expiresAt; h.now += 1_000;
    expect((h.send({ type: "heartbeat", threadId: "owner" }).result as { data: { leases: unknown[] } }).data.leases).toHaveLength(1); // the owner keeps it alive
    expect(h.state.leases[0].expiresAt).toBeGreaterThan(before);
    expect(notified(h.send({ type: "revoke", leaseId: h.state.leases[0].id, reason: "manager" }))).toEqual(["revoke:owner"]);
    // A heavy transfer still tells the child.
    h.request("p"); h.open(); h.open();
    expect(notified(h.send({ type: "transfer", threadId: "p", toThreadId: "c", isChild: true }))).toEqual(["transfer:c"]);
  });

  it("transfers only owned leases to children; child release/end returns and owner end frees", () => {
    for (const end of [false, true]) {
      const h = harness(); h.request("owner"); h.open(); const id = h.state.leases[0].id;
      expect(h.send({ type: "transfer", threadId: "owner", toThreadId: "owner", isChild: true }).result.ok).toBe(false);
      expect(h.send({ type: "transfer", threadId: "owner", toThreadId: "child", isChild: false }).result.ok).toBe(false);
      h.send({ type: "transfer", threadId: "owner", toThreadId: "child", isChild: true });
      h.request("child"); h.request("owner"); expect(h.state.requests).toEqual([]);
      expect(h.send({ type: "transfer", threadId: "child", toThreadId: "grandchild", isChild: true }).result.ok).toBe(false);
      expect(h.send({ type: "release", threadId: "stranger", leaseId: id }).result.ok).toBe(false);
      const returned = end ? h.send({ type: "threadEnded", threadId: "child", reason: "archived" }) : h.send({ type: "release", threadId: "child" });
      expect(h.state.leases[0].holderThreadId).toBe("owner");
      expect(returned.effects).toContainEqual(expect.objectContaining({ type: "notify", threadId: "owner", reason: "transfer" }));
      h.send({ type: "transfer", threadId: "owner", toThreadId: "child", isChild: true });
      const freed = h.send({ type: "threadEnded", threadId: "owner", reason: "deleted" });
      expect(h.state.leases).toEqual([]);
      expect(freed.effects).toContainEqual(expect.objectContaining({ type: "notify", threadId: "child" }));
    }
  });

  it("counts gate readings that arrive slightly before the interval", () => {
    const h = harness(); h.request("a"); h.sample(50, 1); h.now += 14_976; h.sample(50, 1);
    expect(h.state.leases).toHaveLength(1);
  });

  it("does not message a holder whose acquire is waiting for the grant", () => {
    const h = harness(); h.send({ type: "acquire", threadId: "a", hostId: "h", pool: "heavy", job: "a tests", estMs: minute });
    h.request("b");
    const notices = [...h.open().effects, ...h.open().effects].flatMap(e => e.type === "notify" && e.reason === "grant" ? [e.threadId] : []);
    expect(h.state.leases.map(l => l.holderThreadId)).toEqual(["a", "b"]);
    expect(notices).toEqual(["b"]);
  });

  it("does not message the thread whose own done releases the lease", () => {
    const h = harness(); const useId = (h.send({ type: "acquire", threadId: "a", hostId: "h", pool: "heavy", job: "a tests", estMs: minute }).result as { data: { useId: string } }).data.useId;
    h.open();
    const freed = h.send({ type: "done", threadId: "a", useId });
    expect(h.state.leases).toEqual([]);
    expect(freed.effects.filter(e => e.type === "notify")).toEqual([]);
  });

  it("grants plain requests with JSON-safe use fields", () => {
    const h = harness(); h.request("a"); h.open();
    expect(h.state.leases[0]).toMatchObject({ uses: [], autoRelease: false, graceUntil: null });
  });

  it("releases a granted lease by its request id", () => {
    const h = harness(); h.request("a"); const requestId = h.state.requests[0].id; h.open(); const leaseId = h.state.leases[0].id;
    expect(h.send({ type: "release", threadId: "b", leaseId: requestId }).result.ok).toBe(false);
    expect(h.send({ type: "release", threadId: "a", leaseId: requestId }).result).toEqual({ ok: true, data: { released: [leaseId], returned: [], canceled: [] } });
    expect(h.state.leases).toEqual([]);
  });

  it("notifies the holder and observer when the owner releases a transferred lease", () => {
    const h = harness({ observerThreadId: "manager", observerEvents: ["grant", "release"] }); h.request("owner");
    const granted = h.open().effects.filter(e => e.type === "notify");
    expect(granted.map(e => e.threadId)).toEqual(["owner", "manager"]);
    h.send({ type: "transfer", threadId: "owner", toThreadId: "child", isChild: true });
    const freed = h.send({ type: "release", threadId: "owner" }).effects.filter(e => e.type === "notify");
    expect(freed.map(e => e.threadId)).toEqual(["child", "manager"]);
  });

  it("preserves live leases on capacity reduction, raises immediately, uses lowest free index", () => {
    const h = harness(); h.request("a"); h.request("b"); h.open(); h.open();
    h.settings.capacities.heavy = 1;
    h.send({ type: "setCapacity", hostId: "h", pool: "heavy", capacity: 1 });
    expect(h.state.leases).toHaveLength(2);
    h.request("c"); h.open(); expect(h.state.leases).toHaveLength(2);
    h.settings.capacities.heavy = 3;
    h.send({ type: "setCapacity", hostId: "h", pool: "heavy", capacity: 3 });
    h.send({ type: "tick" }); expect(h.state.leases).toHaveLength(3);
    expect(h.state.leases[2].slotIndex).toBe(2);
    h.send({ type: "release", threadId: "a" }); h.request("d"); h.open();
    expect(h.state.leases.at(-1)?.slotIndex).toBe(0);
  });

  it("leases ports per host, excludes collisions, is idempotent, and keeps until last held lease", () => {
    const h = harness({ portRange: { from: 42000, to: 42001 } });
    expect(h.send({ type: "portLease", hostId: "h", threadId: "a", port: 42000 }).result.ok).toBe(false);
    h.request("a"); h.request("b"); h.open(); h.open();
    h.request("a", "normal", "local-model"); h.open();
    h.send({ type: "portLease", hostId: "h", threadId: "a", port: 42000 });
    h.now += minute;
    expect(h.send({ type: "portLease", hostId: "h", threadId: "a", port: 42001 }).result).toMatchObject({ ok: true, data: { port: 42000 } });
    expect(h.state.leases.filter(l => l.holderThreadId === "a").every(l => l.lastHeartbeatAt === h.now)).toBe(true);
    expect(h.send({ type: "portLease", hostId: "h", threadId: "b", port: 42000 }).result).toMatchObject({ ok: false, error: { code: "port-in-use" } });
    expect(portCandidates(h.state, "h", h.settings)).toEqual([42001]);
    expect(portCandidates(h.state, "other", h.settings)).toEqual([42000, 42001]);
    const id = h.state.leases.find(l => l.holderThreadId === "a")!.id;
    h.send({ type: "release", threadId: "a", leaseId: id }); expect(h.state.ports).toHaveLength(1);
    h.send({ type: "release", threadId: "a" }); expect(h.state.ports).toEqual([]);
    expect(h.state.audit.at(-1)?.type).toBe("port-release");
  });

  it("cleans ports after expiry, revoke, archive and transfer away from the last lease", () => {
    for (const action of ["expire", "revoke", "archive", "transfer"] as const) {
      const h = harness(); h.request("a"); h.open();
      h.send({ type: "portLease", hostId: "h", threadId: "a", port: 41000 });
      const lease = h.state.leases[0];
      if (action === "expire") { h.now = lease.expiresAt; h.send({ type: "tick" }); }
      if (action === "revoke") h.send({ type: "revoke", leaseId: lease.id, reason: "needed" });
      if (action === "archive") h.send({ type: "threadEnded", threadId: "a", reason: "archived" });
      if (action === "transfer") h.send({ type: "transfer", threadId: "a", toThreadId: "child", isChild: true });
      expect(h.state.ports).toEqual([]);
    }
  });

  it("manual mode never auto-grants; local-model checks only free memory, not CPU or the streak", () => {
    const h = harness({ grantMode: "manual" }); h.request("a", "normal", "local-model"); h.open(); h.send({ type: "tick" });
    expect(h.state.leases).toEqual([]);
    h.send({ type: "grant", requestId: h.state.requests[0].id }); expect(h.state.leases[0].pool).toBe("local-model");
    const auto = harness({ capacities: { heavy: 4, "local-model": 2 } });
    auto.request("a", "normal", "local-model"); auto.request("c"); expect(auto.state.leases).toEqual([]); // no reading yet
    auto.sample(50, 99); // CPU busy, memory free
    expect(auto.state.leases.map(l => l.pool)).toEqual(["local-model"]);
    auto.sample(10, 1); auto.request("b", "normal", "local-model"); // memory short
    expect(auto.state.leases.map(l => l.holderThreadId)).toEqual(["a"]);
    auto.sample(50, 99); expect(auto.state.leases.map(l => l.holderThreadId)).toEqual(["a", "b"]);
    const granted = auto.request("d", "normal", "local-model"); // pool full: stays queued
    expect(granted.result).toMatchObject({ ok: true, data: { kind: "queued" } });
  });

  it("keeps a finished local-model lease for a 90 s grace, re-acquires it without a gate and then frees it quietly", () => {
    const h = harness(); h.sample(50, 99);
    const acquire = () => h.send({ type: "acquire", threadId: "a", hostId: "h", pool: "local-model", job: "turn", estMs: minute });
    const first = acquire().result as { ok: true; data: { kind: string; useId: string; lease: { id: string } } };
    expect(first.data.kind).toBe("leased"); const leaseId = first.data.lease.id;
    h.send({ type: "done", threadId: "a", useId: first.data.useId });
    expect(h.state.leases[0]).toMatchObject({ id: leaseId, graceUntil: h.now + 90_000 });
    h.sample(5, 99); h.now += 60_000; // gate fails meanwhile; the same thread still gets its lease back
    const second = acquire().result as { ok: true; data: { kind: string; useId: string; lease: { id: string } } };
    expect(second.data).toMatchObject({ kind: "leased", lease: { id: leaseId } }); expect(h.state.leases[0].graceUntil).toBeNull();
    h.send({ type: "done", threadId: "a", useId: second.data.useId });
    h.now += 89_000; expect(h.send({ type: "tick" }).state.leases).toHaveLength(1);
    h.now += 1_000; const end = h.send({ type: "tick" });
    expect(h.state.leases).toEqual([]);
    expect(end.effects.filter(e => e.type === "notify" && e.threadId === "a")).toEqual([]);
    const heavy = h.send({ type: "acquire", threadId: "b", hostId: "h", pool: "heavy", job: "suite", estMs: minute }).result as { ok: true; data: { useId: string } };
    h.open(); h.send({ type: "done", threadId: "b", useId: heavy.data.useId }); expect(h.state.leases).toEqual([]); // heavy frees at once
  });

  it("gives each registered device its own local-model capacity: unpinned work takes the first free device, then this Mac", () => {
    const h = harness(); h.sample(50, 99); // CPU busy: only memory matters for this Mac
    const ask = (threadId: string, device?: string) => h.send({ type: "request", threadId, hostId: "h", pool: "local-model", job: "ask", estMs: minute, ...(device ? { device } : {}) });
    expect(ask("x", "M1").result).toMatchObject({ ok: false, error: { code: "invalid-input", message: expect.stringContaining("not registered") } });
    expect(h.send({ type: "request", threadId: "x", hostId: "h", pool: "heavy", job: "suite", estMs: minute, device: "M1" }).result.ok).toBe(false);
    expect(h.send({ type: "devices", hostId: "h", devices: [{ name: "local", capacity: 1 }] }).result.ok).toBe(false);
    expect(h.send({ type: "devices", hostId: "h", devices: [{ name: "M1", capacity: 1 }] }).result).toMatchObject({ ok: true, data: { devices: [{ name: "M1", capacity: 1 }] } });
    const auditTail = h.state.audit.length;
    expect(h.send({ type: "devices", hostId: "h", devices: [{ name: "M1", capacity: 1 }] }).effects).toEqual([]); // a repeat probe writes nothing
    expect(h.state.audit.length).toBe(auditTail);
    h.sample(50, 1); h.now += 15_000; h.sample(50, 1); expect(h.state.hosts.h.gate.streak).toBe(2);
    expect(ask("a").result).toMatchObject({ ok: true, data: { kind: "leased", lease: { device: "M1" } } });
    expect(h.state.hosts.h.gate.streak).toBe(2); // a grant on another device leaves this Mac's streak alone
    h.sample(50, 99);
    const onMac = ask("b").result as { ok: true; data: { kind: string; lease: { device?: string } } };
    expect(onMac.data.kind).toBe("leased"); expect(onMac.data.lease.device).toBeUndefined();
    expect(ask("c", "M1").result).toMatchObject({ ok: true, data: { kind: "queued", request: { device: "M1" } } });
    expect(ask("d").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect(ask("a").result).toMatchObject({ ok: true, data: { kind: "leased", lease: { device: "M1" } } }); // unpinned call reuses its lease
    const pools = statusSnapshot(h.state, { now: h.now, settings: h.settings }, "h").pools.filter(p => p.pool === "local-model");
    expect(pools.map(p => [p.device, p.capacity, p.leases.length, p.queue.map(r => r.threadId)])).toEqual([[undefined, 1, 1, ["d"]], ["M1", 1, 1, ["c"]]]);
    // Pinned c waits for M1 even though d asked later and could take any device.
    h.send({ type: "release", threadId: "a" }); h.send({ type: "tick" });
    expect(h.state.leases.find(l => l.holderThreadId === "c")?.device).toBe("M1");
    expect(h.state.requests.map(r => r.threadId)).toEqual(["d"]);
    // Unregistering keeps the live lease; a request pinned to it waits.
    h.send({ type: "devices", hostId: "h", devices: [] });
    expect(h.state.leases.find(l => l.holderThreadId === "c")).toBeDefined();
    expect(ask("x", "M1").result.ok).toBe(false);
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, "h").pools.find(p => p.device === "M1")).toMatchObject({ capacity: 0, leases: [{ holderThreadId: "c" }] });
    // `local` pins this Mac, which still has its memory check.
    h.sample(5, 1); h.send({ type: "release", threadId: "b" });
    expect(h.state.requests.map(r => r.threadId)).toEqual(["d"]);
    h.sample(50, 99); expect(h.state.leases.find(l => l.holderThreadId === "d")?.device).toBeUndefined();
    expect(ask("e", "local").result).toMatchObject({ ok: true, data: { kind: "queued", request: { device: "local" } } });
  });

  it("spills opted-in heavy work to another machine only when its own host is full; nothing else leaves its host", () => {
    const remote = (connected = true) => ({ ...structuredClone(DEFAULT_SETTINGS), hosts: undefined, capacities: { heavy: 1, "local-model": 0 }, gated: false, connected });
    const h = harness({ capacities: { heavy: 1, "local-model": 1 }, hosts: { r: remote() } as unknown as Settings["hosts"] });
    h.sample(50, 1, "r"); // another machine's check is its probe reading
    const acquire = (threadId: string, extra: Record<string, unknown> = {}) => h.send({ type: "acquire", threadId, hostId: "h", pool: "heavy", job: "suite", estMs: minute, ...extra } as Input).result as { ok: boolean; data: { kind: string; useId: string; lease?: { id: string; hostId: string; homeHostId?: string } } };
    h.open();
    expect(acquire("a", { spill: true }).data).toMatchObject({ kind: "leased", lease: { hostId: "h" } }); // own host first
    expect(h.state.leases[0].homeHostId).toBeUndefined();
    h.open(); const streak = h.state.hosts.h.gate.streak;
    const b = acquire("b", { spill: true }).data;
    expect(b).toMatchObject({ kind: "leased", lease: { hostId: "r", homeHostId: "h" } });
    expect(h.state.hosts.h.gate.streak).toBe(streak); // a grant elsewhere leaves this Mac's streak alone
    expect(acquire("b", { spill: true }).data).toMatchObject({ kind: "leased", lease: { id: b.lease!.id } }); // a second use joins it
    expect(h.state.leases.find(l => l.id === b.lease!.id)?.uses).toHaveLength(2);
    expect(acquire("c").data.kind).toBe("queued"); // without spill it waits for its own host
    expect(acquire("d", { spill: true }).data.kind).toBe("queued"); // every candidate is full
    expect((h.send({ type: "acquire", threadId: "e", hostId: "h", pool: "local-model", job: "ask", estMs: minute, spill: true } as Input)).result.ok).toBe(false);
    const pools = statusSnapshot(h.state, { now: h.now, settings: h.settings }, ["h", "r"]).pools;
    expect(pools.map(p => [p.hostId, p.pool, p.leases.length, p.queue.length])).toEqual([["h", "heavy", 1, 2], ["h", "local-model", 0, 0], ["h", "service", 0, 0], ["r", "heavy", 1, 0]]);
    // A thread on the other machine leases its capacity at once, with no machine check there.
    const own = harness({ hosts: { r: remote() } as unknown as Settings["hosts"] });
    own.sample(50, 1, "r");
    expect(own.send({ type: "request", threadId: "child", hostId: "r", pool: "heavy", job: "suite", estMs: minute }).result).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "r" } } });
    // A disconnected machine is skipped.
    const off = harness({ capacities: { heavy: 0, "local-model": 1 }, hosts: { r: remote(false) } as unknown as Settings["hosts"] });
    off.open();
    expect((off.send({ type: "acquire", threadId: "x", hostId: "h", pool: "heavy", job: "suite", estMs: minute, spill: true } as Input).result as { data: { kind: string } }).data.kind).toBe("queued");
  });

  it("prefers an eligible configured host and falls back for local, unavailable or unknown hosts", () => {
    for (const scenario of ["preferred", "full", "gate", "tools", "disconnected", "unknown", "local", "empty"]) {
      const remote = { ...structuredClone(DEFAULT_SETTINGS), hosts: undefined, capacities: { heavy: scenario === "full" ? 0 : 1, "local-model": 0 }, gated: false, connected: scenario !== "disconnected", tools: [] };
      const h = harness({ preferHost: scenario === "unknown" ? "typo" : scenario === "empty" ? "" : "r", hosts: { r: remote } as unknown as Settings["hosts"], machineTools: { h: ["go"] } });
      h.sample(scenario === "gate" ? 5 : 50, 1, "r");
      h.open();
      const result = h.send({ type: "acquire", threadId: "a", hostId: "h", pool: "heavy", job: "suite", estMs: minute, place: scenario === "local" ? "local" : "auto", needs: scenario === "tools" ? ["go"] : [] } as Input).result;
      if (scenario === "local") { h.open(); expect(h.state.leases[0]?.hostId).toBe("h"); }
      else expect(result, scenario).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: scenario === "preferred" ? "r" : "h" } } });
    }
  });

  it("uses current preference when granting queued requests", () => {
    const remote = { ...structuredClone(DEFAULT_SETTINGS), hosts: undefined, capacities: { heavy: 0, "local-model": 0 }, gated: false, connected: true };
    const h = harness({ capacities: { heavy: 0, "local-model": 1 }, hosts: { r: remote } as unknown as Settings["hosts"] });
    h.sample(50, 1, "r"); h.open();
    h.send({ type: "acquire", threadId: "a", hostId: "h", pool: "heavy", job: "suite", estMs: minute, place: "auto" } as Input);
    expect(h.state.requests).toHaveLength(1);
    h.settings.preferHost = "r"; h.settings.hosts.r.capacities.heavy = 1;
    h.send({ type: "tick" });
    expect(h.state.leases[0]?.hostId).toBe("r");
    h.settings.hosts.r.connected = false;
    h.settings.capacities.heavy = 1;
    h.send({ type: "acquire", threadId: "b", hostId: "h", pool: "heavy", job: "suite", estMs: minute, place: "auto" } as Input);
    expect(h.state.leases.find(l => l.holderThreadId === "b")?.hostId).toBe("h");
  });

  it("honors placement and tool constraints when joining uses", () => {
    const remote = { ...structuredClone(DEFAULT_SETTINGS), hosts: undefined, capacities: { heavy: 1, "local-model": 0 }, gated: false, connected: true, tools: ["go"] };
    const h = harness({ capacities: { heavy: 1, "local-model": 1 }, hosts: { r: remote } as unknown as Settings["hosts"], machineTools: { h: ["go", "docker"] } });
    h.sample(50, 1, "r");
    const ask = (threadId: string, place: "auto" | "local", needs: string[] = []) => h.send({ type: "acquire", threadId, hostId: "h", pool: "heavy", job: "suite", estMs: minute, place, needs } as Input).result;
    h.open(); expect(ask("a", "auto")).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "h" } } });
    expect(ask("b", "auto", ["go"])).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "r" } } });
    expect(ask("b", "local")).toMatchObject({ ok: true, data: { kind: "busy" } });
    expect(ask("b", "auto", ["docker"])).toMatchObject({ ok: true, data: { kind: "busy" } });
    expect(ask("b", "auto", ["go"])).toMatchObject({ ok: true, data: { kind: "leased" } });
    expect(ask("c", "auto", ["go"])).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect(ask("c", "local", ["docker"])).toMatchObject({ ok: true, data: { kind: "queued", request: { place: "local", needs: ["go", "docker"] } } });
    expect(ask("d", "auto", ["go"])).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.send({ type: "release", threadId: "b", all: true });
    expect(h.state.requests.find(r => r.threadId === "c")?.place).toBe("local");
    expect(h.state.leases.find(l => l.holderThreadId === "d")?.hostId).toBe("r");
  });

  it("tells the thread and the observer once when a queued request is dropped because its use expired", () => {
    const h = harness({ observerThreadId: "obs", observerEvents: ["expire", "release"] });
    const notices = (t: Transition) => t.effects.flatMap(e => e.type === "notify" ? [`${e.reason}:${e.threadId}`] : []);
    const queue = (threadId: string, pool: "heavy" | "local-model") => (h.send({ type: "acquire", threadId, hostId: "h", pool, job: "suite", estMs: minute }).result as { data: { kind: string; useId: string } }).data;
    h.sample(5, 99); // memory too low: both pools queue
    expect(queue("a", "heavy").kind).toBe("queued"); expect(queue("m", "local-model").kind).toBe("queued");
    h.now += 600_000;
    const tick = h.send({ type: "tick" });
    expect(notices(tick).sort()).toEqual(["expire:a", "expire:obs", "expire:obs"]);
    expect(tick.effects.find(e => e.type === "notify" && e.threadId === "a")).toMatchObject({ title: "Queued request dropped" });
    expect(tick.effects.filter(e => e.type === "audit").map(e => e.type === "audit" && e.event.type)).toEqual(["use-expired", "release", "use-expired", "release"]);
    expect(h.state.requests).toEqual([]);
    // A detached request whose grace ends sends its thread the same single notice.
    const use = queue("d", "heavy");
    h.send({ type: "detach", threadId: "d", useId: use.useId }); h.now += 600_000;
    expect(notices(h.send({ type: "tick" })).filter(n => n.includes(":d"))).toEqual(["expire:d"]);
    // An observer that follows only `release` still gets exactly one notice.
    const r = harness({ observerThreadId: "obs", observerEvents: ["release"] }); r.sample(5, 99);
    r.send({ type: "acquire", threadId: "a", hostId: "h", pool: "heavy", job: "suite", estMs: minute }); r.now += 600_000;
    expect(notices(r.send({ type: "tick" })).sort()).toEqual(["expire:a", "release:obs"]);
  });

  it("restore retains leases and ports but requires fresh samples", () => {
    const h = harness(); h.request("a"); h.open(); h.open();
    h.send({ type: "portLease", hostId: "h", threadId: "a", port: 41000 });
    const old = structuredClone(h.state);
    h.send({ type: "restored" });
    expect(h.state.leases).toEqual(old.leases); expect(h.state.ports).toEqual(old.ports);
    expect(h.state.hosts.h.gate.streak).toBe(0);
    h.request("b"); h.send({ type: "tick" }); expect(h.state.leases).toHaveLength(1);
    h.open(); expect(h.state.leases).toHaveLength(2);
  });

  it("prioritize keeps timestamps; queries are isolated JSON and audit tail is bounded", () => {
    const h = harness(); h.request("a"); h.now = 5; h.request("b");
    const id = h.state.requests[1].id;
    h.send({ type: "prioritize", requestId: id, priority: "urgent" });
    const snapshot = statusSnapshot(h.state, { now: h.now, settings: h.settings });
    expect(snapshot.pools[0].queue[0]).toMatchObject({ id, createdAt: 5 });
    snapshot.pools[0].queue[0].job = "changed"; expect(h.state.requests[1].job).toBe("b tests");
    h.open(); expect(h.state.leases[0].holderThreadId).toBe("b");
    h.now += minute; h.send({ type: "gate", threadId: "b", hostId: "h" });
    expect(h.state.leases[0].lastHeartbeatAt).toBe(h.now);
    for (let i = 0; i < 55; i++) h.send({ type: "prioritize", requestId: h.state.requests[0].id, priority: "normal" });
    expect(h.state.audit).toHaveLength(50);
    const audit = statusSnapshot(h.state, { now: h.now, settings: h.settings }).audit;
    expect(audit).toHaveLength(50);
    expect(audit.every(e => e.type !== "gate")).toBe(true);
    expect(audit.map(e => e.seq)).toEqual([...audit.map(e => e.seq)].sort((a, b) => b - a));
    expect(logSince(h.state, { since: h.now, limit: 2 })).toHaveLength(2);
    expect(logSince(h.state, { since: h.now + 1 })).toEqual([]);
    expect(logSince(h.state, { limit: 0 })).toEqual([]);
    expect(JSON.parse(JSON.stringify(h.state))).toEqual(h.state);
  });

  it("does not mutate inputs, isolates hosts, and rejects invalid values transactionally", () => {
    const h = harness(); const before = structuredClone(h.state);
    h.request("a"); expect(before).toEqual(initialState());
    const state = structuredClone(h.state);
    const first = apply(state, { type: "tick" }, { now: h.now, settings: h.settings });
    expect(apply(state, { type: "tick" }, { now: h.now, settings: h.settings })).toEqual(first);
    expect(state).toEqual(h.state);
    for (const input of [
      { type: "request", hostId: "h", pool: "unknown", threadId: "b", job: "j", estMs: 1 },
      { type: "request", hostId: "h", pool: "heavy", threadId: "b", job: "", estMs: 1 },
      { type: "request", hostId: "h", pool: "heavy", threadId: "b", job: "j", estMs: -1 },
      { type: "setCapacity", hostId: "h", pool: "heavy", capacity: -1 },
      { type: "gateSample", hostId: "h", memFreePct: 101, load1: 0, at: 0 },
    ]) {
      const result = h.send(input as Input);
      expect(result.result.ok).toBe(false); expect(result.effects).toEqual([]); expect(h.state).toEqual(state);
    }
    h.request("a", "normal", "heavy", "h2"); h.open("h2");
    expect(h.state.leases.map(l => l.hostId)).toEqual(["h2"]);
    expect(h.state.requests[0].hostId).toBe("h");
    expect(validateSettings({ ...h.settings, heartbeatIntervalMs: h.settings.leaseTtlMs })).toBeTypeOf("string");
    h.settings.hosts.h = { ...structuredClone(DEFAULT_SETTINGS), capacities: { heavy: 0, "local-model": 1 } };
    h.open(); expect(h.state.leases.filter(l => l.hostId === "h")).toEqual([]);
  });
});


it("release cancels all queued pools or a single owned request", () => {
  const h = harness(); h.request("a"); h.request("a", "normal", "local-model");
  const id = h.state.requests[0].id;
  expect(h.send({ type: "release", threadId: "b", leaseId: id }).result.ok).toBe(false);
  expect(h.send({ type: "release", threadId: "a", leaseId: id }).result).toMatchObject({ ok: true, data: { canceled: [id] } });
  expect(h.state.requests).toHaveLength(1);
  h.send({ type: "release", threadId: "a" }); expect(h.state.requests).toHaveLength(0);
});
it("a release without an ID refuses when the thread has several leases or requests", () => {
  const h = harness(); h.request("a"); h.request("a", "normal", "local-model");
  const refused = h.send({ type: "release", threadId: "a" }).result;
  expect(refused).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  expect(!refused.ok && refused.error.message).toContain("bb slots release --all");
  expect(h.state.requests).toHaveLength(2);
  expect(h.send({ type: "release", threadId: "a", all: true }).result).toMatchObject({ ok: true });
  expect(h.state.requests).toHaveLength(0);
});
it("warning and grant name exact commands with a relative expiry", () => {
  const h = harness(); h.request("a");
  expect(h.open().effects.some(e => rendered(e).includes("Run heavy commands through `slots-run` (`bb slots wrapper`); release with `bb slots release"))).toBe(true);
  h.now = h.state.leases[0].expiresAt - h.settings.heartbeatIntervalMs;
  const warning = h.send({ type: "tick" }).effects.find(e => e.type === "notify");
  expect(rendered(warning)).toContain(`- Expires: in ${h.settings.heartbeatIntervalMs / minute}m`);
  expect(rendered(warning)).not.toContain(new Date(h.state.leases[0].expiresAt).toISOString());
  expect(rendered(warning)).toContain("bb slots heartbeat");
});

const observerCopies = (change: Transition, reason?: string) => change.effects.filter(e => e.type === "notify" && e.threadId === "manager" && (!reason || e.reason === reason));
it("filters default revocation copies and avoids duplicate owner/holder messages", () => {
  for (const observerThreadId of ["manager", "a", "child"]) {
    const h = harness({ observerThreadId }); h.request("a"); h.open();
    h.send({ type: "transfer", threadId: "a", toThreadId: "child", isChild: true });
    const result = h.send({ type: "revoke", leaseId: h.state.leases[0].id, reason: "needed" });
    expect(result.effects.filter(e => e.type === "notify" && e.threadId === observerThreadId)).toHaveLength(1);
  }
});
it("copies opt-in grants, releases, transfers, returns and capacity", () => {
  for (const ended of [false, true]) {
    const h = harness({ observerThreadId: "manager", observerEvents: ["grant", "release", "transfer", "capacity"] });
    h.request("a"); expect(observerCopies(h.open(), "grant")).toHaveLength(1);
    expect(observerCopies(h.send({ type: "transfer", threadId: "a", toThreadId: "child", isChild: true }), "transfer")).toHaveLength(1);
    expect(observerCopies(h.send({ type: "release", threadId: "child" }), "transfer")).toHaveLength(1);
    expect(observerCopies(ended ? h.send({ type: "threadEnded", threadId: "a", reason: "archived" }) : h.send({ type: "release", threadId: "a" }), "release")).toHaveLength(1);
    expect(observerCopies(h.send({ type: "setCapacity", hostId: "h", pool: "heavy", capacity: 2 }), "capacity")).toHaveLength(1);
    h.request("b"); expect(observerCopies(h.send({ type: "release", threadId: "b" }), "release")).toHaveLength(1);
  }
});
it("empty filter preserves holder messages and suppresses every observer event", () => {
  const h = harness({ observerThreadId: "manager", observerEvents: [] }); h.request("a");
  expect(observerCopies(h.open())).toEqual([]);
  h.now = h.state.leases[0].expiresAt - h.settings.heartbeatIntervalMs;
  const warn = h.send({ type: "tick" }); expect(observerCopies(warn)).toEqual([]);
  expect(warn.effects).toContainEqual(expect.objectContaining({ type: "notify", threadId: "a", reason: "warn" }));
  h.now = h.state.leases[0].expiresAt; expect(observerCopies(h.send({ type: "tick" }))).toEqual([]);
  h.request("b"); h.sample(0, 50); h.now += 21 * minute;
  expect(observerCopies(h.send({ type: "tick" }))).toEqual([]);
  expect(observerCopies(h.send({ type: "setCapacity", hostId: "h", pool: "heavy", capacity: 0 }))).toEqual([]);
});
it.each(["gate", "capacity", "manual"])("sends no notice for a request that waits long: %s", blocker => {
  const h = harness({ observerThreadId: "manager", grantMode: blocker === "manual" ? "manual" : "auto",
    capacities: { heavy: blocker === "capacity" ? 0 : 4, "local-model": 1 } });
  h.sample(10, 30); h.request("a");
  h.now = 60 * minute; h.sample(9, 40);
  expect(h.send({ type: "tick" }).effects.filter(e => e.type === "notify")).toEqual([]);
  expect(h.state.requests).toHaveLength(1);
});

it("tracks independent uses through grant, renewal, completion and grace", () => {
  const h = harness();
  const acquire = () => h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: 10 * minute });
  acquire(); const first = h.state.requests[0].uses![0].id;
  acquire(); const second = h.state.requests[0].uses![1].id;
  expect(h.send({ type: "done", threadId: "b", useId: first }).result).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(h.send({ type: "detach", threadId: "a", useId: first }).result).toMatchObject({ ok: true, data: { kind: "queued", position: 1 } });
  h.open(); expect(h.state.leases[0].uses).toHaveLength(1);
  expect(h.send({ type: "transfer", threadId: "a", toThreadId: "child", isChild: true }).result).toMatchObject({ ok: false, error: { code: "in-use" } });
  h.now += minute; h.send({ type: "heartbeatUse", threadId: "a", useId: second });
  expect(h.state.leases[0].expiresAt).toBeGreaterThanOrEqual(h.state.leases[0].uses![0].expiresAt);
  h.send({ type: "done", threadId: "a", useId: second }); expect(h.state.leases).toHaveLength(0);
  acquire(); const id = h.state.requests[0].id; const use = h.state.requests[0].uses![0].id;
  h.send({ type: "detach", threadId: "a", useId: use }); acquire();
  expect(h.state.requests[0].id).toBe(id);
  h.send({ type: "detach", threadId: "a", useId: h.state.requests[0].uses![0].id });
  h.now += h.settings.heartbeatIntervalMs; h.send({ type: "tick" });
  expect(h.state.requests).toHaveLength(0); expect(h.state.audit.some(e => e.type === "unclaimed")).toBe(true);
});

it("tells the thread once when a timed-out wait is not repeated and its queued request is dropped", () => {
  const h = harness({ observerThreadId: "obs", observerEvents: ["expire", "release"] });
  h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: minute });
  h.send({ type: "detach", threadId: "a", useId: h.state.requests[0].uses![0].id });
  h.now += h.settings.heartbeatIntervalMs;
  const tick = h.send({ type: "tick" });
  expect(tick.effects.flatMap(e => e.type === "notify" ? [`${e.reason}:${e.threadId}`] : []).sort()).toEqual(["expire:a", "release:obs"]);
  const notice = rendered(tick.effects.find(e => e.type === "notify" && e.threadId === "a"));
  expect(notice).toContain("Queued request dropped");
  expect(notice).toContain("req-1");
  expect(notice).toContain("was not repeated within 10m");
  expect(notice).toContain("rerun your original `slots-run` or `bb slots acquire` command with the same arguments");
  expect(notice).not.toContain("request --wait");
  const observed = rendered(tick.effects.find(e => e.type === "notify" && e.threadId === "obs"));
  expect(observed).toContain("Slot released");
  expect(observed).toContain("Thread: `a`");
  expect(observed).not.toContain("Queue again");
  expect(h.state.audit.filter(e => e.type === "release")).toMatchObject([{ requestId: "req-1", reason: "unclaimed" }]);
  expect(h.send({ type: "tick" }).effects.filter(e => e.type === "notify")).toEqual([]);
});

it("sends an unclaimed drop on the release route, once when that route is the requester", () => {
  for (const [releaseThread, expected] of [["rel", ["Slot released:rel", "Queued request dropped:a"]], ["a", ["Queued request dropped:a"]]] as const) {
    const h = harness({ observerThreadId: "obs", observerEvents: ["expire", "release"], observerEventThreads: { expire: "exp", release: releaseThread } });
    h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: minute });
    h.send({ type: "detach", threadId: "a", useId: h.state.requests[0].uses![0].id });
    h.now += h.settings.heartbeatIntervalMs;
    expect(h.send({ type: "tick" }).effects.flatMap(e => e.type === "notify" ? [`${e.title}:${e.threadId}`] : [])).toEqual(expected);
  }
});

it("adds no notice for an unclaimed local-model request or an unclaimed granted lease", () => {
  const h = harness({ observerThreadId: "obs", observerEvents: ["expire", "release"] });
  const notices = () => h.send({ type: "tick" }).effects.flatMap(e => e.type === "notify" ? [`${e.title}:${e.threadId}`] : []);
  const acquire = (pool: "heavy" | "local-model", threadId: string) => {
    const { useId } = (h.send({ type: "acquire", hostId: "h", pool, threadId, job: "test", estMs: minute }).result as { data: { useId: string } }).data;
    h.send({ type: "detach", threadId, useId });
  };
  h.sample(5, 99);
  acquire("local-model", "m");
  h.now += h.settings.heartbeatIntervalMs;
  expect(notices()).toEqual(["Slot released:obs"]);
  expect(h.state.requests).toEqual([]);
  acquire("heavy", "a"); h.open();
  expect(h.state.leases).toHaveLength(1);
  h.now = h.state.leases[0].graceUntil!;
  expect(notices()).toEqual(["Slot released:a", "Slot released:obs"]); // as before: the lease's own release, no dropped-request notice
  expect(h.state.leases).toEqual([]);
});

it("expires uses independently of thread heartbeat and preserves plain leases", () => {
  const h = harness(); h.request("a"); h.open();
  h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: minute });
  const use = h.state.leases[0].uses![0].id;
  h.now += h.settings.heartbeatIntervalMs; h.send({ type: "heartbeat", threadId: "a" }); h.send({ type: "tick" });
  expect(h.state.leases).toHaveLength(1); expect(h.state.leases[0].uses).toEqual([]);
  expect(h.send({ type: "done", threadId: "a", useId: use }).result).toMatchObject({ ok: false, error: { code: "not-found" } });
});

it("joins a granted grace lease and releases after the retry finishes", () => {
  const h = harness();
  const acquire = () => h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: minute });
  acquire(); const id = h.state.requests[0].id;
  h.send({ type: "detach", threadId: "a", useId: h.state.requests[0].uses![0].id });
  h.open(); expect(h.state.leases[0]).toMatchObject({ requestId: id, uses: [] });
  expect(h.send({ type: "transfer", threadId: "a", toThreadId: "child", isChild: true }).result).toMatchObject({ ok: false, error: { code: "in-use" } });
  acquire(); const use = h.state.leases[0].uses![0].id;
  h.send({ type: "done", threadId: "a", useId: use }); expect(h.state.leases).toEqual([]);
});
it("retires only expired uses and cleans up an unclaimed granted lease", () => {
  const h = harness();
  const acquire = () => h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: minute });
  acquire(); acquire(); h.open();
  const [first, second] = h.state.leases[0].uses!;
  h.now += h.settings.heartbeatIntervalMs / 2;
  h.send({ type: "heartbeatUse", threadId: "a", useId: second.id });
  h.now = first.expiresAt; h.send({ type: "heartbeat", threadId: "a" }); h.send({ type: "tick" });
  expect(h.state.leases[0].uses?.map(u => u.id)).toEqual([second.id]);
  h.now = h.state.leases[0].uses![0].expiresAt; h.send({ type: "tick" }); expect(h.state.leases).toEqual([]);
  acquire(); h.send({ type: "detach", threadId: "a", useId: h.state.requests[0].uses![0].id }); h.open();
  h.now = h.state.leases[0].graceUntil!; h.send({ type: "tick" });
  expect(h.state.leases).toEqual([]); expect(h.state.audit.some(e => e.type === "unclaimed")).toBe(true);
});
it("rejects transferred owners and drops child uses when a lease returns", () => {
  const h = harness(); h.request("a"); h.open();
  h.send({ type: "transfer", threadId: "a", toThreadId: "child", isChild: true });
  const acq = (threadId: string) => h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId, job: "test", estMs: minute });
  expect(acq("a").result).toMatchObject({ ok: false, error: { code: "transferred" } });
  acq("child"); const use = h.state.leases[0].uses![0].id;
  expect(h.send({ type: "heartbeatUse", threadId: "a", useId: use }).result).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(h.send({ type: "detach", threadId: "a", useId: use }).result).toMatchObject({ ok: false, error: { code: "forbidden" } });
  h.send({ type: "threadEnded", threadId: "child", reason: "archived" });
  expect(h.state.leases[0]).toMatchObject({ holderThreadId: "a", uses: [] });
  expect(h.state.audit.some(e => e.type === "use-dropped")).toBe(true);
});
it("refreshes an almost-expired held lease and waits for all concurrent uses", () => {
  const h = harness(); h.request("a"); h.open();
  h.now = h.state.leases[0].expiresAt - 1;
  const acquire = () => h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: minute });
  acquire(); acquire(); const [a, b] = h.state.leases[0].uses!;
  expect(h.state.leases[0].expiresAt).toBeGreaterThanOrEqual(b.expiresAt);
  h.send({ type: "done", threadId: "a", useId: a.id }); h.send({ type: "done", threadId: "a", useId: b.id });
  expect(h.state.leases).toHaveLength(1);
  const auto = harness();
  const get = () => auto.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: minute });
  get(); get(); auto.open(); const [first, second] = auto.state.leases[0].uses!;
  auto.send({ type: "done", threadId: "a", useId: first.id }); expect(auto.state.leases).toHaveLength(1);
  auto.send({ type: "done", threadId: "a", useId: second.id }); expect(auto.state.leases).toHaveLength(0);
});
it("preserves the other waiter when one detaches and exposes a shared grant", () => {
  const h = harness();
  const acquire = () => h.send({ type: "acquire", hostId: "h", pool: "heavy", threadId: "a", job: "test", estMs: minute });
  acquire(); acquire(); const requestId = h.state.requests[0].id;
  const [first, second] = h.state.requests[0].uses!;
  h.send({ type: "detach", threadId: "a", useId: first.id });
  expect(h.state.requests[0]).toMatchObject({ id: requestId, graceUntil: null });
  acquire(); const third = h.state.requests[0].uses![1];
  h.open();
  for (const use of [second, third]) expect(h.send({ type: "heartbeatUse", threadId: "a", useId: use.id }).result)
    .toMatchObject({ ok: true, data: { kind: "leased", lease: { requestId }, useId: use.id } });
});

it.each(["release", "revoke", "expire", "archive"])("shows job and reason when a lease ends: %s", kind => {
  const h = harness(); h.request("a"); h.open();
  const id = h.state.leases[0].id;
  if (kind === "expire") h.now = h.state.leases[0].expiresAt;
  const result = kind === "expire" ? h.send({type:"tick"}) : kind === "revoke" ? h.send({type:"revoke",leaseId:id,reason:"revoked by manager"}) : kind === "archive" ? h.send({type:"threadEnded",threadId:"a",reason:"archived"}) : h.send({type:"release",threadId:"a"});
  const notices = result.effects.filter(e => e.type === "notify");
  // The owner already saw its own release in the CLI.
  if (kind === "release") return expect(notices).toEqual([]);
  const message = rendered(notices[0]);
  expect(message).toContain("\na tests\n- Lease:");
  const reason = {release:null, revoke:"revoked by manager", expire:null, archive:"`archived`"}[kind];
  if (reason) expect(message).toContain(`- Reason: ${reason}`); else expect(message).not.toContain("- Reason:");
});


describe("model coordination", () => {
  it("drains a mapped machine, blocks placement, and restores high capacity after the hold", () => {
    const base = structuredClone(DEFAULT_SETTINGS);
    const h = harness({ primaryHostId: "h", capacities: { heavy: 2, "local-model": 1 }, withModel: 0, deviceHosts: { GPU: "remote" }, modelHoldMinutes: 60,
      hosts: { remote: { ...base, gated: false, connected: true, capacities: { heavy: 3, "local-model": 0 }, withModel: 1 } } });
    h.sample(50, 1, "remote");
    h.send({ type: "devices", hostId: "h", devices: [{ name: "GPU", capacity: 1 }] });
    const heavy = (threadId: string, hostId = "remote") => h.send({ type: "acquire", hostId, threadId, pool: "heavy", job: "job", estMs: minute, place: "local" });
    heavy("a"); heavy("b");
    h.send({ type: "request", hostId: "h", threadId: "model", pool: "local-model", device: "GPU", job: "model", estMs: minute });
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, "remote").pools[0].mode).toMatchObject({ reason: "model-queued", admitting: false });
    h.request("c", "normal", "heavy", "remote"); expect(h.state.requests.some(r => r.threadId === "c")).toBe(true);
    h.send({ type: "release", threadId: "a", all: true });
    expect(h.state.leases.some(l => l.holderThreadId === "model")).toBe(true);
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, "remote").pools[0]).toMatchObject({ capacity: 1, mode: { reason: "model-running", admitting: true } });
    h.send({ type: "heartbeat", threadId: "model" });
    h.now = 59 * minute; h.send({ type: "heartbeat", threadId: "model" });
    h.now = 61 * minute; h.sample(50, 1, "remote"); h.send({ type: "tick" });
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, "remote").pools[0]).toMatchObject({ capacity: 3, mode: { reason: "hold-expired" } });
    expect(h.state.leases.some(l => l.holderThreadId === "c")).toBe(true);
  });
});

describe("model admission across machines", () => {
  it("blocks each free candidate until an unpinned model starts, then releases the other machine", () => {
    const base = structuredClone(DEFAULT_SETTINGS);
    const h = harness({ primaryHostId: "h", withModel: 0, deviceHosts: { GPU: "remote" }, hosts: { remote: { ...base, capacities: { heavy: 2, "local-model": 0 }, withModel: 0, gated: false, connected: true } } });
    h.sample(50, 1, "remote");
    h.send({ type: "devices", hostId: "h", devices: [{ name: "GPU", capacity: 1 }] });
    h.request("remote-heavy", "normal", "heavy", "remote");
    h.send({ type: "request", hostId: "h", threadId: "ask", pool: "local-model", job: "ask", estMs: minute });
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, ["h", "remote"]).pools.filter(p => p.pool === "heavy").map(p => p.mode?.admitting)).toEqual([false, false]);
    h.sample(50, 1);
    expect(h.state.leases.find(l => l.holderThreadId === "ask")?.device).toBeUndefined();
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, "remote").pools[0].mode).toBeUndefined();
  });
  it("does not link an unmapped model device to a machine", () => {
    const h = harness({ withModel: 0 });
    h.send({ type: "devices", hostId: "h", devices: [{ name: "GPU", capacity: 1 }] });
    h.send({ type: "request", hostId: "h", threadId: "ask", pool: "local-model", device: "GPU", job: "ask", estMs: minute });
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, "h").pools[0]).toMatchObject({ capacity: 4 });
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, "h").pools[0].mode).toBeUndefined();
  });
  it("does not let a follower on a busy device prolong a model hold", () => {
    const base = structuredClone(DEFAULT_SETTINGS);
    const h = harness({ deviceHosts: { GPU: "remote" }, modelHoldMinutes: 1, hosts: { remote: { ...base, gated: false, capacities: { heavy: 3, "local-model": 0 }, withModel: 0 } } });
    h.sample(50, 1, "remote");
    h.send({ type: "devices", hostId: "h", devices: [{ name: "GPU", capacity: 1 }] });
    for (const threadId of ["one", "two"]) h.send({ type: "request", hostId: "h", threadId, pool: "local-model", device: "GPU", job: "ask", estMs: minute });
    h.now = minute; h.send({ type: "tick" });
    expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }, "remote").pools[0]).toMatchObject({ capacity: 3, mode: { reason: "hold-expired", admitting: true } });
    h.request("heavy", "normal", "heavy", "remote");
    expect(h.state.leases.some(l => l.holderThreadId === "heavy")).toBe(true);
  });
});

it("placed heavy work skips a machine with a queued model even with spare capacity", () => {
  const base = structuredClone(DEFAULT_SETTINGS);
  const h = harness({ primaryHostId: "h", capacities: { heavy: 0, "local-model": 1 }, deviceHosts: { GPU: "remote" }, hosts: {
    remote: { ...base, gated: false, connected: true, capacities: { heavy: 4, "local-model": 0 }, withModel: 0 },
    other: { ...base, gated: false, connected: true, capacities: { heavy: 2, "local-model": 0 } },
  } });
  h.sample(50, 1, "remote"); h.sample(50, 1, "other");
  h.send({ type: "devices", hostId: "h", devices: [{ name: "GPU", capacity: 1 }] });
  h.request("running", "normal", "heavy", "remote");
  h.send({ type: "request", hostId: "h", threadId: "ask", pool: "local-model", device: "GPU", job: "ask", estMs: minute });
  h.send({ type: "acquire", hostId: "h", threadId: "placed", pool: "heavy", place: "auto", job: "suite", estMs: minute });
  expect(h.state.leases.find(l => l.holderThreadId === "placed")?.hostId).toBe("other");
});

describe("owner away", () => {
  const heavy = (h: ReturnType<typeof harness>, threadId: string) => h.request(threadId);
  const held = (h: ReturnType<typeof harness>) => h.state.leases.filter(l => l.pool === "heavy").map(l => l.holderThreadId);
  it("grants above the base value only in a tick with a fresh away sample, one per tick, and keeps leases on return", () => {
    const h = harness({ capacities: { heavy: 1, "local-model": 1 }, heavyAway: 3 });
    let clock = 100_000;
    const away = (at: number) => ({ samples: { h: at }, clock: () => clock });
    for (const id of ["a", "b", "c", "d"]) heavy(h, id);
    h.open();
    expect(held(h)).toEqual(["a"]);
    h.open(); h.request("e", "normal", "heavy"); h.send({ type: "request", threadId: "f", hostId: "h", pool: "heavy", job: "f", estMs: minute }, away(100_000));
    expect(held(h)).toEqual(["a"]); // a request transition never grants above the base value
    h.send({ type: "tick" }, away(100_000)); // tick, sample 0 s old: one extra, not two
    expect(held(h)).toEqual(["a", "b"]);
    h.open(); clock = 106_000; h.send({ type: "tick" }, away(100_000)); // the scheduling pass ran 6 s after the probe
    expect(held(h)).toEqual(["a", "b"]);
    h.open(); clock = 200_000; h.send({ type: "tick" }, away(197_000));
    expect(held(h)).toEqual(["a", "b", "c"]);
    h.open(); clock = 300_000; h.send({ type: "tick" }, away(300_000));
    expect(held(h)).toEqual(["a", "b", "c"]); // away capacity 3 is full
    // Owner back: no away flag; running leases continue, nothing above base is granted.
    h.open(); h.send({ type: "tick" }); h.send({ type: "release", threadId: "a" });
    expect(held(h)).toEqual(["b", "c"]);
    h.open(); h.send({ type: "tick" }); expect(held(h)).toEqual(["b", "c"]);
  });
  it("unset away capacity and a local-model mode keep the base or with-model value", () => {
    const now = { samples: { h: 0 }, clock: () => 0 };
    const unset = harness({ capacities: { heavy: 1, "local-model": 1 } });
    heavy(unset, "a"); heavy(unset, "b"); unset.open(); unset.open(); unset.send({ type: "tick" }, now);
    expect(held(unset)).toEqual(["a"]);
    const model = harness({ capacities: { heavy: 1, "local-model": 1 }, withModel: 1, heavyAway: 3 });
    model.request("m", "normal", "local-model"); heavy(model, "a"); heavy(model, "b");
    model.open(); model.open(); model.send({ type: "tick" }, now);
    expect(held(model)).toEqual(["a"]);
    expect(capacityFor(model.state, "h", "heavy", model.settings, undefined, 0, true)).toBe(1);
  });
  it("uses the away load limit only with an away reading for that machine", () => {
    const h = harness({ loadMax: 4, loadMaxAway: 8 });
    expect(h.sample(50, 5).result).toMatchObject({ ok: true, data: { passed: false } });
    expect(h.send({ type: "gateSample", hostId: "h", memFreePct: 50, load1: 5, at: 0 }, { samples: { h: 0 }, clock: () => 0 }).result).toMatchObject({ ok: true, data: { passed: true } });
  });
  it("restores the normal load limit when the owner returns: a request or release never grants on a stored away pass", () => {
    const h = harness({ loadMax: 4, loadMaxAway: 8, capacities: { heavy: 1, "local-model": 0 } });
    const away = () => ({ samples: { h: h.now }, clock: () => h.now });
    const sampleAway = () => h.send({ type: "gateSample", hostId: "h", memFreePct: 50, load1: 5, at: h.now }, away());
    heavy(h, "x"); h.open(); heavy(h, "y"); expect(held(h)).toEqual(["x"]);
    sampleAway(); h.now += 15_000; sampleAway(); // two away readings between the limits
    h.send({ type: "release", threadId: "x" }); // owner back: no away flag
    expect(held(h)).toEqual([]);
    h.send({ type: "tick" }); expect(held(h)).toEqual([]);
    h.send({ type: "tick" }, away()); expect(held(h)).toEqual(["y"]); // still away: the away limit applies
  });
  it("away samples between the two limits never count toward the normal gate streak", () => {
    const h = harness({ loadMax: 4, loadMaxAway: 8, gateSamples: 3, capacities: { heavy: 1, "local-model": 0 } });
    const away = () => ({ samples: { h: h.now }, clock: () => h.now });
    const sampleAway = () => { h.send({ type: "gateSample", hostId: "h", memFreePct: 50, load1: 5, at: h.now }, away()); h.now += 15_000; };
    for (let i = 0; i < 3; i++) sampleAway(); // between the limits, owner away, nothing queued
    expect(h.state.hosts.h.gate).toMatchObject({ streak: 0, awayStreak: 3 });
    heavy(h, "y"); // owner back: the stored away samples do not open the normal gate
    expect(held(h)).toEqual([]);
    h.sample(50, 1); expect(held(h)).toEqual([]);
    h.now += 15_000; h.sample(50, 1); expect(held(h)).toEqual([]);
    h.now += 15_000; h.sample(50, 1); expect(held(h)).toEqual(["y"]); // gateSamples normal-limit samples
  });
  it("the away gate opens after gateSamples away-limit samples", () => {
    const h = harness({ loadMax: 4, loadMaxAway: 8, gateSamples: 3, capacities: { heavy: 1, "local-model": 0 } });
    const away = () => ({ samples: { h: h.now }, clock: () => h.now });
    heavy(h, "y");
    for (let i = 0; i < 3; i++) { expect(held(h)).toEqual([]); h.send({ type: "gateSample", hostId: "h", memFreePct: 50, load1: 5, at: h.now }, away()); h.send({ type: "tick" }, away()); h.now += 15_000; }
    expect(held(h)).toEqual(["y"]);
  });
  it("restores another machine's normal load limit at once when it reads present or its probe fails", () => {
    const remote = { ...structuredClone(DEFAULT_SETTINGS), hosts: undefined, capacities: { heavy: 2, "local-model": 0 }, loadMax: 4, loadMaxAway: 8, gated: false, connected: true };
    const h = harness({ hosts: { r: remote } as unknown as Settings["hosts"] });
    const away = () => ({ samples: { r: h.now }, clock: () => h.now });
    h.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 5, at: h.now }, away());
    h.request("a", "normal", "heavy", "r"); expect(held(h)).toEqual([]); // reading is away, this transition has no flag
    h.send({ type: "tick" }); expect(held(h)).toEqual([]); // probe failed or present: no flag
    h.send({ type: "tick" }, away()); expect(held(h)).toEqual(["a"]);
    h.request("b", "normal", "heavy", "r"); h.send({ type: "release", threadId: "a" });
    expect(held(h)).toEqual([]); // 5 is above the normal limit 4
  });
  it("gates another machine on its fresh probe reading: memory, load, away load limit; without one it works as before", () => {
    const remote = { ...structuredClone(DEFAULT_SETTINGS), hosts: undefined, capacities: { heavy: 2, "local-model": 0 }, loadMax: 4, loadMaxAway: 8, gated: false, connected: true };
    const h = harness({ hosts: { r: remote } as unknown as Settings["hosts"] });
    const ask = (threadId: string) => h.request(threadId, "normal", "heavy", "r");
    h.sample(10, 1, "r"); ask("a"); expect(h.state.leases).toEqual([]); // memory below the minimum
    h.sample(50, 5, "r"); expect(h.state.leases).toEqual([]); // load at the limit
    h.send({ type: "gateSample", hostId: "r", memFreePct: 50, load1: 5, at: h.now }, { samples: { r: 0 }, clock: () => 0 });
    expect(held(h)).toEqual(["a"]); // away load limit
    h.sample(10, 1, "r"); ask("b"); expect(held(h)).toEqual(["a"]); // fresh reading, memory low
    h.now += 61_000; ask("c");
    expect(held(h)).toEqual(["a", "b"]); // the reading is over a minute old: no check, as before probing
    const fresh = harness({ hosts: { r: remote } as unknown as Settings["hosts"] });
    fresh.request("x", "normal", "heavy", "r"); expect(held(fresh)).toEqual(["x"]); // never probed: works as before
  });
});

describe("heavy run placement", () => {
  const remote = (over: Record<string, unknown> = {}) => ({ ...structuredClone(DEFAULT_SETTINGS), hosts: undefined, capacities: { heavy: 2, "local-model": 0 }, gated: false, connected: true, tools: [], ...over });
  const setup = (over: Partial<Settings> = {}, remoteOver: Record<string, unknown> = {}) => {
    const h = harness({ preferHost: "r", observerThreadId: "obs", observerEvents: [...DEFAULT_SETTINGS.observerEvents, "avoidable-local"], hosts: { r: remote(remoteOver) } as unknown as Settings["hosts"], ...over });
    h.sample(50, 1, "r"); h.open(); return h;
  };
  const acquire = (h: ReturnType<typeof harness>, threadId: string, extra: Record<string, unknown> = {}) =>
    h.send({ type: "acquire", threadId, hostId: "h", pool: "heavy", job: `${threadId} suite`, estMs: 10 * minute, ...extra } as Input);
  /** A local request waits for this Mac's check: two passing samples grant it; the effects of all three steps. */
  const queued = (h: ReturnType<typeof harness>, threadId: string, extra: Record<string, unknown> = {}, ask = () => acquire(h, threadId, { place: "local", ...extra })): Transition => {
    const steps = [ask(), h.sample(50, 1), (h.now += 15_000, h.sample(50, 1))];
    return { ...steps[0], effects: steps.flatMap(s => s.effects) };
  };
  const places = (t: Transition) => t.effects.flatMap(e => e.type === "audit" && e.event.type === "place" ? [e.event] : []);
  const alerts = (t: Transition) => t.effects.filter(e => e.type === "notify" && e.reason === "avoidable-local");

  it("records one place per run with its reason, and the observer hears each avoidable one", () => {
    const h = setup();
    const remoteRun = acquire(h, "a", { place: "auto" });
    expect(places(remoteRun)).toMatchObject([{ hostId: "r", placement: "remote", placeReason: "preferred", preferHost: "r", useId: expect.stringMatching(/^use-/) }]);
    expect(h.state.leases[0]).toMatchObject({ placement: "remote", placeReason: "preferred", preferHost: "r" });
    expect(remoteRun.effects.filter(e => e.type === "audit" && e.event.type === "grant")).toMatchObject([{ event: { placement: "remote" } }]);
    const flag = queued(h, "b", { why: "flag", localReason: "canvas-replay", commandName: "check" });
    expect(places(flag)).toMatchObject([{ localReason: "canvas-replay", commandName: "check", hostId: "h", placement: "local", placeReason: "flag" }]);
    for (const field of ["avoidable", "job", "preferFree"]) expect(places(flag)[0]).not.toHaveProperty(field);
    expect(alerts(flag)).toHaveLength(0);
    const plain = queued(h, "p", {}, () => h.send({ type: "request", threadId: "p", hostId: "h", pool: "heavy", job: "dev server", estMs: minute }));
    expect(places(plain)).toEqual([expect.objectContaining({ placeReason: "direct", leaseId: expect.any(String), avoidable: true })]);
    expect(places(plain)[0].useId).toBeUndefined();
    const held = acquire(h, "p", { place: "auto" });
    expect(places(held)).toMatchObject([{ placeReason: "held-lease", avoidable: true }]);
    const fallback = acquire(h, "p", { place: "local", why: "outside-path", localReason: "owner-preview", localReasonStatus: "accepted" });
    expect(places(fallback)).toMatchObject([{ placeReason: "outside-path", localReason: "owner-preview" }]);
    expect(places(fallback)[0]).not.toHaveProperty("avoidable");
    expect(alerts(fallback)).toHaveLength(0);
    // A second run of a wrapper lease joins it: held-lease, but its root cause was already reported.
    const joined = acquire(h, "b", { place: "auto", commandName: "second" });
    expect(places(joined)).toMatchObject([{ placeReason: "held-lease", commandName: "second", leaseId: places(flag)[0].leaseId }]);
    expect(places(joined)[0].useId).not.toBe(places(flag)[0].useId);
    expect(places(joined)[0].avoidable).toBeUndefined();
    expect(places(joined)[0]).not.toHaveProperty("localReason");
    expect(alerts(joined)).toHaveLength(0);
    // Every place counts once; grants are descriptive only.
    const summary = placementSummary(h.state.audit, 0, h.now + 1, voidedRuns(h.state.audit));
    expect(summary).toMatchObject({ total: 6, hosts: { r: 1, h: 5 }, avoidable: 2, avoidableByHost: { h: 2 }, localReasonByHost: { h: { "canvas-replay": 1, "owner-preview": 1 } }, byHost: { h: { flag: 1, direct: 1, "held-lease": 2, "outside-path": 1 } } });
  });

  it("keeps an allowed override reason when the preferred host cannot take the run", () => {
    const h = setup({}, { connected: false });
    const flag = queued(h, "b", { why: "flag", localReason: "same-machine-timing" });
    expect(places(flag)[0]).toMatchObject({ placeReason: "flag", localReason: "same-machine-timing" });
    expect(places(flag)[0]).not.toHaveProperty("avoidable");
  });

  it("counts avoidable runs by host using exactly the events included in the summary", () => {
    const event = (seq: number, hostId: string, extra: Partial<AuditEvent> = {}): AuditEvent =>
      ({ seq, at: seq, hostId, type: "place", placeReason: "direct", avoidable: true, ...extra });
    const events = [
      event(1, "h"), event(2, "h", { avoidable: undefined }), event(3, "r"),
      event(4, "excluded", { useId: "use-4" }), event(5, "h", { retryOf: "use-4" }),
      event(6, "grant", { type: "grant" }), event(7, "outside-window"),
    ];
    const summary = placementSummary(events, 1, 7, voidedRuns(events));
    expect(summary.hosts).toEqual({ h: 3, r: 1 });
    expect(summary.avoidableByHost).toEqual({ h: 2, r: 1 });
    expect(summary.avoidableByThread).toEqual([
      { hostId: "h", threadId: null, reason: "direct", runs: 2 },
      { hostId: "r", threadId: null, reason: "direct", runs: 1 },
    ]);
    expect(Object.values(summary.avoidableByHost).reduce((sum, count) => sum + count, 0)).toBe(summary.avoidable);
  });

  it("aggregates closed path categories, root lookup, flag status and completed outcomes", () => {
    const event = (seq: number, extra: Partial<AuditEvent>): AuditEvent =>
      ({ seq, at: seq, hostId: "h", type: "place", ...extra });
    const events = [
      event(1, { useId: "use-1", placeReason: "outside-path", trigger: "argument", pathClass: "thread-storage", placementShadow: "needs-input" }),
      event(2, { placeReason: "outside-path" }),
      event(3, { placeReason: "not-git", trigger: "cwd", pathClass: "temporary", gitRootLookup: "failed" }),
      event(4, { placeReason: "flag", localReasonStatus: "accepted" }),
      event(5, { type: "place-end", useId: "use-1", outcome: "exit:0" }),
    ];
    expect(placementSummary(events, 0, 5, new Set()).diagnostics).toEqual({
      outsidePath: [
        { trigger: "argument", pathClass: "thread-storage", runs: 1 },
        { trigger: "unknown", pathClass: "unknown", runs: 1 },
      ],
      notGit: [{ pathClass: "temporary", gitRootLookup: "failed", runs: 1 }],
      localReasonStatus: { accepted: 1 },
      shadow: { "needs-input": 1, unknown: 3 },
      outcomes: { "exit:0": 1, unknown: 3 },
    });
  });

  it("excludes accepted reasons from historical counts and minutes per use", () => {
    const run = (seq: number, extra: Partial<AuditEvent> = {}): AuditEvent => ({
      seq, at: 10, type: "place", leaseId: "lease-1", useId: `use-${seq}`, timed: true,
      hostId: "h", placement: "local", placeReason: "outside-path", avoidable: true, ...extra,
    });
    const recorded = [
      run(1, { localReason: "canvas-replay" }),
      run(2, { placeReason: "held-lease" }),
      run(3, { localReasonStatus: "rejected" }),
      run(4, { leaseId: "lease-2", placement: "remote", hostId: "r", localReason: "same-machine-timing", localReasonStatus: "accepted" }),
      run(5, { localReason: "owner-preview", localReasonStatus: "accepted", retryOf: "use-1" }),
    ];
    const ended = recorded.map(e => ({ ...e, type: "place-end" as const, seq: e.seq + 10, at: 70 }));
    const events = [...recorded, ...ended];
    const h = setup();
    h.state.audit = recorded;
    const visible = statusSnapshot(h.state, { now: h.now, settings: h.settings }).audit;
    expect(visible.find(e => e.useId === "use-1")).not.toHaveProperty("avoidable");
    expect(visible.find(e => e.useId === "use-2")).toMatchObject({ avoidable: true });
    expect(recorded[0]).toMatchObject({ avoidable: true });
    expect(placementSummary(events, 0, 100, new Set())).toMatchObject({
      total: 5, avoidable: 2, avoidableByHost: { h: 2 },
      localReasonByHost: { h: { "canvas-replay": 1, "owner-preview": 1 } },
      outsidePaths: [{ hostId: "h", runs: 3, avoidable: 1 }, { hostId: "r", runs: 1, avoidable: 0 }],
    });
    expect(placementSummary(events, 0, 100, voidedRuns(events)).localReasonByHost).toEqual({ h: { "owner-preview": 1 } });
    expect(placementTime(events, [], 0, 100, 100)).toMatchObject({
      slotMs: 120, slotMsByHost: { h: 60, r: 60 },
      avoidableSlotMs: 30, avoidableSlotMsByHost: { h: 30 },
      avoidableByPath: [{ hostId: "h", slotMs: 15 }],
    });
  });

  it("counts occupied slot time once and apportions overlapping uses across the selected window", () => {
    const place = (seq: number, at: number, useId: string, extra: Partial<AuditEvent> = {}): AuditEvent =>
      ({ seq, at, useId, type: "place", leaseId: "lease-1", hostId: "h", placeReason: "flag", timed: true, ...extra });
    const first = place(1, 0, "use-1", {
      threadId: "a", avoidable: true, placeReason: "outside-path", trigger: "argument", pathClass: "thread-storage",
    });
    const second = place(2, 20, "use-2", { threadId: "b" });
    const legacy = place(3, 25, "use-3", { timed: undefined });
    const events = [
      first, second, legacy, { ...first, seq: 4, at: 41, type: "place-end" as const },
      { ...second, seq: 5, at: 60, type: "place-end" as const },
    ];
    expect(placementTime(events, [], 10, 50, 60)).toEqual({
      slotMs: 40, avoidableSlotMs: 21, slotMsByHost: { h: 40 }, avoidableSlotMsByHost: { h: 21 },
      avoidableByThread: [{ hostId: "h", threadId: "a", reason: "outside-path", slotMs: 21 }],
      avoidableByPath: [{ hostId: "h", threadId: "a", trigger: "argument", pathClass: "thread-storage", slotMs: 21 }],
      measuredIntervals: 2, unmeasuredStarts: 1,
    });
  });

  it("measures active uses to the query boundary and closes only the finished use", () => {
    const h = setup();
    const first = acquire(h, "a", { place: "auto" });
    const firstId = places(first)[0].useId!;
    h.now += 20;
    const second = acquire(h, "a", { place: "auto" });
    const secondId = places(second)[0].useId!;
    h.now += 20;
    const done = h.send({ type: "done", threadId: "a", useId: firstId, outcome: "exit:0" });
    const ended = done.effects.flatMap(effect => effect.type === "audit" && effect.event.type === "place-end" ? [effect.event] : []);
    expect(ended).toMatchObject([{ useId: firstId, at: h.now, outcome: "exit:0" }]);
    expect(h.state.placeOutbox).toEqual(expect.arrayContaining(ended));
    expect(h.state.leases[0].uses).toMatchObject([{ id: secondId }]);
    h.now += 20;
    expect(placementTime([...places(first), ...places(second), ...ended], h.state.leases, 0, h.now + 1, h.now))
      .toMatchObject({ slotMsByHost: { r: 60 }, measuredIntervals: 2, unmeasuredStarts: 0 });
  });

  it("records the setup step only on the place-end of a setup-failed use", () => {
    const h = setup();
    const ends = (t: Transition) => t.effects.flatMap(effect => effect.type === "audit" && effect.event.type === "place-end" ? [effect.event] : []);
    const first = places(acquire(h, "a", { place: "auto" }))[0].useId!;
    const second = places(acquire(h, "a", { place: "auto" }))[0].useId!;
    const third = places(acquire(h, "a", { place: "auto" }))[0].useId!;
    expect(ends(h.send({ type: "done", threadId: "a", useId: first, outcome: "setup-failed", setupStep: "mirror-unpack" }))).toMatchObject([{ useId: first, outcome: "setup-failed", setupStep: "mirror-unpack" }]);
    // A step without the matching outcome never reaches the audit; an old done carries none.
    const other = ends(h.send({ type: "done", threadId: "a", useId: second, outcome: "exit:1", setupStep: "archive" }));
    expect(other).toMatchObject([{ useId: second, outcome: "exit:1" }]); expect(other[0]).not.toHaveProperty("setupStep");
    const old = ends(h.send({ type: "done", threadId: "a", useId: third, outcome: "setup-failed" }));
    expect(old).toMatchObject([{ useId: third, outcome: "setup-failed" }]); expect(old[0]).not.toHaveProperty("setupStep");
    expect(stateSchema.parse(JSON.parse(JSON.stringify(h.state))).placeOutbox?.find(event => event.type === "place-end" && event.useId === first)).toMatchObject({ setupStep: "mirror-unpack" });
  });

  it("sends no message per avoidable run unless the observer opts in to avoidable-local", () => {
    expect(DEFAULT_SETTINGS.observerEvents).not.toContain("avoidable-local");
    const h = setup({ observerEvents: DEFAULT_SETTINGS.observerEvents });
    const flag = queued(h, "b", { why: "flag" });
    expect(places(flag)).toMatchObject([{ avoidable: true }]);
    expect(alerts(flag)).toEqual([]);
  });

  it("sends one digest per 24 h with shares, avoidable reasons, top jobs, free slots and quiet clock results", () => {
    const h = setup();
    const digest = (events: AuditEvent[]) => h.send({ type: "digest", hostId: "h", events });
    const digests = (t: Transition) => t.effects.filter(e => e.type === "notify" && e.reason === "placement-digest");
    expect(digests(digest([]))).toEqual([]); // starts the count
    expect(h.state.lastDigestAt).toBe(h.now);
    h.now += 3_600_000;
    const at = (n: number, over: Record<string, unknown>) => ({ seq: n, at: h.now - 10 + n, type: "place" as const, threadId: "t", placement: "local" as const, ...over }) as AuditEvent;
    expect(digests(digest([at(1, { hostId: "h", placeReason: "flag", avoidable: true, job: "shard", preferFree: 2 })]))).toEqual([]); // not due yet
    h.now += 86_400_000;
    const events = [
      at(1, { hostId: "h", placeReason: "flag", avoidable: true, job: "persistence shard", preferFree: 2, useId: "use-1" }),
      at(2, { hostId: "h", placeReason: "flag", avoidable: true, job: "owner preview", preferFree: 4, useId: "use-2", localReason: "owner-preview" }),
      at(3, { hostId: "h", placeReason: "direct", avoidable: true, job: "design review", preferFree: 1 }),
      at(4, { hostId: "r", placement: "remote", placeReason: "preferred", useId: "use-3" }),
      at(5, { hostId: "r", placement: "remote", placeReason: "preferred", useId: "use-4" }),
      at(6, { hostId: "h", placeReason: "docker-clock", avoidable: true, job: "retried", preferFree: 3, useId: "use-5", retryOf: "use-4" }),
      { seq: 7, at: h.now, type: "clock-resync", hostId: "r", clock: { result: "synced" } } as AuditEvent,
      { seq: 8, at: h.now, type: "clock-resync", hostId: "r", clock: { result: "failed" } } as AuditEvent,
    ];
    const sent = digest(events);
    const text = rendered(digests(sent)[0]);
    expect(digests(sent)).toHaveLength(1);
    expect(text).toContain("`h` 4 (80%) · `r` 1 (20%)");
    expect(text).toContain("3 of 5: flag 1, direct 1, docker-clock 1");
    expect(text).toContain("persistence shard ×1; design review ×1; retried ×1");
    expect(text).toContain("1–3 free heavy slots at those runs");
    expect(text).not.toContain("owner preview");
    expect(text).toContain("`r` synced 1");
    expect(text).not.toContain("failed");
    expect(h.state.audit.at(-1)).toMatchObject({ type: "placement-digest", hostId: "h" });
    expect(digests(digest(events))).toEqual([]); // the next one is 24 h away
    h.now += 86_400_000;
    expect(digests(digest([]))).toEqual([]); // an empty day sends nothing
    expect(stateSchema.parse(JSON.parse(JSON.stringify(h.state))).lastDigestAt).toBe(h.now);
    // After three days without a digest (server off), one digest covers all of them.
    const offline = h.now;
    h.now += 3 * 86_400_000;
    const late = digest([{ ...events[0], at: offline + 3_600_000 }, { ...events[3], at: h.now - 3_600_000 }]);
    expect(rendered(digests(late)[0])).toContain("Heavy work, last 72 h");
    expect(rendered(digests(late)[0])).toContain("`h` 1 (50%) · `r` 1 (50%)");
  });

  it("names why the preferred host was not taken, and nothing is avoidable without room there", () => {
    const reason = (over: Partial<Settings>, remoteOver: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const h = setup(over, remoteOver);
      if (remoteOver.memFree) h.sample(5, 1, "r");
      const t = acquire(h, "a", { place: "auto", ...extra });
      return places(t)[0];
    };
    expect(reason({ preferHost: undefined }, {})).toMatchObject({ placeReason: "no-prefer", placement: "local" });
    expect(reason({ preferHost: "typo" }, {})).toMatchObject({ placeReason: "no-prefer" });
    expect(reason({}, { connected: false })).toMatchObject({ placeReason: "prefer-offline" });
    expect(reason({ machineTools: { h: ["go"] } }, {}, { needs: ["go"] })).toMatchObject({ placeReason: "needs" });
    expect(reason({}, { capacities: { heavy: 0, "local-model": 0 } })).toMatchObject({ placeReason: "prefer-busy" });
    expect(reason({}, { memFree: 5 })).toMatchObject({ placeReason: "prefer-busy" });
    const full = setup({}, { capacities: { heavy: 0, "local-model": 0 } });
    const t = queued(full, "a", { why: "flag" });
    expect(places(t)[0]).toMatchObject({ placeReason: "flag" });
    expect(places(t)[0].avoidable).toBeUndefined();
    expect(alerts(t)).toHaveLength(0);
    expect(places(queued(setup(), "a", { why: "project" }))[0]).toMatchObject({ placeReason: "project" });
    expect(places(queued(setup(), "a"))[0]).toMatchObject({ placeReason: "direct", avoidable: true });
    // A thread on the preferred host itself runs there by preference.
    const own = setup();
    expect(places(own.send({ type: "request", threadId: "child", hostId: "r", pool: "heavy", job: "suite", estMs: minute }))[0]).toMatchObject({ hostId: "r", placement: "local", placeReason: "preferred" });
  });

  it("keeps each queued use's own reason and retry link until the grant, through a restart", () => {
    const h = setup();
    h.sample(5, 30); // this Mac's check closes, so local requests queue
    const first = acquire(h, "q", { place: "local", why: "flag" });
    const second = acquire(h, "q", { place: "local", why: "docker-clock", retryOf: "use-old" });
    const auto = acquire(h, "q", { place: "auto" }); // made local by the other runs of this request
    const gone = acquire(h, "q", { place: "local", why: "not-git" });
    expect([first, second, auto, gone].flatMap(places)).toEqual([]);
    h.send({ type: "done", threadId: "q", useId: (gone.result as { data: { useId: string } }).data.useId });
    h.send({ type: "restored" });
    const granted = queued(h, "q", {}, () => h.send({ type: "tick" }));
    const ids = [first, second, auto].map(t => (t.result as { data: { useId: string } }).data.useId);
    expect(places(granted)).toMatchObject([
      { useId: ids[0], placeReason: "flag" }, { useId: ids[1], placeReason: "docker-clock", retryOf: "use-old" }, { useId: ids[2], placeReason: "held-lease" },
    ]);
    expect(h.state.leases.find(l => l.ownerThreadId === "q")?.uses?.map(u => u.placeReason)).toEqual(["flag", "docker-clock", "held-lease"]);
    expect(places(h.send({ type: "tick" }))).toEqual([]);
  });

  it("records a queued plain request and each use that joined it before the grant, and keeps them in the outbox", () => {
    const h = setup();
    h.sample(5, 30);
    h.send({ type: "request", threadId: "p", hostId: "h", pool: "heavy", job: "dev server", estMs: minute });
    const joined = acquire(h, "p", { place: "auto" });
    const granted = queued(h, "p", {}, () => h.send({ type: "tick" }));
    const useId = (joined.result as { data: { useId: string } }).data.useId;
    expect(places(granted)).toMatchObject([{ placeReason: "direct", leaseId: expect.any(String) }, { placeReason: "held-lease", useId }]);
    expect(places(granted)[0].useId).toBeUndefined();
    expect(h.state.leases[0].placeReason).toBe("direct");
    expect(h.state.placeOutbox?.map(e => e.placeReason)).toEqual(["direct", "held-lease"]);
  });

  it("stores the preferred host in force at each decision", () => {
    const h = setup({}, { capacities: { heavy: 0, "local-model": 0 } });
    acquire(h, "a", { place: "auto" });
    h.settings.preferHost = undefined;
    const later = queued(h, "b", { place: "auto" });
    expect(h.state.leases.map(l => [l.ownerThreadId, l.preferHost, l.placeReason])).toEqual([["a", "r", "prefer-busy"], ["b", undefined, "no-prefer"]]);
    expect(places(later)[0].preferHost).toBeUndefined();
  });

  it("counts runs in a window and leaves out runs a retry replaced, across window bounds", () => {
    const at = (n: number, over: Record<string, unknown>) => ({ seq: n, at: n, type: "place" as const, threadId: "t", placement: "local" as const, ...over });
    const events = [
      at(10, { hostId: "r", placement: "remote", placeReason: "preferred", useId: "use-1" }),
      at(20, { hostId: "h", placeReason: "docker-clock", useId: "use-2", retryOf: "use-1" }),
      at(30, { hostId: "r", placement: "remote", placeReason: "preferred", useId: "use-3" }),
      at(40, { hostId: "h", placeReason: "direct", leaseId: "lease-9", avoidable: true }),
      { seq: 41, at: 41, type: "grant" as const, hostId: "h", placeReason: "direct" as const },
    ];
    const voided = voidedRuns(events);
    // Attempt before `until`, retry after it: the attempt is still left out.
    expect(placementSummary(events, 0, 15, voided)).toMatchObject({ total: 0, hosts: {} });
    // Attempt before `since`, retry inside: only the retry counts.
    expect(placementSummary(events, 15, 50, voided)).toMatchObject({ total: 3, hosts: { h: 2, r: 1 }, reasons: { "docker-clock": 1, preferred: 1, direct: 1 }, avoidable: 1 });
    // A pending retry: the attempt counts as remote until the retry is recorded.
    expect(placementSummary(events.slice(0, 1), 0, 50, voidedRuns(events.slice(0, 1)))).toMatchObject({ total: 1, hosts: { r: 1 } });
  });

  it("names the preferred host of a window only when every counted run had the same one", () => {
    const run = (n: number, preferHost?: string) => ({ seq: n, at: n, type: "place" as const, hostId: "h", threadId: "t", placement: "local" as const, placeReason: "direct" as const, ...(preferHost ? { preferHost } : {}) });
    const none = new Set<string>();
    expect(placementSummary([run(1, "r"), run(2, "r")], 0, 10, none).preferHost).toBe("r");
    // Changed within the window, or unset for some runs: no single name is true for all of them.
    expect(placementSummary([run(1, "r"), run(2, "s")], 0, 10, none).preferHost).toBeUndefined();
    expect(placementSummary([run(1, "r"), run(2)], 0, 10, none).preferHost).toBeUndefined();
    expect(placementSummary([run(1)], 0, 10, none).preferHost).toBeUndefined();
    // Only counted runs decide: one outside the window does not.
    expect(placementSummary([run(1, "s"), run(5, "r")], 3, 10, none).preferHost).toBe("r");
  });

  describe("project filter", () => {
    const place = (seq: number, at: number, useId: string, extra: Partial<AuditEvent> = {}): AuditEvent =>
      ({ seq, at, useId, type: "place", leaseId: "lease-1", hostId: "h", placement: "local", placeReason: "flag", timed: true, threadId: "t", ...extra });
    const end = (seq: number, at: number, useId: string, leaseId = "lease-1"): AuditEvent => ({ seq, at, type: "place-end", leaseId, useId });
    const slotMs = (time: ReturnType<typeof placementTime>) => time.slotMs;

    it("fixes the project of each run when it is accepted and keeps it through a queue, a shared lease and a transfer", () => {
      const h = setup();
      // A queued local run is granted later, with the binding it was accepted with.
      const queuedRun = queued(h, "b", { why: "flag", projectId: "proj_a" });
      expect(places(queuedRun)).toMatchObject([{ projectId: "proj_a" }]);
      expect(h.state.audit.filter(e => e.type === "place").map(e => e.projectId)).toEqual(["proj_a"]);
      // Each use of one lease has its own project, a local retry included.
      const second = acquire(h, "b", { place: "auto", projectId: "proj_b" });
      const unbound = acquire(h, "b", { place: "auto" });
      const retry = acquire(h, "b", { place: "local", why: "docker-clock", retryOf: "use-gone", projectId: "proj_a" });
      expect(places(second)).toMatchObject([{ projectId: "proj_b" }]);
      expect(places(unbound)[0]).not.toHaveProperty("projectId");
      expect(places(retry)).toMatchObject([{ projectId: "proj_a", retryOf: "use-gone" }]);
      expect(h.state.leases[0].uses?.map(u => u.projectId)).toEqual(["proj_a", "proj_b", undefined, "proj_a"]);
      // A plain lease keeps the project of its request; a child that takes it over starts runs under its own.
      const plain = queued(h, "p", {}, () => h.send({ type: "request", threadId: "p", hostId: "h", pool: "heavy", job: "dev server", estMs: minute, projectId: "proj_a" }));
      expect(places(plain)).toMatchObject([{ projectId: "proj_a", leaseId: expect.any(String) }]);
      expect(h.state.requests).toEqual([]);
      const given = h.send({ type: "transfer", threadId: "p", toThreadId: "child", isChild: true });
      expect(places(given)).toEqual([]);
      expect(places(acquire(h, "child", { place: "auto", projectId: "proj_b" }))).toMatchObject([{ placeReason: "held-lease", projectId: "proj_b", threadId: "child" }]);
    });

    it("keeps the project of a request that waits in the queue", () => {
      const h = setup();
      h.send({ type: "request", threadId: "p", hostId: "h", pool: "heavy", job: "dev server", estMs: 10 * minute, projectId: "proj_a" });
      expect(h.state.requests).toMatchObject([{ projectId: "proj_a" }]);
      const waiting = acquire(h, "b", { place: "local", why: "flag", projectId: "proj_b" });
      expect(h.state.requests).toMatchObject([{ projectId: "proj_a" }, { projectId: "proj_b", uses: [{ projectId: "proj_b" }] }]);
      expect(places(waiting)).toEqual([]);
    });

    it("counts one project's runs, finds replaced attempts across the whole log, and reports unknown runs apart", () => {
      const events = [
        place(1, 10, "use-1", { projectId: "proj_a", hostId: "r", placement: "remote", placeReason: "preferred" }),
        place(2, 20, "use-2", { projectId: "proj_a", placeReason: "docker-clock", retryOf: "use-1" }),
        place(3, 30, "use-3", { projectId: "proj_b", hostId: "r", placement: "remote", placeReason: "preferred" }),
        place(4, 40, "use-4", { placeReason: "direct", avoidable: true }),
        place(5, 50, "use-5", { projectId: "proj_a", placeReason: "direct", avoidable: true }),
        place(6, 60, "use-6", { projectId: "proj_b", placeReason: "docker-clock", retryOf: "use-3" }),
        { seq: 7, at: 61, type: "grant" as const, hostId: "h", placeReason: "direct" as const, projectId: "proj_a" },
      ];
      const voided = voidedRuns(events);
      const all = placementSummary(events, 0, 100, voided);
      const a = placementSummary(events, 0, 100, voided, "proj_a"), b = placementSummary(events, 0, 100, voided, "proj_b");
      expect(all).toMatchObject({ total: 4 });
      expect(all).not.toHaveProperty("project");
      expect(a).toMatchObject({ total: 2, hosts: { h: 2 }, avoidable: 1, avoidableByHost: { h: 1 }, reasons: { "docker-clock": 1, direct: 1 }, project: { id: "proj_a", unknown: { runs: 1 } } });
      expect(b).toMatchObject({ total: 1, hosts: { h: 1 }, avoidable: 0, project: { id: "proj_b", unknown: { runs: 1 } } });
      expect(a.total + b.total + a.project!.unknown.runs).toBe(all.total);
      // A known project with no runs is all zeros; the window still applies to the unknown ones.
      expect(placementSummary(events, 0, 100, voided, "proj_none")).toMatchObject({ total: 0, hosts: {}, project: { unknown: { runs: 1 } } });
      expect(placementSummary(events, 45, 100, voided, "proj_a")).toMatchObject({ total: 1, project: { unknown: { runs: 0 } } });
    });

    it("apportions a shared lease first and attributes only the selected shares, so projects and unknown add up to the total", () => {
      const events = [
        place(1, 0, "use-1", { projectId: "proj_a", avoidable: true, placeReason: "direct" }),
        place(2, 10, "use-2", { projectId: "proj_b" }),
        place(3, 20, "use-3"),
        place(4, 5, "use-4", { leaseId: "lease-2", projectId: "proj_a", timed: undefined }),
        place(5, 6, "use-5", { leaseId: "lease-3", timed: undefined }),
        place(6, 7, "use-6", { leaseId: "lease-4", projectId: "proj_b", timed: undefined }),
        end(7, 40, "use-1"), end(8, 30, "use-2"), end(9, 60, "use-3"),
      ];
      const whole = placementTime(events, [], 0, 70, 70);
      expect(whole).toMatchObject({ slotMs: 60, measuredIntervals: 3, unmeasuredStarts: 3 });
      expect(whole).not.toHaveProperty("unknownProject");
      const a = placementTime(events, [], 0, 70, 70, "proj_a"), b = placementTime(events, [], 0, 70, 70, "proj_b");
      expect(a).toMatchObject({ slotMs: 24, avoidableSlotMs: 24, slotMsByHost: { h: 24 }, measuredIntervals: 1, unmeasuredStarts: 1, unknownProject: { slotMs: 28, unmeasuredStarts: 1 } });
      expect(b).toMatchObject({ slotMs: 8, avoidableSlotMs: 0, measuredIntervals: 1, unmeasuredStarts: 1, unknownProject: { slotMs: 28, unmeasuredStarts: 1 } });
      expect(slotMs(a) + slotMs(b) + a.unknownProject!.slotMs).toBe(whole.slotMs);
      expect(a.unmeasuredStarts + b.unmeasuredStarts + a.unknownProject!.unmeasuredStarts).toBe(whole.unmeasuredStarts);
      expect(a.avoidableByThread).toEqual([{ hostId: "h", threadId: "t", reason: "direct", slotMs: 24 }]);
      // Clipped to a window, the shares still partition the clipped total.
      const clipped = [20, 50] as const;
      const [wa, wb] = (["proj_a", "proj_b"] as const).map(id => placementTime(events, [], clipped[0], clipped[1], 70, id));
      const total = placementTime(events, [], clipped[0], clipped[1], 70);
      expect(total.slotMs).toBe(30);
      expect([wa.slotMs, wb.slotMs, wa.unknownProject!.slotMs]).toEqual([9, 3, 18]);
      // A project with no runs gets zeros, never another project's time.
      expect(placementTime(events, [], 0, 70, 70, "proj_none")).toMatchObject({ slotMs: 0, measuredIntervals: 0, unmeasuredStarts: 0, unknownProject: { slotMs: 28, unmeasuredStarts: 1 } });
    });
  });
});

describe("explicit host acquires", () => {
  const setup = () => harness({
    primaryHostId: "h",
    hosts: { r: { ...structuredClone(DEFAULT_SETTINGS), capacities: { heavy: 1, "local-model": 0 }, gated: false, connected: true, tools: ["node"] } },
  });
  const acquire = (h: ReturnType<typeof setup>, threadId: string, targetHostId?: string) =>
    h.send({ type: "acquire", threadId, hostId: "h", pool: "heavy", job: "suite", estMs: minute, ...(targetHostId ? { targetHostId } : {}) });

  it("keeps a remote request in its target queue through missing readings, capacity pressure and reload", () => {
    const h = setup();
    h.open();
    const waiting = acquire(h, "first", "r");
    expect(waiting.result).toMatchObject({ ok: true, data: { kind: "queued", request: { hostId: "r", targetOriginHostId: "h" } } });
    h.sample(10, 99, "r");
    expect(h.state.leases).toHaveLength(0);
    h.sample(50, 1, "r");
    expect(h.state.leases).toHaveLength(1);
    expect(acquire(h, "second", "r").result).toMatchObject({ ok: true, data: { kind: "queued", request: { hostId: "r" } } });
    const parsed = stateSchema.parse(h.state);
    const lease = parsed.leases[0];
    const request = parsed.requests[0];
    expect(lease).toMatchObject({ explicitHost: true, homeHostId: "h", hostId: "r" });
    const freed = apply(parsed, { type: "done", threadId: "first", useId: lease.uses![0].id }, { now: h.now, settings: h.settings });
    expect(freed.state.leases).toMatchObject([{ hostId: "r", requestId: request.id, ownerThreadId: "second" }]);
  });

  it("joins an existing plain or legacy slot on the target without taking another", () => {
    const h = setup();
    h.sample(50, 1, "r");
    h.request("same", "normal", "heavy", "r");
    const id = h.state.leases[0].id;
    expect(acquire(h, "same", "r").result).toMatchObject({ ok: true, data: { lease: { id } } });
    expect(acquire(h, "same").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.open();
    expect(h.state.leases[1]).toMatchObject({ hostId: "h" });
    expect(acquire(h, "same", "h").result).toMatchObject({ ok: true, data: { lease: { id: h.state.leases[1].id } } });
    expect(h.state.leases).toHaveLength(2);
  });

  it("keeps new targeted work behind both Docker holds", () => {
    const h = setup();
    h.sample(50, 1, "r");
    const sample = { files: { used: 80, limit: 100 }, containers: [] };
    const first = evaluateDocker(undefined, "hold", sample, 70, 60, new Set(), 0, true);
    const health = evaluateDocker(first, "hold", sample, 70, 60, new Set(), 0, true);
    h.send({ type: "dockerHealth", hostId: "r", health });
    expect(acquire(h, "first", "r").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    const clockHold = { useId: "use-99", leaseId: "lease-99", threadId: "clock", token: "a".repeat(24), state: "unconfirmed" as const, since: h.now };
    const state = structuredClone(h.state);
    state.hosts.r.clockHold = clockHold;
    const changed = apply(state, { type: "dockerHealth", hostId: "r" }, { now: h.now, settings: h.settings });
    expect(changed.state.leases).toHaveLength(0);
    expect(changed.state.requests).toHaveLength(1);
  });

  it("does not bypass an unconfirmed clock hold when targeting the caller's own host", () => {
    const h = setup();
    h.open();
    const state = structuredClone(h.state);
    state.hosts.h.clockHold = { useId: "use-99", leaseId: "lease-99", threadId: "clock",
      token: "a".repeat(24), state: "unconfirmed", since: h.now };
    const ctx = { now: h.now, settings: h.settings };
    const waiting = apply(state, {
      type: "acquire", threadId: "scheduler", hostId: "h", targetHostId: "h", pool: "heavy",
      job: "local", estMs: minute, clockCheck: true,
    }, ctx);
    expect(waiting.result).toMatchObject({ ok: true, data: { kind: "queued" } });
    const tick = apply(waiting.state, { type: "tick" }, ctx);
    expect(tick.state.leases).toEqual([]);
  });

  it("rejects a transfer that would give the child another heavy lease on the physical host", () => {
    const h = setup();
    h.settings.hosts.r.capacities.heavy = 2;
    h.sample(50, 1, "r");
    h.request("parent", "normal", "heavy", "r");
    acquire(h, "child", "r");
    expect(h.send({ type: "transfer", threadId: "parent", toThreadId: "child", isChild: true }).result)
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(h.state.leases.map(l => l.holderThreadId)).toEqual(["parent", "child"]);
  });
});

describe("Docker clock hold", () => {
  const remote = { ...structuredClone(DEFAULT_SETTINGS), hosts: undefined, capacities: { heavy: 3, "local-model": 0 }, gated: false, connected: true, tools: [], observerThreadId: "obs" };
  // Another machine copies the observer settings (as the server builds them).
  const setup = (over: Partial<Settings> = {}) => { const h = harness({ preferHost: "r", observerThreadId: "obs", hosts: { r: { ...structuredClone(remote), ...(over.observerEvents ? { observerEvents: over.observerEvents } : {}) } } as unknown as Settings["hosts"], ...over }); h.sample(50, 1, "r"); h.open(); return h; };
  const token = (c: string) => c.repeat(24);
  const MID = "0123456789abcdef0123456789abcdef";
  const acquire = (h: ReturnType<typeof harness>, threadId: string, extra: Record<string, unknown> = {}) =>
    h.send({ type: "acquire", threadId, hostId: "h", pool: "heavy", job: `${threadId} db suite`, estMs: minute, place: "auto", clockCheck: true, ...extra } as Input);
  const useOf = (t: Transition) => (t.result as { data: { useId: string } }).data.useId;
  const data = (t: Transition) => (t.result as { ok: true; data: unknown }).data;
  const begin = (h: ReturnType<typeof harness>, threadId: string, useId: string, c = "a") => h.send({ type: "clockBegin", threadId, useId, token: token(c) });
  const step = (h: ReturnType<typeof harness>, threadId: string, useId: string) => h.send({ type: "clockStep", threadId, useId, profile: "default", machineId: MID });
  const end = (h: ReturnType<typeof harness>, threadId: string, useId: string, result: string, stepState: string) =>
    h.send({ type: "clockEnd", threadId, useId, result, stepState, beforeUs: [62000, 64000], ...(result === "synced" ? { afterUs: [-1000, 1000], offsetUs: 63000 } : {}) } as Input);
  const records = (h: ReturnType<typeof harness>) => h.state.audit.filter(e => e.type === "clock-resync").map(e => e.clock!.result);

  it("holds a machine for one clock check, keeps new work and joins off it, and steps only while nothing else can run", () => {
    const h = setup();
    const a = acquire(h, "a"), b = acquire(h, "b");
    const ua = useOf(a), ub = useOf(b);
    expect(h.state.leases.map(l => l.hostId)).toEqual(["r", "r"]);
    expect(data(begin(h, "a", ua))).toEqual({ kind: "held", token: token("a"), canStep: false }); // b's run may already be running
    expect(data(step(h, "a", ua))).toMatchObject({ kind: "refused" });
    expect(data(begin(h, "b", ub, "b"))).toEqual({ kind: "wait" }); // b now waits for its own check
    expect(data(step(h, "a", ua))).toEqual({ kind: "stepping" });
    expect(h.state.hosts.r.clockHold).toMatchObject({ state: "stepping", profile: "default", machineId: MID });
    expect(acquire(h, "c").result).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "h", placeReason: "prefer-busy" } } });
    expect(data(acquire(h, "a"))).toEqual({ kind: "busy" });
    const synced = end(h, "a", ua, "synced", "finished");
    expect(h.state.hosts.r.clockHold).toBeUndefined();
    expect(synced.effects.filter(e => e.type === "notify" && e.reason === "clock-resync")).toEqual([]); // synced goes into the daily digest
    expect(h.state.audit.at(-1)?.clock).toMatchObject({ result: "synced", beforeUs: [62000, 64000], afterUs: [-1000, 1000] });
    expect(h.state.leases.find(l => l.ownerThreadId === "a")?.uses?.[0].clock).toBe("done");
    expect(data(begin(h, "b", ub, "b"))).toEqual({ kind: "held", token: token("b"), canStep: false }); // a's command now runs
    expect(data(step(h, "b", ub))).toMatchObject({ kind: "refused", reason: "another run on this machine may be running" });
    const quiet = end(h, "b", ub, "in-range", "none");
    // An in-range check is audited with its measured range and the run's use, without a message.
    expect(quiet.effects.filter(e => e.type === "audit").map(e => e.type === "audit" && e.event)).toMatchObject([{ type: "clock-resync", useId: ub, clock: { result: "in-range", stepState: "none", beforeUs: [62000, 64000] } }]);
    expect(quiet.effects.filter(e => e.type === "notify")).toEqual([]);
    expect(records(h)).toEqual(["synced", "in-range"]);
  });

  it("refuses a second clock check for a run that already passed, so it keeps blocking other steps", () => {
    const h = setup();
    const ua = useOf(acquire(h, "a")), ub = useOf(acquire(h, "b"));
    begin(h, "a", ua);
    begin(h, "b", ub, "b"); // waits, pending
    end(h, "a", ua, "in-range", "none"); // a's command now runs
    expect(data(begin(h, "b", ub, "b"))).toMatchObject({ kind: "held", canStep: false });
    expect(begin(h, "a", ua, "c").result).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(h.state.leases.find(l => l.ownerThreadId === "a")?.uses?.[0].clock).toBe("done");
    expect(data(step(h, "b", ub))).toMatchObject({ kind: "refused" });
  });

  it("counts a plain lease and a same-lease run that skipped the check against a step", () => {
    const h = setup();
    const a = acquire(h, "a"), joined = acquire(h, "a", { clockCheck: false });
    expect(data(begin(h, "a", useOf(a)))).toMatchObject({ canStep: false });
    h.send({ type: "clockBegin", threadId: "a", useId: useOf(joined), token: token("z") });
    expect(data(step(h, "a", useOf(a)))).toEqual({ kind: "stepping" }); // both runs of the lease wait for their checks
    const plain = setup();
    plain.send({ type: "request", threadId: "child", hostId: "r", pool: "heavy", job: "server on r", estMs: minute });
    const u = useOf(acquire(plain, "a"));
    expect(data(begin(plain, "a", u))).toMatchObject({ canStep: false });
  });

  it("leaves a machine unconfirmed after an unknown step until a clock-check run closes the token, through a restart", () => {
    const h = setup();
    const ua = useOf(acquire(h, "a"));
    begin(h, "a", ua); step(h, "a", ua);
    const lost = end(h, "a", ua, "failed", "unknown");
    expect(lost.effects.filter(e => e.type === "notify" && e.reason === "clock-resync")).toHaveLength(2); // failed and unconfirmed
    expect(rendered(lost.effects.find(e => e.type === "notify" && e.reason === "clock-resync"))).toContain("+62.0..+64.0 ms");
    expect(h.state.hosts.r.clockHold).toMatchObject({ state: "unconfirmed", token: token("a") });
    expect(records(h)).toEqual(["failed", "unconfirmed"]);
    expect(rendered(lost.effects.filter(e => e.type === "notify" && e.reason === "clock-resync").at(-1))).toContain("bb slots clock release --host r");
    h.send({ type: "done", threadId: "a", useId: ua });
    expect(h.state.hosts.r.clockHold?.state).toBe("unconfirmed");
    h.send({ type: "restored" });
    expect(stateSchema.parse(JSON.parse(JSON.stringify(h.state))).hosts.r.clockHold).toMatchObject({ state: "unconfirmed", profile: "default", machineId: MID });
    h.open();
    expect(acquire(h, "c", { clockCheck: false }).result).toMatchObject({ ok: true, data: { lease: { hostId: "h" } } });
    const ud = useOf(acquire(h, "d"));
    expect(h.state.leases.find(l => l.ownerThreadId === "d")?.hostId).toBe("r");
    expect(data(begin(h, "d", ud, "d"))).toEqual({ kind: "confirm", token: token("a"), profile: "default", machineId: MID });
    expect(h.send({ type: "clockConfirm", threadId: "d", useId: ud, token: token("x") }).result.ok).toBe(false);
    expect(h.send({ type: "clockConfirm", threadId: "d", useId: ud, token: token("a") }).effects.filter(e => e.type === "notify")).toEqual([]); // confirmed: digest only
    expect(h.state.hosts.r.clockHold).toBeUndefined();
    expect(records(h).at(-1)).toBe("confirmed");
    expect(data(begin(h, "d", ud, "d"))).toMatchObject({ kind: "held", token: token("d") });
  });

  it("frees the machine when the run ends before its step, and keeps it unconfirmed when the run ends during the step", () => {
    const h = setup();
    const ua = useOf(acquire(h, "a"));
    begin(h, "a", ua);
    h.send({ type: "done", threadId: "a", useId: ua });
    expect(h.state.hosts.r.clockHold).toBeUndefined();
    const ub = useOf(acquire(h, "b"));
    begin(h, "b", ub); step(h, "b", ub);
    h.send({ type: "revoke", leaseId: h.state.leases.find(l => l.ownerThreadId === "b")!.id, reason: "manager" });
    expect(h.state.hosts.r.clockHold?.state).toBe("unconfirmed");
    expect(h.state.audit.at(-1)?.clock).toMatchObject({ result: "unconfirmed", detail: "the run ended during the clock step" });
    const release = h.send({ type: "clockRelease", hostId: "r", reason: "VM checked by hand" });
    expect(release.result.ok).toBe(true);
    expect(release.effects.filter(e => e.type === "notify" && e.reason === "clock-resync")).toHaveLength(1);
    expect(h.state.hosts.r.clockHold).toBeUndefined();
    expect(h.state.audit.at(-1)?.clock).toMatchObject({ result: "released", detail: "VM checked by hand" });
  });

  it("refuses foreign and out-of-order clock reports, and audits without a message when the observer skips the event", () => {
    const h = setup({ observerEvents: ["warn"] });
    const ua = useOf(acquire(h, "a"));
    expect(begin(h, "b", ua).result).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(end(h, "a", ua, "in-range", "none").result.ok).toBe(false); // nothing held yet
    begin(h, "a", ua);
    expect(end(h, "a", ua, "failed", "finished").result.ok).toBe(false); // no clockStep yet
    const skipped = end(h, "a", ua, "skipped", "none");
    expect(skipped.result.ok).toBe(true);
    expect(skipped.effects.filter(e => e.type === "notify")).toEqual([]);
    expect(records(h)).toEqual(["skipped"]);
    expect(h.send({ type: "clockRelease", hostId: "r", reason: "x" }).result).toMatchObject({ ok: false, error: { code: "not-found" } });
  });
});

describe("service pool", () => {
  const caps = (heavy: number, service: number) => ({ capacities: { heavy, "local-model": 1, service } });
  it("grants at once without the machine check or a heavy slot, and leaves the heavy streak alone", () => {
    const h = harness(caps(1, 8));
    h.request("busy"); h.open();
    h.sample(5, 30); // gate failing
    expect(h.request("srv", "normal", "service").result).toMatchObject({ ok: true, data: { kind: "leased", lease: { pool: "service", holderThreadId: "srv" } } });
    const pools = statusSnapshot(h.state, { now: h.now, settings: h.settings }, "h").pools;
    expect(pools.find(p => p.pool === "heavy")).toMatchObject({ capacity: 1, leases: [{ holderThreadId: "busy" }] });
    expect(pools.find(p => p.pool === "service")).toMatchObject({ capacity: 8, leases: [{ holderThreadId: "srv" }] });
    h.send({ type: "release", threadId: "busy" }); h.request("next");
    h.sample(50, 1); expect(h.state.hosts.h.gate.streak).toBe(1);
    h.request("srv2", "normal", "service");
    expect(h.state.hosts.h.gate.streak).toBe(1);
    h.now += 15_000; h.sample(50, 1);
    expect(h.state.leases.find(l => l.holderThreadId === "next")?.pool).toBe("heavy");
    expect(h.state.audit.some(e => e.type === "place" && e.pool === "service")).toBe(false);
    expect(rendered(h.request("srv3", "normal", "service").effects.find(e => e.type === "notify"))).toContain("bb slots port");
  });

  it("queues a full pool by priority and grants the next on release", () => {
    const h = harness(caps(4, 1));
    h.request("a", "normal", "service"); h.request("b", "normal", "service"); h.request("c", "high", "service");
    expect(h.state.requests.map(r => r.threadId)).toEqual(["b", "c"]);
    h.send({ type: "release", threadId: "a" });
    expect(h.state.leases.map(l => l.holderThreadId)).toEqual(["c"]);
  });

  it("off at capacity 0: refuses new requests without an event, drops the queue on restore, keeps held leases (auto and manual grants)", () => {
    for (const grantMode of ["auto", "manual"] as const) {
      const h = harness({ ...caps(4, 1), grantMode });
      h.request("a", "normal", "service"); h.request("b", "normal", "service");
      const held = h.state.leases.length;
      h.settings.capacities.service = 0;
      const restored = h.send({ type: "restored" });
      expect(h.state.requests).toEqual([]);
      expect(h.state.leases).toHaveLength(held);
      expect(restored.effects.filter(e => e.type === "notify" && e.title === "Queued request dropped").map(e => e.type === "notify" && e.threadId)).toEqual(grantMode === "auto" ? ["b"] : ["a", "b"]);
      expect(h.state.audit.filter(e => e.type === "release" && e.reason === "service pool off").map(e => e.pool)).toEqual(grantMode === "auto" ? ["service"] : ["service", "service"]);
      const events = h.state.audit.length;
      expect(h.request("c", "normal", "service").result).toMatchObject({ ok: false, error: { code: "capacity", message: expect.stringContaining("service pool is off") } });
      expect(h.send({ type: "acquire", threadId: "c", hostId: "h", pool: "service", job: "preview", estMs: minute }).result).toMatchObject({ ok: false, error: { code: "capacity" } });
      expect(h.state.audit).toHaveLength(events);
      if (grantMode === "auto") {
        // The holder's lease stays and renews, but takes no new request or use while the pool is off.
        expect(h.request("a", "normal", "service").result).toMatchObject({ ok: false, error: { code: "capacity" } });
        expect(h.send({ type: "acquire", threadId: "a", hostId: "h", pool: "service", job: "preview", estMs: minute }).result).toMatchObject({ ok: false, error: { code: "capacity" } });
        expect(h.state.leases[0].uses).toEqual([]);
        h.now += minute;
        expect(h.send({ type: "heartbeat", threadId: "a" }).result).toMatchObject({ ok: true, data: { leases: [{ holderThreadId: "a", lastHeartbeatAt: h.now }] } });
        expect(h.send({ type: "portLease", hostId: "h", threadId: "a", port: 41000 }).result.ok).toBe(true);
      }
    }
  });

  it("a port lives on any of the thread's leases; port events carry no pool; expiry frees it", () => {
    const h = harness();
    h.request("a"); h.open(); h.request("a", "normal", "service");
    h.send({ type: "portLease", hostId: "h", threadId: "a", port: 41000 });
    const heavy = h.state.leases.find(l => l.pool === "heavy")!.id, service = h.state.leases.find(l => l.pool === "service")!.id;
    expect(h.send({ type: "portLease", hostId: "h", threadId: "a", port: 41001 }).result).toMatchObject({ ok: true, data: { port: 41000 } });
    h.send({ type: "release", threadId: "a", leaseId: heavy }); expect(h.state.ports).toHaveLength(1);
    h.send({ type: "release", threadId: "a", leaseId: service }); expect(h.state.ports).toEqual([]);
    const released = h.state.audit.filter(e => e.type === "port-release").at(-1)!;
    expect(released).not.toHaveProperty("pool");
    h.request("b", "normal", "service"); h.send({ type: "portLease", hostId: "h", threadId: "b", port: 41000 });
    h.now = h.state.leases.find(l => l.holderThreadId === "b")!.expiresAt; h.send({ type: "tick" });
    expect(h.state.ports).toEqual([]);
  });

  it("shows the pool only for this Mac, without device entries", () => {
    const { hosts: _, ...base } = structuredClone(DEFAULT_SETTINGS);
    const h = harness({ hosts: { r: { ...base, capacities: { heavy: 2, "local-model": 0 }, gated: false } } });
    h.send({ type: "devices", hostId: "h", devices: [{ name: "M1", capacity: 1 }] });
    const pools = statusSnapshot(h.state, { now: h.now, settings: h.settings }, ["h", "r"]).pools;
    expect(pools.filter(p => p.pool === "service").map(p => [p.hostId, p.device])).toEqual([["h", undefined]]);
    expect(h.request("x", "normal", "service", "r").result).toMatchObject({ ok: false, error: { code: "capacity" } });
  });

});

describe("Docker health hold on another machine", () => {
  const setup = () => harness({
    primaryHostId: "h",
    hosts: { r: { ...structuredClone(DEFAULT_SETTINGS), capacities: { heavy: 2, "local-model": 0 }, gated: false, connected: true, tools: ["node"] } },
  });
  const read = (h: ReturnType<typeof setup>, hostId: string, used: number, mode: "observe" | "hold" = "hold") => h.send({
    type: "dockerHealth", hostId,
    health: evaluateDocker(h.state.hosts[hostId]?.dockerHealth, mode, { files: { used, limit: 100 }, containers: [] }, 70, 60, new Set(), 0, true),
  });
  const targeted = (h: ReturnType<typeof setup>, threadId: string) =>
    h.send({ type: "acquire", threadId, hostId: "h", targetHostId: "r", pool: "heavy", job: "suite", estMs: 10 * minute });

  it("holds new work on that machine only, keeps its queue order and live uses, and releases after two good readings", () => {
    const h = setup();
    h.open();
    h.sample(50, 1, "r");
    const existing = targeted(h, "existing").result as { data: { useId: string } };
    expect(h.state.leases).toMatchObject([{ hostId: "r" }]);
    read(h, "r", 80); read(h, "r", 80);
    expect(h.state.hosts.r.dockerHealth?.fileTable.active).toBe(true);
    expect(h.state.hosts.h?.dockerHealth).toBeUndefined();
    expect(targeted(h, "first").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect(targeted(h, "second").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    // The other machine and an existing use are untouched.
    h.request("other"); h.open();
    expect(h.state.leases.map(l => [l.hostId, l.holderThreadId])).toContainEqual(["h", "other"]);
    expect(h.send({ type: "heartbeatUse", threadId: "existing", useId: existing.data.useId }).result).toMatchObject({ ok: true });
    const reload = apply(stateSchema.parse(h.state), { type: "restored" }, { now: h.now, settings: h.settings });
    expect(reload.state.hosts.r.dockerHealth?.fileTable.active).toBe(true);
    // Unknown neither clears the hold nor starts recovery.
    h.send({ type: "dockerHealth", hostId: "r", health: evaluateDocker(h.state.hosts.r.dockerHealth, "hold", { files: null, containers: null }, 70, 60, new Set(), 0, true) });
    expect(h.state.hosts.r.dockerHealth?.fileTable.active).toBe(true);
    read(h, "r", 10);
    expect(h.state.requests.map(r => r.threadId)).toEqual(["first", "second"]);
    read(h, "r", 10);
    expect(h.state.requests.map(r => r.threadId)).toEqual(["second"]);
    expect(h.state.leases.filter(l => l.hostId === "r").map(l => l.holderThreadId)).toEqual(["existing", "first"]);
  });

  it("clears one machine's Docker state and hold with the off transition and audits it for that machine", () => {
    const h = setup();
    h.open();
    h.sample(50, 1, "r");
    read(h, "r", 80); read(h, "r", 80);
    expect(targeted(h, "waiting").result).toMatchObject({ ok: true, data: { kind: "queued" } });
    const off = h.send({ type: "dockerHealth", hostId: "r", event: { mode: "off" }, reason: "Docker health disabled" });
    expect(h.state.hosts.r.dockerHealth).toBeUndefined();
    expect(off.effects.flatMap(e => e.type === "audit" && e.event.type === "docker-health" ? [[e.event.type, e.event.hostId, e.event.dockerHealth?.mode]] : [])).toEqual([["docker-health", "r", "off"]]);
    expect(h.state.leases.map(l => [l.hostId, l.holderThreadId])).toEqual([["r", "waiting"]]);
  });
});

describe("carried-input report at a cutoff", () => {
  const DAY = 86_400_000, now = 100 * DAY;
  let seq = 0;
  const ev = (at: number, outcome: string, useId: string, extra: Partial<AuditEvent> = {}): AuditEvent => ({ seq: ++seq, at, type: "input", hostId: "host_a", threadId: "t", useId, outcome, ...extra });
  const rec = (useId: string, at: number, extra: Record<string, unknown> = {}) => ({ useId, leaseId: "l", hostId: "host_a", threadId: "t", files: 1, bytes: 1, at, status: "cleanup" as const, attempts: 0, ...extra });
  const remaining = (events: AuditEvent[], since: number, until: number, records: ReturnType<typeof rec>[] = [], projectId?: string) => inputTransportSummary(events, since, until, records, projectId, now)?.remaining;

  it("counts a copy staged before the window and still open at the cutoff", () => {
    expect(remaining([ev(20 * DAY + 1, "staged", "u1")], 80 * DAY, 90 * DAY)).toEqual({ host_a: { confirmed: 0, unknown: 1 } });
  });
  it("ignores a stage after the cutoff, and the cutoff itself is exclusive", () => {
    expect(remaining([ev(90 * DAY, "staged", "u1"), ev(91 * DAY, "staged", "u2")], 80 * DAY, 90 * DAY)).toBeUndefined();
  });
  it("keeps a copy that was only cleaned after the cutoff", () => {
    const events = [ev(85 * DAY, "staged", "u1"), ev(86 * DAY, "cleanup-retry", "u1", { reason: "locked" }), ev(100 * DAY, "cleaned", "u1", { reason: "removed" })];
    expect(remaining(events, 80 * DAY, 90 * DAY)).toEqual({ host_a: { confirmed: 1, unknown: 0 } });
    expect(remaining(events, 80 * DAY, 105 * DAY)).toEqual({});
  });
  it("takes the latest cleanup answer before the cutoff, and ignores a later one", () => {
    const events = [ev(85 * DAY, "staged", "u1"), ev(86 * DAY, "cleanup-retry", "u1", { reason: "locked" }), ev(87 * DAY, "cleanup-pending", "u1", { reason: "unreachable" }), ev(95 * DAY, "cleanup-pending", "u1", { reason: "locked" })];
    expect(remaining(events, 80 * DAY, 90 * DAY)).toEqual({ host_a: { confirmed: 0, unknown: 1 } });
  });
  it("splits by project and counts only the asked project", () => {
    const events = [ev(85 * DAY, "staged", "u1", { projectId: "p1" }), ev(85 * DAY, "staged", "u2", { projectId: "p2" }), ev(85 * DAY, "staged", "u3")];
    expect(remaining(events, 80 * DAY, 90 * DAY, [], "p1")).toEqual({ host_a: { confirmed: 0, unknown: 1 } });
    expect(remaining(events, 80 * DAY, 90 * DAY)).toEqual({ host_a: { confirmed: 0, unknown: 3 } });
  });
  it("uses a live record only when the stage event is gone, and its answer only when given before the cutoff", () => {
    const old = rec("u1", 20 * DAY, { status: "pending", attempts: 4, code: "locked", lastAt: 90 * DAY });
    expect(remaining([], 10 * DAY, 60 * DAY, [old])).toEqual({ host_a: { confirmed: 0, unknown: 1 } });
    expect(remaining([], 10 * DAY, 95 * DAY, [old])).toEqual({ host_a: { confirmed: 1, unknown: 0 } });
    expect(remaining([], 10 * DAY, 15 * DAY, [old])).toBeUndefined();
    const events = [ev(20 * DAY, "staged", "u1"), ev(30 * DAY, "cleanup-retry", "u1", { reason: "unreachable" })];
    expect(remaining(events, 10 * DAY, 60 * DAY, [old])).toEqual({ host_a: { confirmed: 0, unknown: 1 } });
  });
  it("shows a cleanup of a copy whose stage event is no longer retained", () => {
    const events = [ev(95 * DAY, "cleanup-retry", "u1", { reason: "locked" })];
    expect(remaining(events, 50 * DAY, 99 * DAY)).toEqual({ host_a: { confirmed: 1, unknown: 0 } });
    expect(remaining([...events, ev(97 * DAY, "cleaned", "u1", { reason: "removed" })], 50 * DAY, 99 * DAY)).toEqual({});
  });
  it("says so when the window ends before the retained history", () => {
    const events = [ev(95 * DAY, "staged", "u1")];
    expect(inputTransportSummary(events, 10 * DAY, 99 * DAY, [], undefined, now)?.remainingComplete).toBe(true);
    expect(inputTransportSummary(events, 10 * DAY, 80 * DAY, [], undefined, now)).toMatchObject({ remainingComplete: false, remaining: {} });
    expect(inputTransportSummary([], 10 * DAY, 80 * DAY, [], undefined, now)).toBeUndefined();
  });
});

describe("tools no machine of the request lists", () => {
  const setup = (homeTools: string[], otherTools: string[] = ["node", "playwright"]) => {
    const h = harness({ observerThreadId: "manager", primaryHostId: "h", machineTools: { h: homeTools } });
    h.settings.hosts = { m: { ...structuredClone(DEFAULT_SETTINGS), gated: false, connected: false, tools: otherTools } };
    const ask = (threadId: string, needs: string[], extra: Record<string, unknown> = {}) =>
      h.send({ type: "acquire", threadId, hostId: "h", pool: "heavy", job: "browser", estMs: 10 * minute, needs, ...extra } as Input).result;
    const waits = () => statusSnapshot(h.state, { now: h.now, settings: h.settings }, ["h", "m"]).pools.flatMap(p => p.queue);
    return { h, ask, waits };
  };
  const refusal = (missing: string) => ({ ok: false, error: { code: "invalid-input", message: `Missing tool ${missing}: not listed in the machineTools setting` } });

  it("refuses at once by the effective placement: a target, a pinned run, and an auto run no machine can take", () => {
    const { h, ask } = setup(["node"]);
    expect(ask("a", ["node", "playwright"], { targetHostId: "h" })).toEqual(refusal("playwright on h"));
    // The ordinary slots-run path of a run kept here: another machine's list does not help it.
    expect(ask("b", ["node", "playwright"], { place: "local", why: "outside-path" })).toEqual(refusal("playwright on h"));
    expect(ask("c", ["go"], { place: "auto" })).toEqual(refusal("go on h; go on m"));
    expect(h.state.requests).toEqual([]);
  });

  it("queues while an offline machine lists the tools, and never grants a machine that does not", () => {
    const { h, ask, waits } = setup(["node"]);
    expect(ask("a", ["playwright"], { place: "auto" })).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect(ask("b", ["playwright"], { targetHostId: "m" })).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.open();
    expect(h.state.leases).toEqual([]);
    expect(h.send({ type: "grant", requestId: h.state.requests[0].id }).result).toMatchObject({ ok: false, error: { code: "capacity" } });
    expect(waits().map(r => r.blocked)).toEqual([undefined, undefined]);
    h.settings.hosts.m.connected = true;
    h.settings.hosts.m.capacities.heavy = 2;
    h.sample(50, 1, "m");
    expect(h.state.leases.map(l => l.hostId)).toEqual(["m", "m"]);
  });

  it("names the tool in status for a pinned run after the list changed", () => {
    const { h, ask, waits } = setup(["node"]);
    expect(ask("a", ["node"], { place: "local" })).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.settings.machineTools = { h: [] };
    const reason = "Missing tool node on h: not listed in the machineTools setting";
    expect(waits()[0]).toMatchObject({ threadId: "a", blocked: reason });
    h.open();
    expect(h.state.leases).toEqual([]);
  });
});

it("says which machine's heavy jobs a local-model request waits for, with the count and the limit", () => {
  const h = harness({ observerThreadId: "manager" });
  h.settings.capacities = { heavy: 2, "local-model": 1 };
  h.settings.withModel = 0;
  h.request("a"); h.open(); h.request("b"); h.open();
  h.request("model", "normal", "local-model");
  const reason = "heavy jobs on h: 2 running, needs at most 0";
  expect(statusSnapshot(h.state, { now: h.now, settings: h.settings }).pools.flatMap(p => p.queue)).toMatchObject([{ threadId: "model", blocked: reason }]);
});

it("does not report heavy drain for a model candidate that has no free slot", () => {
  const h = harness();
  h.settings.capacities = { heavy: 1, "local-model": 0 };
  h.settings.withModel = 0;
  h.send({ type: "devices", hostId: "h", devices: [{ name: "M1", capacity: 1 }] });
  h.request("holder", "normal", "local-model");
  h.request("a"); h.open();
  h.request("waiting", "normal", "local-model");
  expect(h.state.leases.map(l => l.holderThreadId)).toEqual(["holder", "a"]);
  const queue = statusSnapshot(h.state, { now: h.now, settings: h.settings }).pools.flatMap(p => p.queue);
  expect(queue.map(r => r.threadId)).toEqual(["waiting"]);
  expect(queue[0]).not.toHaveProperty("blocked");
});

it("reports no heavy drain while another model candidate can take the request", () => {
  const h = harness({ grantMode: "manual", deviceHosts: { M1: "m" } });
  h.settings.hosts = { m: { ...structuredClone(DEFAULT_SETTINGS), gated: false, connected: true, withModel: 0 } };
  h.send({ type: "devices", hostId: "h", devices: [{ name: "M1", capacity: 1 }] });
  h.request("remote job", "normal", "heavy", "m");
  h.sample(50, 1);
  h.request("model", "normal", "local-model");
  expect(h.state.leases.map(l => l.hostId)).toEqual(["m"]);
  const [queued] = statusSnapshot(h.state, { now: h.now, settings: h.settings }, "h").pools.flatMap(p => p.queue);
  expect(queued).toMatchObject({ threadId: "model" });
  expect(queued).not.toHaveProperty("blocked");
  expect(h.send({ type: "grant", requestId: queued.id }).result).toMatchObject({ ok: true, data: { hostId: "h" } });
});

describe("mineStatus (status --mine)", () => {
  const far = { ...structuredClone(DEFAULT_SETTINGS), gated: false, capacities: { heavy: 1, "local-model": 0 } };
  const one = () => harness({ capacities: { heavy: 1, "local-model": 1, service: 8 }, hosts: { far } });
  const mine = (h: ReturnType<typeof harness>, threadId: string, state = h.state, options = {}) => mineStatus(state, { now: h.now, settings: h.settings }, threadId, options);
  /** Position, queue length, held and capacity of every queued item against the full status of the same state. */
  function matchesStatus(h: ReturnType<typeof harness>, threadId: string) {
    const pools = statusSnapshot(h.state, { now: h.now, settings: h.settings }).pools;
    for (const item of mine(h, threadId).items.filter(item => item.state === "queued")) {
      const pool = pools.find(p => p.hostId === item.hostId && p.pool === item.pool && p.device === item.device)!;
      expect(item).toMatchObject({ position: pool.queue.findIndex(r => r.id === item.requestId) + 1, of: pool.queue.length, held: pool.leases.length, capacity: pool.capacity });
    }
  }

  it("answers for waiting, grant and two machines, with position and capacity as status counts them", () => {
    const h = one();
    expect(mine(h, "a")).toEqual({ at: 0, total: 0, items: [] });
    h.request("holder"); h.open();
    h.request("a"); h.request("b"); h.now += 5_000; h.request("urgent", "urgent"); h.now += 1_000;
    expect(mine(h, "a").items).toMatchObject([{ state: "queued", hostId: "h", pool: "heavy", position: 2, of: 3, held: 1, capacity: 1, createdAt: 15_000, waitedMs: 6_000 }]);
    matchesStatus(h, "a"); matchesStatus(h, "b"); matchesStatus(h, "urgent");
    h.request("a", "normal", "heavy", "far");
    const items = mine(h, "a").items;
    expect(items.map(i => [i.hostId, i.state])).toEqual([["far", "leased"], ["h", "queued"]]);
    expect(items[0]).toMatchObject({ owner: true, holder: true, expiresAt: h.state.leases.find(l => l.hostId === "far")!.expiresAt });
    expect(items[0].leaseId).toBe(h.state.leases.find(l => l.hostId === "far")!.id);
    expect(mine(h, "holder").items).toMatchObject([{ state: "leased", hostId: "h", owner: true, holder: true }]);
  });

  it("separates owner from holder after a transfer and drops an expired lease after the tick", () => {
    const h = one(); h.request("parent"); h.open();
    h.send({ type: "transfer", threadId: "parent", toThreadId: "child", isChild: true });
    expect(mine(h, "parent").items).toMatchObject([{ owner: true, holder: false }]);
    expect(mine(h, "child").items).toMatchObject([{ owner: false, holder: true }]);
    h.now = h.state.leases[0].expiresAt;
    expect(mine(h, "child").total).toBe(1);
    h.send({ type: "tick" });
    expect(mine(h, "child").total).toBe(0);
    expect(mine(h, "parent").total).toBe(0);
  });

  it("lists only the caller's own uses, at most ten, with their clock check and mirror wait, and no other thread's data", () => {
    const h = one(); h.request("other-holder"); h.open();
    const acquire = () => h.send({ type: "acquire", threadId: "a", hostId: "h", pool: "heavy", job: "secret job", estMs: minute, commandName: "npm" });
    for (let i = 0; i < 12; i++) acquire();
    const state = structuredClone(h.state);
    const request = state.requests.find(r => r.threadId === "a")!;
    request.uses![0].clock = "pending";
    request.uses!.push({ id: "use-999", threadId: "other-thread", startedAt: 0, expiresAt: 1 });
    const view = mine(h, "a", state, { mirrorWaitSince: (useId: string) => useId === request.uses![1].id ? 7 : undefined });
    expect(view.items[0]).toMatchObject({ useTotal: 12 });
    expect(view.items[0].uses).toHaveLength(10);
    expect(view.items[0].uses!.slice(0, 2)).toEqual([{ id: request.uses![0].id, expiresAt: request.uses![0].expiresAt, clock: "pending" },
      { id: request.uses![1].id, expiresAt: request.uses![1].expiresAt, mirrorWaitSince: 7 }]);
    expect(JSON.stringify(view)).not.toMatch(/other-|use-999|secret job|npm|tests/);
  });

  it("gives only stored facts as the reason, and unknown (null) otherwise", () => {
    const h = one(); h.request("holder"); h.open(); h.request("a");
    h.send({ type: "acquire", threadId: "checker", hostId: "h", pool: "heavy", job: "clock", estMs: minute, clockCheck: true });
    const open = structuredClone(h.state);
    open.hosts.h.gate = { latest: { memFreePct: 50, load1: 1, at: h.now, passed: true }, streak: 2, awayStreak: 2, lastCountedAt: h.now };
    expect(mine(h, "a", open).items[0].blocked).toBeNull();
    expect(mine(h, "a").items[0].blocked).toBe("machine check closed");
    const held = structuredClone(open);
    held.hosts.h.clockHold = { useId: "use-9", leaseId: "lease-9", threadId: "x", token: "t", state: "unconfirmed", since: 0 };
    held.hosts.h.diskHold = { since: 0, freeBytes: 1, at: 0, okSamples: 0 };
    expect(mine(h, "a", held).items[0].blocked).toBe("disk space low / Docker clock check in progress");
    // The run that can clear an unconfirmed hold is not held by it.
    expect(mine(h, "checker", held).items[0].blocked).toBe("disk space low");
    held.hosts.h.clockHold.state = "probing";
    expect(mine(h, "checker", held).items[0].blocked).toBe("disk space low / Docker clock check in progress");
  });

  it("names the machine check grant() would deny on: a pinned local model and a targeted remote run without a reading", () => {
    const h = harness({ primaryHostId: "h", capacities: { heavy: 1, "local-model": 1 }, hosts: { r: { ...structuredClone(DEFAULT_SETTINGS), gated: false, connected: true } } });
    h.send({ type: "devices", hostId: "h", devices: [{ name: "M1", capacity: 1 }] });
    h.send({ type: "request", threadId: "pinned", hostId: "h", pool: "local-model", device: "local", job: "model", estMs: minute });
    h.send({ type: "acquire", threadId: "targeted", hostId: "h", targetHostId: "r", pool: "heavy", job: "run", estMs: minute });
    const blocked = (threadId: string, state = h.state) => mine(h, threadId, state).items[0].blocked;
    expect(blocked("pinned")).toBe("machine check closed");
    expect(blocked("targeted")).toBe("waiting for a fresh machine check");
    // A registered device has no machine check: it can still take an unpinned request, until it is full.
    const unpinned = structuredClone(h.state);
    delete unpinned.requests.find(r => r.threadId === "pinned")!.device;
    expect(blocked("pinned", unpinned)).toBeNull();
    unpinned.leases.push({ pool: "local-model", hostId: "h", device: "M1", ownerThreadId: "x", holderThreadId: "x" } as (typeof unpinned.leases)[number]);
    expect(blocked("pinned", unpinned)).toBe("machine check closed");
  });

  it("shows ten items, the total and that some are left out", () => {
    const h = one(); h.request("holder"); h.open(); h.request("a");
    const state = structuredClone(h.state), [request] = state.requests;
    for (let i = 0; i < 11; i++) state.requests.push({ ...request, id: `req-${100 + i}`, hostId: `m${i}` });
    const view = mine(h, "a", state);
    expect(view).toMatchObject({ total: 12, more: true });
    expect(view.items).toHaveLength(10);
  });
});
