import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { fixture as baseFixture, fixtures } from "../schedule/fixture";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { activeThread, stubTurns } from "./focus-fixture";

afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof baseFixture>;
const fixture = () => {
  const f = baseFixture();
  f.world.installed = false;
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle" } as never)));
  return f;
};
/** A card in any status, the built-in Backlog included. */
const cardIn = (f: F, title: string, status: string) => f.card(title, status as never);
const lead = (f: F, title: string, status: string, threadId = `thr_${title.toLowerCase()}`) => {
  const task = cardIn(f, title, status);
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId, presetName: "Attached", title: threadId, liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, threadId);
  return { task, threadId };
};
const held = (f: F) => computeOccupancy(f.db, f.tracker.id).holders.map((holder) => ({ key: holder.key, reasons: holder.reasons }));
const hostRead = async (f: F) => { const { facts, verified } = await readWorkFacts(f.bb, f.store, f.tracker.id); return computeOccupancy(f.db, f.tracker.id, facts, verified); };

describe("an idle lead in Backlog", () => {
  it("holds no slot, and holds one as soon as the same card leaves Backlog", () => {
    const f = fixture();
    const { task } = lead(f, "Parked", "backlog");
    expect(held(f)).toEqual([]);
    for (const status of ["todo", "in_progress", "in_review"] as const) {
      f.store.tasks.updateTask(task.id, { status });
      expect(held(f)).toEqual([{ key: task.key, reasons: ["lead"] }]);
    }
    f.store.tasks.updateTask(task.id, { status: "backlog" });
    expect(held(f)).toEqual([]);
  });

  it("is judged by the built-in Backlog ID, not by its label", () => {
    const f = fixture();
    const { task } = lead(f, "Renamed", "backlog");
    const statuses = f.store.tasks.getProject(f.tracker.id)!.statuses!.map((status) => status.id === "backlog" ? { ...status, name: "Parking lot" } : status);
    f.store.tasks.updateProject(f.tracker.id, { statuses });
    expect(f.store.tasks.getProject(f.tracker.id)!.statuses!.find((status) => status.id === "backlog")?.name).toBe("Parking lot");
    expect(held(f)).toEqual([]);
    f.store.tasks.updateTask(task.id, { status: "todo" });
    expect(held(f)).toEqual([{ key: task.key, reasons: ["lead"] }]);
  });

  it("is not made a holder by a roleless session that works on another card", async () => {
    const f = fixture();
    const parked = cardIn(f, "Parked", "backlog");
    const other = f.card("Other", "in_progress");
    for (const task of [parked, other]) f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_roleless", presetName: "Attached", title: "Roleless", liveStatus: "working", linkOrigin: "manual" });
    f.harness.sdk.stub("threads.list", (async () => [activeThread("thr_roleless")]) as never);
    f.harness.sdk.stub("threads.interactions.list", (async () => []) as never);
    f.harness.sdk.stub("threads.queuedMessages.list", (async () => []) as never);
    stubTurns(f.harness, { thr_roleless: { card: other.id } });
    expect((await hostRead(f)).holders.map((holder) => [holder.key, holder.reasons])).toEqual([[other.key, ["work"]]]);
  });
});

describe("what still holds a slot in Backlog", () => {
  it("counts actual focused work on the card", async () => {
    const f = fixture();
    const { task, threadId } = lead(f, "Busy", "backlog");
    f.db.prepare("UPDATE task_threads SET live_status='working' WHERE task_id=?").run(task.id);
    f.harness.sdk.stub("threads.list", (async () => [activeThread(threadId)]) as never);
    f.harness.sdk.stub("threads.interactions.list", (async () => []) as never);
    f.harness.sdk.stub("threads.queuedMessages.list", (async () => []) as never);
    stubTurns(f.harness, { [threadId]: { card: task.id } });
    expect((await hostRead(f)).holders.map((holder) => [holder.key, holder.reasons])).toEqual([[task.key, ["work"]]]);
  });

  it("counts a reservation, a start in flight, and a durable turn claim", () => {
    const f = fixture();
    const reserved = cardIn(f, "Reserved", "backlog");
    const sending = cardIn(f, "Sending", "backlog");
    const claimed = cardIn(f, "Claimed", "backlog");
    const now = new Date().toISOString();
    f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES ('res_b', ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)").run(f.tracker.id, reserved.id, now, now, new Date(Date.now() + 3_600_000).toISOString());
    f.db.prepare("INSERT INTO queue_starts(id, task_id, project_id, stay, thread_id, state, marker, actor, attempted_at, created_at, updated_at) VALUES ('qs_b', ?, ?, 'stay', 'thr_x', 'sending', 'm', 'thr_manager', ?, ?, ?)").run(sending.id, f.tracker.id, now, now, now);
    f.store.tasks.upsertTaskThread({ taskId: claimed.id, threadId: "thr_claimed", presetName: "Attached", title: "c", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(claimed.id);
    f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, until, applied) VALUES ('p_c', ?, 'manual', 'manual', 'owner', 'test', ?, ?, 0)").run(claimed.id, now, null);
    f.db.prepare("INSERT INTO active_card_turn_claims(task_id, project_id, thread_id, dispatch_key, baseline_seq, claimed_at) VALUES (?, ?, 'thr_claimed', 'inline:thr_claimed', 1, ?)").run(claimed.id, f.tracker.id, now);
    expect(held(f)).toEqual([
      { key: reserved.key, reasons: ["reservation"] },
      { key: sending.key, reasons: ["delivery"] },
      { key: claimed.key, reasons: ["turn"] },
    ]);
  });

  it("keeps a paused Backlog lead's open delivery PR as it was", () => {
    const f = fixture();
    const { task } = lead(f, "Delivering", "backlog");
    f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, until, applied) VALUES ('p_d', ?, 'manual', 'manual', 'owner', 'test', ?, ?, 1)").run(task.id, new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString());
    f.db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?,?,?)").run(task.id, "owner/repo#1", JSON.stringify({ taskId: task.id, role: "delivers", confirmed: true, excluded: false }));
    f.db.prepare("INSERT INTO git_pr_snapshots(project_id, identity, payload, error) VALUES (?,?,?,?)").run(f.tracker.id, "owner/repo#1", JSON.stringify({ state: "open" }), null);
    expect(held(f)).toEqual([{ key: task.key, reasons: ["open_pr"] }]);
  });
});
