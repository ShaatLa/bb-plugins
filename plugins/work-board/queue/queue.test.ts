import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { drainQueueNotices, recoverQueueNotices, retireQueueNotices } from "./notices";
import { dropThreadQueues, listQueue, queueAdd, queueMove, queueRemove, queueMode, setQueueMode } from "./store";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.splice(0).map((host) => host.harness.dispose()));
});

const EXEC = "thr_exec", OTHER = "thr_other", MANAGER = "thr_manager";

function setup(options: { sendFails?: () => boolean; archived?: string[] } = {}) {
  const sent: { threadId: string; text: string }[] = [];
  const host = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "idle", ...(options.archived?.includes(threadId) ? { archivedAt: 1_767_225_600_000 } : {}) }),
        send: async ({ threadId, input }: { threadId: string; input: readonly { type: string; text?: string }[] }) => {
          if (options.sendFails?.()) throw new Error("transport down");
          sent.push({ threadId, text: input[0]!.text ?? "" });
        },
        queuedMessages: { list: async () => [] },
      },
    },
  });
  hosts.push(host);
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  registerTasksCli(host.bb, store, { name: "Work Board", version: "test" });
  const db = host.bb.storage.database();
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  setQueueMode(db, project.id, "on");
  const card = (status = "todo", projectId = project.id) => store.tasks.createTask({ projectId, title: `Card ${Math.random().toString(36).slice(2, 6)}`, status });
  const positions = (threadId = EXEC, projectId = project.id) => listQueue(db, { threadId, projectId }).flatMap((queue) => queue.entries.map((entry) => ({ key: entry.key, position: entry.position })));
  const manager = (id: string | null, projectId = project.id) => db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?,?,?,NULL) ON CONFLICT(tracker_id) DO UPDATE SET manager=excluded.manager").run(projectId, id, new Date().toISOString());
  const call = (method: string, input: Record<string, unknown>) => host.harness.callRpc(method as never, input as never) as Promise<any>;
  return { host, store, db, project, card, positions, manager, call, sent };
}
const add = (f: ReturnType<typeof setup>, task: { id: string }, extra: { position?: number; actor?: string; threadId?: string } = {}) =>
  queueAdd(f.db, { taskId: task.id, threadId: extra.threadId ?? EXEC, actor: extra.actor ?? EXEC, ...(extra.position ? { position: extra.position } : {}) });

describe("queue store", () => {
  it("adds, moves and removes with dense positions and one log row per affected card", () => {
    const f = setup();
    const [a, b, c] = [f.card(), f.card(), f.card()];
    add(f, a); add(f, b); add(f, c);
    expect(f.positions()).toEqual([{ key: "EXA-1", position: 1 }, { key: "EXA-2", position: 2 }, { key: "EXA-3", position: 3 }]);
    const before = f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM task_queue_log").get()!.n;
    queueMove(f.db, { taskId: c.id, position: 1, actor: EXEC });
    expect(f.positions().map((row) => row.key)).toEqual(["EXA-3", "EXA-1", "EXA-2"]);
    const rows = f.db.prepare<[number], { task_id: string; action: string; actor: string; old_position: number; new_position: number; change_id: string }>("SELECT * FROM task_queue_log WHERE id>? ORDER BY id").all(before);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.change_id)).size).toBe(1);
    expect(rows[0]).toMatchObject({ task_id: c.id, action: "move", actor: EXEC, old_position: 3, new_position: 1 });
    queueRemove(f.db, { taskId: c.id, actor: EXEC });
    expect(f.positions().map((row) => row.position)).toEqual([1, 2]);
    // A stale position is clamped; the log shows the result.
    queueMove(f.db, { taskId: a.id, position: 99, actor: EXEC });
    expect(f.positions().map((row) => row.key)).toEqual(["EXA-2", "EXA-1"]);
    expect(() => add(f, a)).toThrow(/already queued/);
  });

  it("keeps a thread's queues in two projects independent and bounds the manager to its own project", () => {
    const f = setup();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
    setQueueMode(f.db, other.id, "on");
    const a = f.card(), b = f.card("todo", other.id), a2 = f.card();
    add(f, a); add(f, a2); add(f, b);
    expect(f.positions().map((row) => row.key)).toEqual(["EXA-1", "EXA-2"]);
    expect(f.positions(EXEC, other.id)).toEqual([{ key: "OTH-1", position: 1 }]);
    f.manager(MANAGER, f.project.id);
    expect(() => queueMove(f.db, { taskId: a2.id, position: 1, actor: MANAGER })).not.toThrow();
    expect(() => queueMove(f.db, { taskId: b.id, position: 1, actor: MANAGER })).toThrow(/Only the lead/);
    expect(() => queueMove(f.db, { taskId: a.id, position: 1, actor: OTHER })).toThrow(/Only the lead/);
    expect(() => queueMove(f.db, { taskId: a.id, position: 1, actor: "owner" })).not.toThrow();
  });

  it("refuses closed, archived and work-status cards where the invariants forbid them", () => {
    const f = setup();
    const done = f.card("done"), working = f.card("in_progress"), todo = f.card(), todo2 = f.card();
    expect(() => add(f, done)).toThrow(/closed/);
    add(f, working);
    expect(() => add(f, todo, { position: 1, actor: "owner" })).toThrow(/behind another card|in_progress/);
    add(f, todo);
    expect(() => queueMove(f.db, { taskId: todo.id, position: 1, actor: EXEC })).toThrow(/behind another card/);
    const second = f.card("in_progress");
    expect(() => add(f, second)).toThrow(/only the first card/);
    // A pre-work card may go first when the current card is also pre-work.
    f.store.tasks.updateTask(working.id, { status: "todo" });
    expect(() => add(f, todo2, { position: 1, actor: "owner" })).not.toThrow();
    f.store.tasks.updateTask(done.id, { status: "done" });
    f.store.tasks.setTaskArchived(done.id, true);
    expect(() => add(f, done)).toThrow(/archived/);
  });

  it("handles status changes: a user path into work is refused, an automatic one removes the card with its cause", () => {
    const f = setup();
    const a = f.card(), b = f.card(), c = f.card();
    add(f, a); add(f, b); add(f, c);
    expect(() => f.store.tasks.updateTask(b.id, { status: "in_progress", statusLog: { by: "Owner" } })).toThrow(/queued behind EXA-1 for thr_exec[\s\S]*queue move EXA-2 --position 1/);
    f.store.tasks.updateTask(b.id, { status: "in_progress", statusLog: { by: "Work Board", cause: "PR opened" } });
    expect(f.positions().map((row) => row.key)).toEqual(["EXA-1", "EXA-3"]);
    expect(f.db.prepare("SELECT action, cause, actor FROM task_queue_log WHERE task_id=? ORDER BY id DESC LIMIT 1").get(b.id)).toEqual({ action: "remove", cause: "PR opened", actor: "Work Board" });
    // The current card may start.
    f.store.tasks.updateTask(a.id, { status: "in_progress", statusLog: { by: "Owner" } });
    expect(f.positions()[0]).toEqual({ key: "EXA-1", position: 1 });
  });

  it("removes cards on archive, delete, project move and executor thread removal", () => {
    const f = setup();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
    const a = f.card(), b = f.card(), c = f.card(), d = f.card();
    add(f, a); add(f, b); add(f, c); add(f, d);
    f.store.tasks.deleteTask(b.id);
    expect(f.positions().map((row) => row.key)).toEqual(["EXA-1", "EXA-3", "EXA-4"]);
    f.store.tasks.moveTaskToProject(c.id, other.id);
    expect(f.positions().map((row) => row.key)).toEqual(["EXA-1", "EXA-4"]);
    expect(dropThreadQueues(f.db, EXEC, "thread archived")).toBe(2);
    expect(f.positions()).toEqual([]);
    expect(f.db.prepare<[], { cause: string }>("SELECT cause FROM task_queue_log WHERE action='remove' ORDER BY id").all().map((row) => row.cause)).toEqual(["deleted", "moved", "thread archived", "thread archived"]);
  });

  it("keeps waiting cards out of the stale flags and still flags a waiting card that is in work", () => {
    const f = setup();
    f.store.tasks.updateProject(f.project.id, { planning: "optional" });
    const a = f.card("in_progress"), b = f.card();
    add(f, a); add(f, b);
    const flags = () => f.store.tasks.staleStatusFlags([a.id, b.id]);
    expect(flags().get(b.id)).toBeUndefined();
    expect(flags().get(a.id)).toContain("no_active_thread");
    // Legacy data that breaks the invariant is flagged as usual.
    f.db.prepare("UPDATE tasks SET status='in_progress' WHERE id=?").run(b.id);
    expect(flags().get(b.id)).toContain("no_active_thread");
  });

  it("lets every thread queue in a project with no mode row, a stored trial or on, and refuses only when off", async () => {
    const f = setup();
    f.db.prepare("DELETE FROM queue_modes").run();
    const threads = Array.from({ length: 12 }, (_, i) => `thr_t${i}`);
    for (const thread of threads) expect(() => add(f, f.card(), { threadId: thread, actor: "owner" })).not.toThrow();
    // A row stored before the trial was removed reads as on.
    f.db.prepare("INSERT INTO queue_modes(project_id, mode, changed_at) VALUES (?,'trial',?)").run(f.project.id, new Date().toISOString());
    expect(queueMode(f.db, f.project.id)).toBe("on");
    expect((await f.call("config.get", { projectId: f.project.id, key: "queueMode" })).values.queueMode).toBe("on");
    for (const thread of threads) expect(() => add(f, f.card(), { threadId: thread, actor: "owner" })).not.toThrow();
    await f.call("updateQueueMode", { projectId: f.project.id, mode: "off" });
    expect(() => add(f, f.card(), { actor: "owner" })).toThrow(/queue is off in this project/);
    await f.call("updateQueueMode", { projectId: f.project.id, mode: "on" });
    expect(f.db.prepare<[], { cause: string }>("SELECT cause FROM task_queue_log WHERE action='mode' ORDER BY id").all().map((row) => row.cause)).toEqual(["on->off", "off->on"]);
    await expect(f.call("updateQueueMode", { projectId: f.project.id, mode: "trial" })).rejects.toMatchObject({ issues: [{ message: "trial was removed; use on or off" }] });
  });

  it("has no trial tables and no queue report left", async () => {
    const f = setup();
    const tables = f.db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'queue_%'").all().map((row) => row.name);
    expect(tables).toEqual(["queue_modes", "queue_starts", "queue_reminder_settings", "queue_idle_episodes", "queue_digests", "queue_idle_days", "queue_idle_head_days", "queue_head_states", "queue_auto_dispatch", "queue_dispatch_modes"]);
    await expect(f.call("queueReport", { projectId: f.project.id })).rejects.toThrow();
    const result = await f.host.harness.runCli(["queue", "report", "--project", "EXA"]);
    expect(result.exitCode).not.toBe(0);
    const help = await f.host.harness.runCli(["queue", "--help"]);
    expect(JSON.stringify(help)).toContain("remove");
    expect(JSON.stringify(help)).not.toMatch(/report|trial/);
  });
});

describe("no next-card notice", () => {
  const notices = (f: ReturnType<typeof setup>) => f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM task_queue_notices").get()!.n;
  it("promotes in the closing transaction and writes no notice and sends nothing", async () => {
    const f = setup();
    const [a, b, c] = [f.card(), f.card(), f.card()];
    add(f, a); add(f, b); add(f, c);
    f.store.tasks.updateTask(a.id, { status: "done", statusLog: { by: "Owner" } });
    expect(f.positions().map((row) => [row.key, row.position])).toEqual([["EXA-2", 1], ["EXA-3", 2]]);
    await drainQueueNotices(f.host.bb);
    expect(notices(f)).toBe(0);
    expect(f.sent).toEqual([]);
    expect(f.store.tasks.getTask(b.id)!.status).toBe("todo");
    f.store.tasks.updateTask(a.id, { status: "canceled", statusLog: { by: "Owner" } });
    expect(notices(f)).toBe(0);
  });

  it("promotes on the review status and on every path without a notice", async () => {
    const f = setup();
    const [a, b] = [f.card("in_progress"), f.card()];
    add(f, a); add(f, b);
    f.store.tasks.updateTask(a.id, { status: "in_review", statusLog: { by: "Work Board", cause: "PR ready" } });
    expect(f.positions()).toEqual([{ key: "EXA-2", position: 1 }]);
    f.store.tasks.updatePosition(b.id, { status: "done", statusLog: { by: "Owner" } });
    await drainQueueNotices(f.host.bb);
    expect(notices(f)).toBe(0);
    expect(f.sent).toEqual([]);
  });

  it("retires notices that were still pending or failed once at startup, keeps them, and never sends them", async () => {
    const f = setup();
    const [a, b] = [f.card(), f.card()];
    const insert = f.db.prepare<(string | number)[]>("INSERT INTO task_queue_notices(id, project_id, thread_id, from_task, to_task, created_at, state, attempts, from_key, reason) VALUES (?,?,?,?,?,?,?,?,?,?)");
    for (const [id, state, attempts] of [["n1", "pending", 0], ["n2", "failed", 1], ["n3", "sent", 1], ["n4", "unknown", 1]] as const) insert.run(id, f.project.id, EXEC, a.id, b.id, "2026-01-01T00:00:00.000Z", state, attempts, "EXA-1", "Done");
    expect(retireQueueNotices(f.db)).toBe(2);
    await drainQueueNotices(f.host.bb);
    expect(f.sent).toEqual([]);
    expect(f.db.prepare("SELECT id, state, attempts FROM task_queue_notices ORDER BY id").all()).toEqual([{ id: "n1", state: "pending", attempts: 3 }, { id: "n2", state: "failed", attempts: 3 }, { id: "n3", state: "sent", attempts: 1 }, { id: "n4", state: "unknown", attempts: 1 }]);
    expect(retireQueueNotices(f.db)).toBe(0);
    // A row an older version left `sending` is still recovered as unknown and not sent.
    f.db.prepare("UPDATE task_queue_notices SET state='sending' WHERE id='n3'").run();
    expect(recoverQueueNotices(f.db)).toBe(1);
  });
});

describe("queue calls and CLI", () => {
  it("lists all project queues in thread and position order and validates the selector", async () => {
    const f = setup();
    const a = f.card(), b = f.card(), c = f.card();
    add(f, a); add(f, b, { threadId: OTHER, actor: "owner" }); add(f, c);
    const all = await f.call("queueList", { projectId: f.project.id });
    expect(all.queues.map((q: any) => [q.threadId, q.entries.map((e: any) => e.key)])).toEqual([[EXEC, [a.key, c.key]], [OTHER, [b.key]]]);
    const one = await f.call("queueList", { threadId: EXEC });
    expect(one.queues).toEqual([all.queues[0]]);
    await expect(f.call("queueList", {})).rejects.toThrow();
  });
  it("refuses an archived or unknown executor thread and publishes through the RPC", async () => {
    const f = setup({ archived: ["thr_gone"] });
    const task = f.card();
    await expect(f.call("queueAdd", { taskId: task.id, threadId: "thr_gone", actor: "owner" })).rejects.toThrow(/archived or deleted/);
    const added = await f.call("queueAdd", { taskId: task.id, threadId: EXEC, actor: EXEC });
    expect(added.position).toBe(1);
    const meta = await f.call("listTaskCardMeta", { taskIds: [task.id] });
    expect(meta.metadata[0].queue).toEqual({ kind: "executor", threadId: EXEC, position: 1, lanePosition: 1, waiting: { reason: "no_manager", detail: "No manager to remind" } });
  });

  it("lists, adds, moves and removes through the CLI and shows the queue in show --json", async () => {
    const f = setup();
    const [a, b] = [f.card(), f.card()];
    const run = (args: string[], env: Record<string, string> = {}) => { Object.assign(process.env, { BB_THREAD_ID: EXEC, ...env }); return f.host.harness.runCli(args); };
    expect((await run(["queue", "add", a.key, "--thread", EXEC])).exitCode).toBe(0);
    expect((await run(["queue", "add", b.key, "--thread", EXEC])).exitCode).toBe(0);
    expect((await run(["queue", "add", b.key, "--thread", EXEC, "--project", "OTH"])).exitCode).not.toBe(0);
    const listed = JSON.parse((await run(["queue", "list", "--json"])).stdout);
    expect(listed.queues[0].entries.map((entry: { key: string; position: number }) => [entry.key, entry.position])).toEqual([["EXA-1", 1], ["EXA-2", 2]]);
    expect((await run(["queue", "list"])).stdout).toContain("Current #1  EXA-1");
    expect((await run(["queue", "move", b.key, "--position", "1"])).exitCode).toBe(0);
    expect(JSON.parse((await run(["show", a.key, "--json"])).stdout).queue).toEqual({ kind: "executor", threadId: EXEC, position: 2, lanePosition: 2, waiting: { reason: "behind_head", detail: "waiting behind EXA-2" } });
    const refused = await run(["queue", "move", a.key, "--position", "1"], { BB_THREAD_ID: OTHER });
    expect(refused.exitCode).not.toBe(0);
    expect((await run(["queue", "remove", a.key])).stdout).toContain("left the project queue");
    expect(JSON.parse((await run(["show", a.key, "--json"])).stdout).queue).toBeUndefined();
    delete process.env.BB_THREAD_ID;
  });

  it("never lets an agent change the owner-only queueMode setting", async () => {
    const f = setup();
    expect((await f.call("config.get", { projectId: f.project.id, key: "queueMode" })).values.queueMode).toBe("on");
    await expect(f.call("config.set", { projectId: f.project.id, key: "queueMode", value: "off" })).rejects.toThrow(/owner/);
  });
});
