import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { pauseReason } from "./reason";
import { setPauseMode } from "./store";
import { sweepPauseSignals } from "./signals";

it("pauses an idle background run and resumes when it ends", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_example", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  const db = bb.storage.database();
  setPauseMode(db, project.id, "on");
  let count = 1;
  harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: "thr_example", status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: count, activePlanModeCount: 0, activeWorkflowCount: 0 } }]);
  await sweepPauseSignals(bb);
  expect(store.tasks.staleStatusFlags([task.id]).has(task.id)).toBe(false);
  const startLog = (await harness.callRpc("listPauseLog", { taskId: task.id, limit: 10 }) as { entries: Record<string, unknown>[] }).entries;
  expect(startLog[0]).toMatchObject({ event: "start", signal: "background", applied: 1 });
  count = 0;
  await sweepPauseSignals(bb);
  expect(store.tasks.staleStatusFlags([task.id]).get(task.id)).toEqual(["no_active_thread"]);
  const endLog = (await harness.callRpc("listPauseLog", { taskId: task.id, limit: 10 }) as { entries: Record<string, unknown>[] }).entries;
  expect(endLog.find((entry) => entry.event === "end")).toMatchObject({ end_reason: "signal_cleared" });
  await harness.dispose();
});

it("keeps a resumed background run latched until its counts clear", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_example", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  const db = bb.storage.database();
  setPauseMode(db, project.id, "on");
  let count = 1;
  harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: "thr_example", status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: count, activePlanModeCount: 0, activeWorkflowCount: 0 } }]);
  await sweepPauseSignals(bb);
  const { endPauses } = await import("./store");
  db.transaction(() => endPauses(db, task.id, "resume", "owner"))();
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(0);
  count = 0;
  await sweepPauseSignals(bb);
  count = 1;
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(1);
  setPauseMode(db, project.id, "off");
  expect(db.prepare("SELECT count(*) AS n FROM pause_latches").get()).toEqual({ n: 0 });
  const ends = (await harness.callRpc("listPauseLog", { taskId: task.id, limit: 10 }) as { entries: Record<string, unknown>[] }).entries.filter((entry) => entry.event === "end");
  expect(ends[0]).toMatchObject({ end_reason: "mode_change" });
  await harness.dispose();
});

it("reads a stored ab as on, applies the signal pause and preserves state on a failed read", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_example", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  const db = bb.storage.database();
  db.prepare("INSERT INTO pause_modes(project_id,mode,changed_at) VALUES (?, 'ab', ?)").run(project.id, new Date().toISOString());
  harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: "thr_example", status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 1, activePlanModeCount: 0, activeWorkflowCount: 0 } } as never]);
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: { signal: string }[] }).pauses).toMatchObject([{ signal: "background" }]);
  harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: { signal: string }[] }).pauses).toMatchObject([{ signal: "background" }]);
  await harness.dispose();
});

it("holds a turn-start latch until a real idle event and a mode change clears it", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const { registerLifecycle } = await import("../lifecycle");
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const link = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_example", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  const db = bb.storage.database();
  setPauseMode(db, project.id, "on");
  harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: "thr_example", status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 1, activePlanModeCount: 0, activeWorkflowCount: 0 } }]);
  await sweepPauseSignals(bb);
  registerDispatchGate(bb);
  let requests: unknown[] = [];
  harness.sdk.stub("threads.events.list", async () => requests as never);
  await harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: { id: "thr_example" }, attempt: "start-turn", input: { text: "continue" } }));
  // The host starts that turn.
  requests = [{ seq: 1, type: "client/turn/requested", data: { input: [{ type: "text", text: "continue" }], senderThreadId: null } }];
  await harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_example", status: "active" }) });
  store.tasks.updateTaskThreadStatus(link.id, "working");
  store.tasks.updateTaskThreadStatus(link.id, "idle");
  await sweepPauseSignals(bb);
  expect(db.prepare("SELECT release_on FROM pause_latches").get()).toEqual({ release_on: "idle" });
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(0);
  await registerLifecycle(bb, store);
  await harness.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_example", status: "idle" }), lastAssistantText: null });
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(1);
  setPauseMode(db, project.id, "off");
  expect(db.prepare("SELECT count(*) AS n FROM pause_latches").get()).toEqual({ n: 0 });
  await harness.dispose();
});

it("does not recreate a pause after the mode changes during an SDK read", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_example", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  const db = bb.storage.database();
  setPauseMode(db, project.id, "on");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  harness.sdk.stub("threads.list", async () => { await gate; return [{ ...makeThreadResponse({ id: "thr_example", status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 1, activePlanModeCount: 0, activeWorkflowCount: 0 } }]; });
  const sweep = sweepPauseSignals(bb);
  setPauseMode(db, project.id, "off");
  release();
  await sweep;
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(0);
  await harness.dispose();
});

it("keeps independent background episodes for two threads", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  for (const id of ["thr_a", "thr_b"]) store.tasks.upsertTaskThread({ taskId: task.id, threadId: id, title: "Worker", presetName: "Agent", liveStatus: "idle" });
  const db = bb.storage.database();
  setPauseMode(db, project.id, "on");
  let first = 1;
  harness.sdk.stub("threads.list", async () => ["thr_a", "thr_b"].map(id => ({ ...makeThreadResponse({ id, status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: id === "thr_a" ? first : 1, activePlanModeCount: 0, activeWorkflowCount: 0 } })));
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: { signal: string }[] }).pauses.filter((p) => p.signal === "background")).toHaveLength(2);
  first = 0;
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: { signal: string; threadId: string | null }[] }).pauses.filter((p) => p.signal === "background").map((p) => p.threadId)).toEqual(["thr_b"]);
  expect(store.tasks.staleStatusFlags([task.id]).has(task.id)).toBe(false);
  await harness.dispose();
});

it("records and clears predecessor and owner-question waits", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const { registerTasksApi } = await import("../api");
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const blocker = store.tasks.createTask({ projectId: project.id, title: "Blocker", status: "todo" });
  const db = bb.storage.database();
  db.prepare("INSERT INTO task_dependencies(task_id,blocking_task_id) VALUES (?,?)").run(task.id, blocker.id);
  await harness.callRpc("createQuestion", { taskId: task.id, kind: "check", prompt: "Ready?" });
  setPauseMode(db, project.id, "on");
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: { signal: string }[] }).pauses.map((p) => p.signal).sort()).toEqual(["held", "owner_question"]);
  store.tasks.updateTask(blocker.id, { status: "done" });
  db.prepare("DELETE FROM task_questions WHERE task_id=?").run(task.id);
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(0);
  await harness.dispose();
});

it("ignores a held check when it records owner-question waits", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const { registerTasksApi } = await import("../api");
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const db = bb.storage.database();
  const ask = async (prompt: string) => ((await harness.callRpc("createQuestion", { taskId: task.id, kind: "check", prompt })) as { question: { id: string; options: { id: string }[] } }).question;
  const first = await ask("First?");
  await ask("Second?");
  setPauseMode(db, project.id, "on");
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: { signal: string }[] }).pauses.map((p) => p.signal)).toEqual(["owner_question"]);
  // The first check fails: the second is held, and nobody waits on the owner any more.
  await harness.callRpc("answerQuestion", { questionId: first.id, revision: 1, selectedOptionIds: [], answerText: "broken", authorName: "Owner" });
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(0);
  const endEntries = (await harness.callRpc("listPauseLog", { taskId: task.id, limit: 10 }) as { entries: Record<string, unknown>[] }).entries;
  expect(endEntries.find((entry) => entry.signal === "owner_question" && entry.event === "end")).toMatchObject({ end_reason: "signal_cleared", thread_id: "system" });
  await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(0);
  await harness.dispose();
});

it("ends the owner-question pause in the last answer transaction", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const { registerTasksApi } = await import("../api");
  const store = createStore(bb); registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const { question } = await harness.callRpc("createQuestion", { taskId: task.id, kind: "check", prompt: "Ready?" }) as { question: { id: string } };
  const db = bb.storage.database(); setPauseMode(db, project.id, "on"); await sweepPauseSignals(bb);
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: { signal: string }[] }).pauses.map((p) => p.signal)).toEqual(["owner_question"]);
  await harness.callRpc("answerQuestion", { questionId: question.id, revision: 1, selectedOptionIds: [], answerText: "Yes", authorName: "Owner" });
  expect((await harness.callRpc("listPauses", { taskId: task.id }) as { pauses: unknown[] }).pauses).toHaveLength(0);
  const logEntries = (await harness.callRpc("listPauseLog", { taskId: task.id, limit: 10 }) as { entries: Record<string, unknown>[] }).entries;
  expect(logEntries.find((entry) => entry.event === "end")).toMatchObject({ end_reason: "signal_cleared", thread_id: "system" });
  await harness.dispose();
});

it("reads its own question pause as an Oracle wait or an owner wait", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const db = bb.storage.database();
  setPauseMode(db, project.id, "on");
  harness.sdk.stub("threads.list", async () => []);
  const [oracle, owner] = ["oracle", "owner"].map((holder) => {
    const task = store.tasks.createTask({ projectId: project.id, title: holder, status: "in_progress" });
    const id = `q_${holder}`;
    db.prepare("INSERT INTO task_questions(id,task_id,payload) VALUES (?,?,?)").run(id, task.id, JSON.stringify({ id, taskId: task.id, kind: "decision", state: "open", revision: 1, createdAt: new Date().toISOString() }));
    if (holder === "oracle") db.prepare("INSERT INTO oracle_routes(question_id,task_id,tracker_id,bb_project_id,thread_id,generation,revision,state,updated_at) VALUES (?,?,?,'proj_example','thr_oracle',1,1,'pending','t')").run(id, task.id, project.id);
    return task;
  });
  await sweepPauseSignals(bb);
  const reasons = (taskId: string) => db.prepare<[string], { signal: string; reason: string }>("SELECT signal, reason FROM task_pauses WHERE task_id=?").all(taskId).map((row) => pauseReason(row.signal, row.reason));
  expect(reasons(oracle!.id)).toEqual(["other"]);
  expect(reasons(owner!.id)).toEqual(["owner_question"]);
  await harness.dispose();
});
