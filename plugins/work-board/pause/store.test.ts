import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { endPauses, startManualPause, startSignalPause } from "./store";

const pausesOf = async (harness: ReturnType<typeof createFakePluginHost>["harness"], taskId: string) =>
  ((await harness.callRpc("listPauses", { taskId })) as { pauses: Array<{ id: string; source: string; signal: string; threadId: string | null; reason: string; startedAt: string; until: string | null }> }).pauses;
const pauseLogOf = async (harness: ReturnType<typeof createFakePluginHost>["harness"], taskId?: string) =>
  ((await harness.callRpc("listPauseLog", { ...(taskId ? { taskId } : {}), limit: 50 })) as { entries: Array<Record<string, unknown>> }).entries;

it("logs a manual pause and ends it atomically on a status change", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const db = bb.storage.database();
  startManualPause(db, task.id, "Waiting", 60_000, "thr_example");
  expect(store.tasks.staleStatusFlags([task.id]).has(task.id)).toBe(false);
  expect(() => db.prepare("UPDATE tasks SET status='todo' WHERE id=?").run(task.id)).toThrow();
  store.tasks.updateTask(task.id, { status: "todo" });
  expect((await pauseLogOf(harness, task.id)).reverse().map((entry) => ({ event: entry.event, end_reason: entry.end_reason }))).toEqual([
    { event: "start", end_reason: null }, { event: "end", end_reason: "status_change" },
  ]);
  expect(await pausesOf(harness, task.id)).toHaveLength(0);
  expect(db.transaction(() => endPauses(db, task.id, "resume", "owner"))()).toBe(0);
  await harness.dispose();
});

it("exposes pause, show, history and resume through the CLI", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const { registerTasksApi } = await import("../api");
  const { registerTasksCli } = await import("../cli");
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const paused = await harness.runCli(["pause", task.key, "--reason", "Waiting", "--for", "1h"]);
  expect(paused.exitCode, paused.stderr).toBe(0);
  const show = await harness.runCli(["show", task.key, "--json"]);
  expect(show.exitCode, show.stderr).toBe(0);
  expect(JSON.parse(show.stdout).pauses).toHaveLength(1);
  const log = await harness.runCli(["pause", "log", task.key, "--json"]);
  expect(log.exitCode, log.stderr).toBe(0);
  expect(JSON.parse(log.stdout).entries).toHaveLength(1);
  for (const bad of ["0m", "59s", "1w", "-1h"]) expect((await harness.runCli(["pause", task.key, "--reason", "Waiting", "--for", bad])).exitCode, bad).not.toBe(0);
  const long = await harness.runCli(["pause", task.key, "--reason", "Waiting", "--for", "3d", "--json"]);
  expect(long.exitCode, long.stderr).toBe(0);
  expect(Date.parse(JSON.parse(long.stdout).until) - Date.now()).toBeGreaterThan(2.99 * 86_400_000);
  const rpc = await harness.callRpc("pauseTask", { taskId: task.id, reason: "Waiting", durationMs: 3 * 86_400_000, actor: "owner" }) as { until: string };
  expect(Date.parse(rpc.until) - Date.now()).toBeGreaterThan(2.99 * 86_400_000);
  const resume = await harness.runCli(["resume", task.key]);
  expect(resume.exitCode, resume.stderr).toBe(0);
  expect((await harness.runCli(["resume", task.key])).stdout).toContain("not paused");
  await harness.dispose();
});

it("ends a pause on a new linked executor or an agent takeover, but not on an owner comment", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const db = bb.storage.database();
  startManualPause(db, task.id, "Waiting", 60_000, "thr_example");
  store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Owner", body: "Note" });
  expect(await pausesOf(harness, task.id)).toHaveLength(1);
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_other", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  expect((await pauseLogOf(harness, task.id)).find((entry) => entry.event === "end")).toMatchObject({ end_reason: "takeover" });
  startManualPause(db, task.id, "Waiting", 60_000, "thr_example");
  // A turn start alone ends nothing: only real input admitted by the dispatch gate does.
  store.tasks.updateTaskThreadStatus(store.tasks.listTaskThreads(task.id)[0]!.id, "working");
  expect(await pausesOf(harness, task.id)).toHaveLength(1);
  store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Agent", threadId: "thr_new", body: "Taking over" });
  expect((await pauseLogOf(harness, task.id)).find((entry) => entry.event === "end")).toMatchObject({ end_reason: "takeover" });
  startManualPause(db, task.id, "Waiting", 60_000, "thr_example");
  store.tasks.updateTask(task.id, { title: "Taken over", closerThreadId: "thr_new" });
  expect((await pauseLogOf(harness, task.id)).find((entry) => entry.event === "end")).toMatchObject({ end_reason: "takeover" });
  await harness.dispose();
});

it("ends a pause when the board moves a task", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const db = bb.storage.database();
  startManualPause(db, task.id, "Waiting", 60_000, "thr_example");
  store.tasks.updatePosition(task.id, { status: "todo" });
  expect((await pauseLogOf(harness, task.id)).find((entry) => entry.event === "end")).toMatchObject({ end_reason: "status_change", thread_id: "owner" });
  await harness.dispose();
});

it("validates, replaces and expires manual pauses", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const closed = store.tasks.createTask({ projectId: project.id, title: "Closed", status: "done" });
  const db = bb.storage.database();
  expect(() => startManualPause(db, task.id, "Waiting", 59_000, "owner")).toThrow(/at least 1 minute/);
  expect(() => startManualPause(db, task.id, "Waiting", 1e18, "owner")).toThrow(/before the year 10000/);
  expect(startManualPause(db, task.id, "Long", 3 * 86400_000, "owner").until).toBeTruthy();
  expect(Date.parse((await pausesOf(harness, task.id))[0]!.until!) - Date.now()).toBeGreaterThan(2.9 * 86400_000);
  expect(() => startManualPause(db, closed.id, "Waiting", 60_000, "owner")).toThrow(/closed/);
  startManualPause(db, task.id, "First", 60_000, "owner");
  startManualPause(db, task.id, "Second", 60_000, "owner");
  expect((await pauseLogOf(harness, task.id)).find((entry) => entry.event === "end")).toMatchObject({ end_reason: "replaced" });
  db.prepare("UPDATE task_pauses SET until='2000-01-01T00:00:00.000Z'").run();
  const { sweepPauseSignals } = await import("./signals");
  await sweepPauseSignals(bb);
  expect((await pauseLogOf(harness, task.id)).find((entry) => entry.event === "end")).toMatchObject({ end_reason: "expired" });
  expect(store.tasks.staleStatusFlags([task.id]).get(task.id)).toContain("no_active_thread");
  await harness.dispose();
});

it("replacing manual and background pauses leaves held pauses, and resume leaves them too", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const db = bb.storage.database();
  const { startSignalPause } = await import("./store");
  startManualPause(db, task.id, "Waiting", 3600000, "owner");
  startSignalPause(db, task.id, "background", "thr_example", "Running", true);
  startSignalPause(db, task.id, "held", "system", "Waiting", true);
  startManualPause(db, task.id, "Waiting", 7200000, "owner");
  const ended = (await pauseLogOf(harness, task.id)).filter((entry) => entry.event === "end").map((entry) => ({ signal: entry.signal, end_reason: entry.end_reason })).sort((a, b) => String(a.signal).localeCompare(String(b.signal)));
  expect(ended).toEqual([{ signal: "background", end_reason: "replaced" }, { signal: "manual", end_reason: "replaced" }]);
  expect((await pausesOf(harness, task.id)).map((pause) => pause.signal).sort()).toEqual(["held", "manual"]);
  db.transaction(() => endPauses(db, task.id, "resume", "owner"))();
  expect((await pausesOf(harness, task.id)).map((pause) => pause.signal)).toEqual(["held"]);
  await harness.dispose();
});

it("expires a pause past its deadline before setting a new one, and counts the gap from the deadline", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const db = bb.storage.database();
  for (const [gap, inherits] of [[10 * 60_000, false], [3 * 60_000, true]] as const) {
    const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
    const old = startManualPause(db, task.id, "Waiting", 60_000, "thr_example");
    const deadline = new Date(Date.now() - gap).toISOString(), began = new Date(Date.now() - gap - 60_000).toISOString();
    // Past its deadline, and the sweep has not ended it yet.
    db.prepare("UPDATE task_pauses SET started_at=?, coverage_started_at=?, until=? WHERE id=?").run(began, began, deadline, old.id);
    const fresh = startManualPause(db, task.id, "Again", 3600_000, "thr_example");
    expect((await pauseLogOf(harness, task.id)).filter((entry) => entry.event === "end").map((entry) => ({ end_reason: entry.end_reason, until: entry.until }))).toEqual([{ end_reason: "expired", until: deadline }]);
    expect(db.prepare("SELECT pause_id,state,setter,reason FROM pause_expiry_notices WHERE task_id=?").all(task.id)).toEqual([{ pause_id: old.id, state: "pending", setter: "thr_example", reason: "Waiting" }]);
    const expectedCoverage = inherits ? began : fresh.started_at;
    expect(fresh.coverage_started_at).toBe(expectedCoverage);
    // Verify persisted coverage_started_at in pause_log (start row) and task_pauses (propagated to end row on resume).
    const startEntries = (await pauseLogOf(harness, task.id)).filter((entry) => entry.event === "start");
    expect(startEntries[0]?.coverage_started_at).toBe(expectedCoverage);
    db.transaction(() => endPauses(db, task.id, "resume", "thr_example"))();
    const resumeEntry = (await pauseLogOf(harness, task.id)).find((entry) => entry.event === "end" && entry.end_reason === "resume");
    expect(resumeEntry?.coverage_started_at).toBe(expectedCoverage);
  }
  // Extending a running pause is still a replacement, with no notice.
  const running = store.tasks.createTask({ projectId: project.id, title: "Running", status: "in_progress" });
  startManualPause(db, running.id, "Waiting", 3600_000, "thr_example");
  startManualPause(db, running.id, "Longer", 7200_000, "thr_example");
  expect(db.prepare("SELECT count(*) AS n FROM pause_expiry_notices WHERE task_id=?").get(running.id)).toEqual({ n: 0 });
  await harness.dispose();
});

it("rejects an end in the year 10000 and keeps one in 9999 from expiring at once", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const db = bb.storage.database();
  expect(() => startManualPause(db, task.id, "Waiting", Date.UTC(10000, 0, 1) - Date.now() + 1000, "thr_example")).toThrow(/before the year 10000/);
  expect(await pausesOf(harness, task.id)).toHaveLength(0);
  const row = startManualPause(db, task.id, "Waiting", Date.UTC(9999, 11, 31) - Date.now(), "thr_example");
  expect(row.until).toMatch(/^9999-12-31T/);
  const { sweepPauseSignals } = await import("./signals");
  await sweepPauseSignals(bb);
  expect(await pausesOf(harness, task.id)).toHaveLength(1);
  expect(db.prepare("SELECT count(*) AS n FROM pause_expiry_notices").get()).toEqual({ n: 0 });
  await harness.dispose();
});

it("traces automatic pauses in the log only, and keeps the comments of a manual pause", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example", status: "in_progress" });
  const db = bb.storage.database();
  const systemComments = () => store.tasks.listComments(task.id).filter(comment => comment.kind === "system").map(comment => comment.body);
  for (let turn = 0; turn < 3; turn++) {
    startSignalPause(db, task.id, "background", "thr_example", "background work in thr_example", true);
    // The pause itself is unchanged: one applied background pause with its deadline, and the card reads as paused.
    expect(await pausesOf(harness, task.id)).toMatchObject([{ source: "auto", signal: "background", threadId: "thr_example", reason: "background work in thr_example", until: expect.any(String) }]);
    expect(db.transaction(() => endPauses(db, task.id, "turn_started", "thr_example"))()).toBe(1);
  }
  startSignalPause(db, task.id, "owner_question", "thr_example", "owner question", true);
  expect(db.transaction(() => endPauses(db, task.id, "signal_cleared", "system", { signal: "owner_question" }))()).toBe(1);
  expect(await pausesOf(harness, task.id)).toHaveLength(0);
  expect(systemComments().filter(body => /^(Paused automatically|Resumed)/.test(body))).toEqual([]);
  const log = await pauseLogOf(harness, task.id);
  expect(log).toHaveLength(8);
  expect(log[0]).toMatchObject({ event: "end", source: "auto", signal: "owner_question", end_reason: "signal_cleared", thread_id: "system", applied: 1, detail: "owner question" });
  startManualPause(db, task.id, "Waiting", 60_000, "thr_example");
  db.transaction(() => endPauses(db, task.id, "resume", "owner"))();
  expect(systemComments()).toEqual([expect.stringMatching(/^Paused by thr_example: Waiting, until /), "Resumed: resume by owner (pause: Waiting)"]);
  await harness.dispose();
});

it("takes the report off a card when the project's manager pauses it, and keeps it under an automatic pause", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  const { registerTasksCli } = await import("../cli");
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const db = bb.storage.database();
  db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, 'thr_manager', ?, NULL)").run(project.id, new Date().toISOString());
  // A report the manager receives is the kind a card shows.
  db.prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?,'blocked','manager')").run(project.id);
  const reported = (title: string) => {
    const task = store.tasks.createTask({ projectId: project.id, title, status: "in_progress" });
    db.prepare("UPDATE tasks SET progress_note='Waits for a release', progress_kind='blocked', pending_report_id='report' WHERE id=?").run(task.id);
    return task;
  };
  const [manual, claimed, automatic] = [reported("Manual"), reported("Claimed"), reported("Automatic")];
  const meta = async (taskId: string) => ((await harness.callRpc("listTaskCardMeta", { taskIds: [taskId] })) as { metadata: Array<{ report?: { kind: string }; pauses: Array<{ signal: string }> }> }).metadata[0]!;
  expect((await meta(manual.id)).report?.kind).toBe("blocked");
  const paused = await harness.runCli(["pause", manual.key, "--reason", "Waits for a release", "--for", "1h"], { threadId: "thr_manager" });
  expect(paused.exitCode, paused.stderr).toBe(0);
  // The RPC's actor is only a claim: the pause stands and the report stays.
  await harness.callRpc("pauseTask", { taskId: claimed.id, reason: "Waits for a release", durationMs: 60_000, actor: "thr_manager" });
  startSignalPause(db, automatic.id, "background", "thr_example", "Running", true);
  expect((await meta(manual.id)).report).toBeUndefined();
  expect((await meta(manual.id)).pauses.map((pause) => pause.signal)).toEqual(["manual"]);
  expect(store.tasks.getTask(manual.id)!.progressNote).toBe("Waits for a release");
  expect((await meta(claimed.id)).pauses.map((pause) => pause.signal)).toEqual(["manual"]);
  expect((await meta(claimed.id)).report?.kind).toBe("blocked");
  expect((await meta(automatic.id)).report?.kind).toBe("blocked");
  await harness.dispose();
});
