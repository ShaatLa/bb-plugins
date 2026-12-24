import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { createTasksStore } from "../db";
import { THREAD_BOARD_COLUMN_CARDS, threadBoard, threadTasks } from ".";

describe("public threadTasks", () => {
  it("lists tasks linked to the thread with status names and links", () => {
    const { bb } = createFakePluginHost({ pluginId: "work-board" });
    const store = createTasksStore(bb.storage.database());
    const project = store.createProject({ name: "Plugin", prefix: "PLUG", color: "blue" });
    const a = store.createTask({ projectId: project.id, title: "First" });
    const b = store.createTask({ projectId: project.id, title: "Second" });
    store.createTask({ projectId: project.id, title: "Unlinked" });
    store.upsertTaskThread({ taskId: a.id, threadId: "thr_x", presetName: "Attached", title: "X", liveStatus: "idle" });
    store.upsertTaskThread({ taskId: b.id, threadId: "thr_x", presetName: "Parent thread", title: "X", liveStatus: "idle" });
    store.upsertTaskThread({ taskId: b.id, threadId: "thr_other", presetName: "Attached", title: "O", liveStatus: "idle" });

    const { tasks } = threadTasks(store, "thr_x");
    expect(tasks.map((t) => t.key).sort()).toEqual([a.key, b.key].sort());
    expect(tasks.find((t) => t.key === a.key)).toMatchObject({
      title: "First", status: { id: a.status, name: expect.any(String), iconName: `work-board/status-${a.status}`, cssColor: "var(--subtle-foreground)" }, projectName: "Plugin",
      archived: false, linkName: "Attached", url: `/plugins/work-board/work-board/task/${a.key}`,
    });
    expect(threadTasks(store, "thr_none").tasks).toEqual([]);
  });

  it("follows workflow icon and color overrides", () => {
    const { bb } = createFakePluginHost({ pluginId: "work-board" });
    const store = createTasksStore(bb.storage.database());
    const project = store.createProject({ name: "P", prefix: "PP", color: "blue" });
    const statuses = [
      { id: "backlog", name: "Backlog" }, { id: "todo", name: "Todo", icon: "clock" as const, color: "indianred" as const },
      { id: "in_progress", name: "In Progress" }, { id: "in_review", name: "In Review" },
      { id: "done", name: "Done" }, { id: "canceled", name: "Canceled" },
    ];
    store.updateProject(project.id, { statuses });
    const task = store.createTask({ projectId: project.id, title: "T", status: "todo" });
    store.upsertTaskThread({ taskId: task.id, threadId: "thr_y", presetName: "Attached", title: "Y", liveStatus: "idle" });
    expect(threadTasks(store, "thr_y").tasks[0]?.status).toMatchObject({ iconName: "work-board/status-clock", cssColor: "indianred" });
  });
});

describe("public threadBoard", () => {
  it("returns the linked project's columns in workflow order and marks the thread's own cards", () => {
    const { bb } = createFakePluginHost({ pluginId: "work-board" });
    const store = createTasksStore(bb.storage.database());
    const project = store.createProject({ name: "Board", prefix: "BRD", color: "blue" });
    store.updateProject(project.id, { linkedBbProjectId: "proj_example" });
    store.createProject({ name: "Other", prefix: "OTH", color: "blue" });
    const first = store.createTask({ projectId: project.id, title: "First", status: "todo" });
    const mine = store.createTask({ projectId: project.id, title: "Mine", status: "todo" });
    store.createTask({ projectId: project.id, title: "Child", status: "todo", parentTaskId: first.id });
    const archived = store.createTask({ projectId: project.id, title: "Archived", status: "done" });
    store.setTaskArchived(archived.id, true);
    store.upsertTaskThread({ taskId: mine.id, threadId: "thr_example", presetName: "Attached", title: "X", liveStatus: "idle" });

    const board = threadBoard(store, "thr_example", "proj_example");
    expect(board.project).toEqual({ id: project.id, name: "Board", url: `/plugins/work-board/work-board/${project.id}?view=board` });
    expect(board.columns.map((column) => column.status.id)).toEqual(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]);
    const todo = board.columns[1]!;
    expect(todo.total).toBe(2);
    expect(todo.status).toMatchObject({ name: "Todo", iconName: expect.stringMatching(/^work-board\/status-/), cssColor: expect.any(String) });
    expect(todo.cards).toEqual([
      expect.objectContaining({ key: first.key, title: "First", mine: false, url: `/plugins/work-board/work-board/task/${first.key}` }),
      expect.objectContaining({ key: mine.key, mine: true }),
    ]);
    expect(board.columns[4]!.total).toBe(0);
    expect(threadBoard(store, "thr_example", "proj_unlinked")).toEqual({ project: null, columns: [] });
    expect(threadBoard(store, "thr_example", null)).toEqual({ project: null, columns: [] });
  });

  it("caps each column but keeps the thread's own cards", () => {
    const { bb } = createFakePluginHost({ pluginId: "work-board" });
    const store = createTasksStore(bb.storage.database());
    const project = store.createProject({ name: "Big", prefix: "BIG", color: "blue" });
    store.updateProject(project.id, { linkedBbProjectId: "proj_example" });
    const tasks = Array.from({ length: THREAD_BOARD_COLUMN_CARDS + 5 }, (_, i) => store.createTask({ projectId: project.id, title: `T${i}`, status: "backlog" }));
    store.upsertTaskThread({ taskId: tasks.at(-1)!.id, threadId: "thr_example", presetName: "Attached", title: "X", liveStatus: "idle" });
    const backlog = threadBoard(store, "thr_example", "proj_example").columns[0]!;
    expect(backlog.total).toBe(THREAD_BOARD_COLUMN_CARDS + 5);
    expect(backlog.cards).toHaveLength(THREAD_BOARD_COLUMN_CARDS + 1);
    expect(backlog.cards.at(-1)).toMatchObject({ key: tasks.at(-1)!.key, mine: true });
  });
});

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map((dispose) => dispose())); });

const BB_PROJECT = "proj_example";
const MANAGER = "thr_example";
type ThreadFields = Parameters<typeof makeThreadResponse>[0];

function managerFixture({ manager = MANAGER, linked = 1 }: { manager?: string | null; linked?: number } = {}) {
  const thread = (id: string, fields: ThreadFields = {}) => makeThreadResponse({ id, projectId: BB_PROJECT, ...fields });
  const read = vi.fn(async ({ threadId }: { threadId: string }) => thread(threadId));
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: { get: read } } as never });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  disposers.push(() => harness.dispose());
  const trackers = Array.from({ length: linked }, (_, i) =>
    store.tasks.createProject({ name: `Example ${i}`, prefix: `EX${"AB"[i]}`, color: "blue", linkedBbProjectId: BB_PROJECT }));
  const setManager = (next: string | null) => harness.callRpc("updateAttentionManager", { projectId: trackers[0]!.id, manager: next });
  if (manager && trackers[0]) bb.storage.database().prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(trackers[0].id, manager);
  const ask = (input: unknown = { bbProjectId: BB_PROJECT }) => harness.callRpc("projectManager.v1", input as never);
  const tracker = trackers[0] && { id: trackers[0].id, name: "Example 0", url: `/plugins/work-board/work-board/${trackers[0].id}?view=board` };
  return { store, thread, read, setManager, ask, tracker };
}

describe("public projectManager.v1", () => {
  it("names the manager of the linked tracker", async () => {
    const f = managerFixture();
    expect(await f.ask()).toEqual({ status: "assigned", tracker: f.tracker, manager: { threadId: MANAGER } });
  });

  it.each([
    ["tracker_not_linked", { linked: 0 }],
    ["tracker_ambiguous", { linked: 2 }],
    ["manager_not_set", { manager: null }],
  ] as const)("answers %s without a host read", async (reason, setup) => {
    const f = managerFixture(setup);
    expect(await f.ask()).toEqual({ status: "unavailable", reason, tracker: reason === "manager_not_set" ? f.tracker : null });
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each([
    ["manager_archived", "an archived session", { archivedAt: 1 }],
    ["manager_deleted", "a deleted session", { deletedAt: 1 }],
    ["manager_deleted", "a missing session", Object.assign(new Error("Missing session"), { code: "thread_not_found" })],
    ["manager_other_project", "a session of another project", { projectId: "proj_other" }],
    ["manager_other_project", "a stopping session of another project", { projectId: "proj_other", status: "stopping" }],
    ["manager_unverified", "a failed read", new Error("Timed out")],
    ["manager_unverified", "another thread", { id: "thr_other" }],
  ] as const)("answers %s for %s", async (reason, _case, result) => {
    const f = managerFixture();
    f.read.mockImplementation(async () => {
      if (result instanceof Error) throw result;
      return f.thread(MANAGER, result);
    });
    expect(await f.ask()).toEqual({ status: "unavailable", reason, tracker: f.tracker });
  });

  it.each([
    ["stopping", { status: "stopping" }],
    ["side-chat", { originKind: "fork", originPluginId: "side-chat", visibility: "hidden" }],
  ] as const)("keeps the seat of a %s session of the project", async (_case, fields) => {
    const f = managerFixture();
    f.read.mockImplementation(async () => f.thread(MANAGER, fields));
    expect(await f.ask()).toMatchObject({ status: "assigned", manager: { threadId: MANAGER } });
  });

  it("follows the owner's change of manager", async () => {
    const f = managerFixture();
    await f.setManager("thr_successor");
    expect(await f.ask()).toMatchObject({ status: "assigned", manager: { threadId: "thr_successor" } });
    await f.setManager(null);
    expect(await f.ask()).toMatchObject({ status: "unavailable", reason: "manager_not_set" });
  });

  it.each(["another manager is assigned", "the tracker is relinked"] as const)("does not name the old manager when %s during the read", async (change) => {
    const f = managerFixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.read.mockImplementation(async ({ threadId }) => { await gate; return f.thread(threadId); });
    const pending = f.ask();
    await vi.waitFor(() => expect(f.read).toHaveBeenCalled());
    if (change === "another manager is assigned") await f.setManager("thr_successor");
    else f.store.tasks.updateProject(f.tracker!.id, { linkedBbProjectId: "proj_relinked" });
    release();
    expect(await pending).toEqual({ status: "unavailable", reason: "manager_unverified", tracker: f.tracker });
  });

  it("rejects an unknown field and a malformed id", async () => {
    const f = managerFixture();
    await expect(f.ask({ bbProjectId: BB_PROJECT, extra: true })).rejects.toThrow();
    await expect(f.ask({ bbProjectId: "example" })).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
  });
});
