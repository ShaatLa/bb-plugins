import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGER } from "../attention/fixtures";
import { writeAttach } from "../delegate";
import { historyLimits, receiptPolling } from "../steer";
import { fixture, fixtures } from "./fixture";
import { claimManualStart, markerOf, recordOutcome } from "./store";

const limits = { ...historyLimits };
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => { Object.assign(historyLimits, limits); vi.useRealTimers(); vi.restoreAllMocks(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type Fixture = ReturnType<typeof fixture>;
const leadOf = (f: Fixture, taskId = f.task.id) => f.db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(taskId)?.thread_id;
const roleOf = (f: Fixture, threadId: string) => f.db.prepare<[string], { role: string | null }>("SELECT role FROM task_threads WHERE thread_id=?").get(threadId)?.role;
const link = (f: Fixture, threadId: string, role: string | null) => {
  f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId, presetName: "Manual", title: threadId, liveStatus: "working", linkOrigin: "manual" });
  if (role) f.db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id=?").run(role, f.task.id, threadId);
};
/** A project without Spawn Gate's Script mode: Work Board launches the session itself. */
function ownSpawn() { const f = fixture(); f.world.installed = false; return f; }
const spawnGate = { kind: "plugin" as const, pluginId: "spawn-gate" };
const gateAttach = (f: Fixture, threadId: string) => f.store.transaction(() =>
  writeAttach(f.bb, f.store, { task: f.store.tasks.getTask(f.task.id)!, thread: { id: threadId, title: threadId, titleFallback: null, status: "active", deletedAt: null } as never, role: "lead", caller: spawnGate, path: "Spawn Gate RPC" }));
const claimLead = (f: Fixture) => claimManualStart(f.db, { taskId: f.task.id, launch: { mode: "spawn_gate", args: ["--card", f.task.key, "--role", "lead"] }, setter: "owner", parentThreadId: MANAGER, takeLead: true });

describe("Start lead", () => {
  it("launches what the automatic queue would, whatever role the project's arguments name, and the session is the lead", async () => {
    const f = fixture();
    await f.call("config.set", { projectId: f.tracker.id, key: "scheduledStartArgs", value: "--card {key} --role impl --machine m1" });
    const { scheduledStart } = await f.startNow({ kind: "lead" }, "owner");
    expect(scheduledStart).toMatchObject({ state: "launched", threadId: "thr_launched", parentThreadId: MANAGER });
    expect(f.world.starts.map((call) => call.args)).toEqual([["--card", f.task.key, "--role", "lead", "--machine", "m1"], ["--card", f.task.key, "--role", "lead", "--machine", "m1"]]);
    expect(leadOf(f)).toBe("thr_launched");
  });

  it("takes a queued card out of the start queue once its lead is on it", async () => {
    const f = fixture();
    await f.call("queueAdd", { taskId: f.task.id, start: true, actor: "owner" });
    await f.startNow({ kind: "lead" }, "owner");
    expect(leadOf(f)).toBe("thr_launched");
    expect(f.db.prepare("SELECT 1 FROM task_queue WHERE task_id=?").get(f.task.id)).toBeUndefined();
  });

  it("throws the automatic queue's own refusal of malformed arguments and starts nothing", async () => {
    const f = fixture();
    await f.call("config.set", { projectId: f.tracker.id, key: "scheduledStartArgs", value: "--role" });
    await expect(f.startNow({ kind: "lead" }, "owner")).rejects.toThrow(/malformed selector --role/);
    expect(f.start()).toBeUndefined();
  });

  it("leaves a start with explicit arguments without a role", async () => {
    const f = fixture();
    await f.startNow();
    expect(roleOf(f, "thr_launched")).toBeNull();
  });

  it("starts nothing on a card that already has a lead", async () => {
    const f = fixture();
    link(f, "thr_incumbent", "lead");
    await expect(f.startNow({ kind: "lead" }, "owner")).rejects.toThrow(/already has a lead \(thr_incumbent\)/);
    expect(f.world.starts.filter((call) => !call.dryRun)).toEqual([]);
    expect(f.start()).toBeUndefined();
  });

  it("never lets Spawn Gate's attach replace a lead while such a start is open or for the session it launched", async () => {
    const f = fixture();
    const start = claimLead(f);
    link(f, "thr_incumbent", "lead");
    expect(() => gateAttach(f, "thr_child")).toThrow(/already has a current lead \(thr_incumbent\)/);
    // The settlement of the same launch arrives after the start was recorded as launched.
    recordOutcome(f.db, start.id, "launching", { state: "launched", threadId: "thr_child" });
    expect(() => gateAttach(f, "thr_child")).toThrow(/already has a current lead/);
    expect(leadOf(f)).toBe("thr_incumbent");
    await f.sweep();
    expect(leadOf(f)).toBe("thr_incumbent");
    expect(roleOf(f, "thr_child")).toBeNull();
  });

  it("lets Spawn Gate fill the empty slot, and the later attach of the launch keeps that", async () => {
    const f = fixture();
    const start = claimLead(f);
    gateAttach(f, "thr_child");
    recordOutcome(f.db, start.id, "launching", { state: "launched", threadId: "thr_child" });
    await f.sweep();
    expect(leadOf(f)).toBe("thr_child");
  });

  it("gives the lead to a session resolved with --launched", async () => {
    const f = fixture();
    const start = claimLead(f);
    recordOutcome(f.db, start.id, "launching", { state: "unknown", error: "request timed out" });
    await f.call("resolveScheduledStart", { taskId: f.task.id, launchedThreadId: "thr_child", actor: "owner" });
    expect(leadOf(f)).toBe("thr_child");
  });

  it("makes an agent session the lead in a project without Spawn Gate, and leaves a plain agent start without a role", async () => {
    const f = ownSpawn();
    await f.startNow({ ...f.viaAgent, lead: true }, "owner");
    expect(leadOf(f)).toBe("thr_spawned_1");
    const g = ownSpawn();
    await g.startNow(g.viaAgent, "owner");
    expect(roleOf(g, "thr_spawned_1")).toBeNull();
  });

  it("still gives the lead when an unknown agent start is found later", async () => {
    const f = ownSpawn();
    f.world.spawnLoseResponse = true;
    expect((await f.startNow({ ...f.viaAgent, lead: true }, "owner")).scheduledStart.state).toBe("unknown");
    f.world.children.push({ id: "thr_spawned_1", parentThreadId: MANAGER, createdAt: Date.now() });
    f.threads.dispatch(`Seed ${markerOf(f.start()!.launchId!)}`, "thr_spawned_1");
    await f.sweep();
    expect(await f.info()).toMatchObject({ state: "launched", threadId: "thr_spawned_1" });
    expect(leadOf(f)).toBe("thr_spawned_1");
  });
});
