import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from ".";
import { tasksRpcContract } from "../shared/contract";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.dispose())); });

const SIZES = [10, 100, 500];
const BODY = "d".repeat(4096);
const NOTE = "n".repeat(1024);

/** A host that counts what one call asks SQLite for: statement runs, rows handed to JS and the bytes of card texts in them. */
function setup() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const { bb, harness } = host;
  const reads = { sql: 0, rows: 0, textBytes: 0, statements: [] as string[] };
  const db = bb.storage.database();
  const prepare = db.prepare.bind(db);
  // Installed before the store prepares its statements.
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    const take = (row: unknown) => {
      if (row === undefined) return;
      reads.rows += 1;
      const { description, progress_note, progressNote } = row as Record<string, unknown>;
      for (const text of [description, progress_note, progressNote]) if (typeof text === "string") reads.textBytes += Buffer.byteLength(text, "utf8");
    };
    const count = () => { reads.sql += 1; reads.statements.push(sql.replace(/\s+/g, " ").trim()); };
    const all = statement.all.bind(statement);
    const get = statement.get.bind(statement);
    const run = statement.run.bind(statement);
    statement.all = ((...args: unknown[]) => { count(); const rows = all(...(args as [])); rows.forEach(take); return rows; }) as typeof statement.all;
    statement.get = ((...args: unknown[]) => { count(); const row = get(...(args as [])); take(row); return row; }) as typeof statement.get;
    statement.run = ((...args: unknown[]) => { count(); return run(...(args as [])); }) as typeof statement.run;
    return statement;
  }) as typeof db.prepare;
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = (prefix: string) => store.tasks.createProject({ name: `Example ${prefix}`, prefix, color: "blue" });
  const cards = (projectId: string, size: number, input: { description?: string; progressNote?: string; status?: string } = {}) => Array.from({ length: size }, (_, index) => {
    const task = store.tasks.createTask({ projectId, title: `Card ${index}`, description: input.description ?? "", ...(input.status ? { status: input.status } : {}) });
    if (input.progressNote) store.tasks.updateTask(task.id, { progressNote: input.progressNote });
    return task;
  });
  const call = async (method: string, input: unknown) => {
    Object.assign(reads, { sql: 0, rows: 0, textBytes: 0, statements: [] });
    const started = performance.now();
    const result = await harness.callRpc(method, input);
    return { result, ms: performance.now() - started, sql: reads.sql, rows: reads.rows, textBytes: reads.textBytes, statements: reads.statements };
  };
  const meta = async (taskIds: string[], skipStaleStatusFlags = true) => {
    const measured = await call("listTaskCardMeta", { taskIds, skipStaleStatusFlags });
    return { ...measured, metadata: tasksRpcContract.listTaskCardMeta.output.parse(measured.result).metadata };
  };
  return { bb, harness, store, project, cards, call, meta };
}

const ask = (bb: ReturnType<typeof setup>["bb"], taskId: string, questionId = `q_${taskId}`) => {
  bb.storage.database().prepare("INSERT INTO task_questions (id, task_id, payload) VALUES (?, ?, ?)").run(questionId, taskId, JSON.stringify({ revision: 1, selectedOptionIds: [], answerText: "" }));
};
const projectById = (statements: string[]) => statements.filter((sql) => /^SELECT \* FROM projects WHERE id = \?$/i.test(sql)).length;
const activityReads = (statements: string[]) => statements.filter((sql) => sql.startsWith("SELECT t.id, t.project_id, t.status, t.progress_kind")).length;
// Written past the suite's console filter, which hides the output of passing tests.
const report = (part: string, size: number, values: Record<string, number>) => {
  const metrics = Object.entries(values).map(([key, value]) => `${key}=${Math.round(value * 100) / 100}`);
  process.stdout.write(`[board-reads] ${part} cards=${size} ${metrics.join(" ")}\n`);
};

describe("one board load reads each thing once", () => {
  it("card metadata: the query count does not grow with the cards of a project", async () => {
    const measured = [];
    for (const size of SIZES) {
      const { project, cards, meta } = setup();
      const ids = cards(project("EXA").id, size).map((task) => task.id);
      const run = await meta(ids);
      expect(run.metadata).toHaveLength(size);
      report("card-meta", size, { sql: run.sql, projectById: projectById(run.statements), activityReads: activityReads(run.statements) });
      measured.push(run);
    }
    expect(measured.map((run) => projectById(run.statements))).toEqual([1, 1, 1]);
    expect(measured.map((run) => activityReads(run.statements))).toEqual([1, 1, 1]);
    expect(new Set(measured.map((run) => run.sql)).size).toBe(1);
  });

  it("card metadata with stale flags and reports: still independent of the number of cards", async () => {
    const measured = [];
    for (const size of SIZES) {
      const { bb, project, cards, meta } = setup();
      const ids = cards(project("EXA").id, size, { status: "in_progress" }).map((task) => task.id);
      bb.storage.database().prepare("UPDATE tasks SET progress_kind='blocker', pending_report_id='report_example'").run();
      bb.storage.database().prepare("INSERT INTO report_type_routes (project_id, kind, route) SELECT id, 'blocker', 'manager' FROM projects").run();
      const run = await meta(ids, false);
      expect(run.metadata.every((row) => row.report?.kind === "blocker")).toBe(true);
      report("card-meta-board", size, { sql: run.sql, projectById: projectById(run.statements) });
      measured.push(run);
    }
    expect(measured.map((run) => projectById(run.statements))).toEqual([1, 1, 1]);
    expect(new Set(measured.map((run) => run.sql)).size).toBe(1);
  });

  it("omitBodies pages take no card text out of SQLite", async () => {
    const measured = [];
    for (const size of SIZES) {
      const { project, cards, call } = setup();
      const projectId = project("EXA").id;
      cards(projectId, size, { description: BODY, progressNote: NOTE });
      const run = await call("listTasks", { projectId, archive: "active", omitBodies: true, limit: 500 });
      expect(tasksRpcContract.listTasks.output.parse(run.result).tasks).toHaveLength(size);
      report("list-omit-bodies", size, { textBytes: run.textBytes, sql: run.sql });
      measured.push(run);
    }
    expect(measured.map((run) => run.textBytes)).toEqual([0, 0, 0]);
    expect(new Set(measured.map((run) => run.sql)).size).toBe(1);
  });

  it("resolving card keys costs the same for 10 and 500 keys and reads no card text", async () => {
    const measured = [];
    for (const size of SIZES) {
      const { project, cards, call } = setup();
      const keys = cards(project("EXA").id, size, { description: BODY, progressNote: NOTE }).map((task) => task.key);
      const run = await call("resolveTaskKeys", { keys });
      expect(tasksRpcContract.resolveTaskKeys.output.parse(run.result).tasks).toHaveLength(size);
      report("resolve-keys", size, { sql: run.sql, textBytes: run.textBytes });
      measured.push(run);
    }
    expect(measured.map((run) => run.textBytes)).toEqual([0, 0, 0]);
    expect(new Set(measured.map((run) => run.sql)).size).toBe(1);
  });

  it("the navigation badge takes one counted row out of SQLite", async () => {
    const measured = [];
    for (const size of SIZES) {
      const { bb, project, cards, call } = setup();
      const waiting = cards(project("EXA").id, size).filter((_, index) => index % 2 === 0);
      for (const task of waiting) ask(bb, task.id);
      // A revision from before 0.279.0 also counts open cards by default; switched off, every revision counts the same thing.
      await call("globalSettings.set", { values: { badgeOpen: false } }).catch(() => undefined);
      const runs = [];
      for (let index = 0; index < 51; index++) runs.push(await call("navigationBadge", null));
      const run = runs[0]!;
      const { count } = run.result as { count: number };
      report("badge", size, { count, rows: run.rows, sql: run.sql, medianMs: runs.map((each) => each.ms).sort((a, b) => a - b)[25]! });
      expect(count).toBe(size / 2);
      measured.push(run);
    }
    expect(measured.map((run) => run.rows)).toEqual([1, 1, 1]);
  });
});

describe("card metadata stays current across projects and requests", () => {
  const worker = (status: "active" | "idle") => (threadId: string) => ({ ...makeThreadResponse({ id: threadId, status, projectId: "proj_example" }), runtime: { displayStatus: status, hostReconnectGraceExpiresAt: null } });

  it("applies each project's own closing rules, sessions and pauses, and sees a status change on the next call", async () => {
    const { bb, harness, store, project, meta } = setup();
    const own = project("OWN");
    const plain = project("PLN");
    store.tasks.updateProject(own.id, {
      statuses: [...store.tasks.getProject(own.id)!.statuses!, { id: "shipped", name: "Shipped", color: "slategray", icon: "flag" }],
      workflowPolicy: { closedStatuses: ["shipped", "done", "canceled"] } as never,
    });
    const shipped = store.tasks.createTask({ projectId: own.id, title: "Shipped", status: "shipped" });
    const paused = store.tasks.createTask({ projectId: plain.id, title: "Paused", status: "in_progress" });
    const busy = store.tasks.createTask({ projectId: plain.id, title: "Busy", status: "in_progress" });
    const idle = store.tasks.createTask({ projectId: plain.id, title: "Idle", status: "in_progress" });
    for (const [task, threadId] of [[busy, "thr_busy"], [idle, "thr_idle"]] as const) store.tasks.upsertTaskThread({ taskId: task.id, threadId, title: "Worker", presetName: "Attached", liveStatus: "working" });
    for (const task of [shipped, paused]) bb.storage.database().prepare("INSERT INTO task_pauses (id, task_id, source, signal, thread_id, reason, started_at, applied) VALUES (?, ?, 'manual', 'manual', 'thr_example', 'Later', ?, 1)")
      .run(`pause_${task.id}`, task.id, new Date().toISOString());
    harness.sdk.stub("threads.list", async (args?: { threadIds?: readonly string[] }) => (args?.threadIds ?? []).map((id) => worker(id === "thr_busy" ? "active" : "idle")(id)));
    harness.sdk.stub("threads.events.list", async () => []);
    harness.sdk.stub("threads.interactions.list", async () => []);
    const ids = [shipped.id, paused.id, busy.id, idle.id];
    const states = async () => {
      const run = await meta(ids);
      return { run, states: run.metadata.map((row) => row.activity?.state) };
    };
    // A closed card is not paused: "shipped" closes only in the project that says so.
    const first = await states();
    expect(projectById(first.run.statements)).toBe(2);
    expect(first.states).toEqual([null, "paused", "working", "attached"]);
    // Nothing outlives a call: a status change and a new closing rule show at once, with no reset by the user.
    store.tasks.updateTask(paused.id, { status: "done" });
    store.tasks.updateProject(own.id, { workflowPolicy: { closedStatuses: ["done", "canceled"] } as never });
    const second = await states();
    expect(second.states).toEqual(["paused", null, "working", "attached"]);
  });
});

describe("omitBodies keeps the selection of a full read", () => {
  it("has the same order, description search, labels, stale flags and cursor continuation", async () => {
    const { project, store, call } = setup();
    const projectId = project("EXA").id;
    const label = store.tasks.createLabel({ projectId, name: "api", color: "blue" });
    for (let index = 0; index < 6; index++) {
      const task = store.tasks.createTask({ projectId, title: `Card ${index}`, description: index === 3 ? "nothing" : `needle ${index}`, status: "in_progress" });
      store.tasks.addTaskLabel(task.id, label.id);
      store.tasks.updateTask(task.id, { progressNote: `Note ${index}` });
    }
    const list = async (input: Record<string, unknown>) => {
      const run = await call("listTasks", { projectId, search: "needle", sort: "newest", allowStaleCursor: true, limit: 2, ...input });
      return { ...tasksRpcContract.listTasks.output.parse(run.result), textBytes: run.textBytes };
    };
    const strip = (tasks: { description: string; progressNote: string | null }[]) => tasks.map(({ description: _d, progressNote: _p, ...rest }) => rest);
    /** The same page read in both modes, each from its own cursor. */
    const pages = async (cursors: { full?: string; light?: string }) => {
      const full = await list(cursors.full ? { cursor: cursors.full } : {});
      const light = await list({ omitBodies: true, ...(cursors.light ? { cursor: cursors.light } : {}) });
      expect(full.tasks.every((task) => task.description.startsWith("needle") && task.progressNote !== null)).toBe(true);
      expect(light.tasks.every((task) => task.description === "" && task.progressNote === null)).toBe(true);
      expect(light.textBytes).toBe(0);
      expect(strip(light.tasks)).toEqual(strip(full.tasks));
      expect(light.staleStatusFlags).toEqual(full.staleStatusFlags);
      expect(light.nextCursor).toBe(full.nextCursor);
      return { full, light };
    };
    const first = await pages({});
    expect(first.light.tasks[0]!.labelIds).toEqual([label.id]);
    expect(first.light.staleStatusFlags[0]!.flags.length).toBeGreaterThan(0);
    const second = await pages({ full: first.full.nextCursor!, light: first.light.nextCursor! });
    expect(second.light.nextCursor).not.toBeNull();
    const third = await pages({ full: second.full.nextCursor!, light: second.light.nextCursor! });
    expect(third.full.tasks.map((task) => task.description)).toEqual(["needle 0"]);
    expect(third.light.nextCursor).toBeNull();
  });
});

describe("resolving keys in one batch", () => {
  it("keeps current and former keys, the current key's priority, order, duplicates, gaps, status names and the archive flag", async () => {
    const { bb, project, store, call } = setup();
    const exa = project("EXA");
    const oth = project("OTH");
    store.tasks.updateProject(oth.id, { statuses: [...store.tasks.getProject(oth.id)!.statuses!, { id: "shipped", name: "Shipped out", color: "slategray", icon: "flag" }] });
    const moving = store.tasks.createTask({ projectId: exa.id, title: "Moving", status: "todo" });
    const oldKey = moving.key;
    const moved = store.tasks.moveTaskToProject(moving.id, oth.id).task;
    const shipped = store.tasks.createTask({ projectId: oth.id, title: "Shipped", status: "shipped" });
    const holder = store.tasks.createTask({ projectId: exa.id, title: "Holds its own key", status: "done" });
    // A former key that equals a current one: the current card wins.
    const [prefix, number] = holder.key.split("-");
    bb.storage.database().prepare("INSERT INTO task_key_aliases (prefix, number, task_id) VALUES (?, ?, ?)").run(prefix, Number(number), shipped.id);
    await call("archiveTask", { taskId: holder.id, archived: true });
    const lower = shipped.key.toLowerCase();
    const run = await call("resolveTaskKeys", { keys: [lower, "EXA-999", holder.key, oldKey, "not a key", lower] });
    expect(tasksRpcContract.resolveTaskKeys.output.parse(run.result).tasks).toEqual([
      { key: lower, currentKey: shipped.key, title: "Shipped", status: "shipped", statusName: "Shipped out", archived: false },
      { key: holder.key, currentKey: holder.key, title: "Holds its own key", status: "done", statusName: "Done", archived: true },
      { key: oldKey, currentKey: moved.key, title: "Moving", status: moved.status, statusName: "Todo", archived: false },
    ]);
    // Nothing matched: the key lookup is the only read.
    expect((await call("resolveTaskKeys", { keys: ["EXA-999", "not a key"] })).sql).toBe(1);
    project("ZZZ");
    expect((await call("resolveTaskKeys", { keys: [oldKey] })).rows).toBe(2);
  });
});

describe("the navigation badge counts what waits on the owner", () => {
  it("skips archived, closed and Oracle-held cards in a project with its own statuses, and reads nothing when switched off", async () => {
    const { bb, project, store, call } = setup();
    const own = project("OWN");
    store.tasks.updateProject(own.id, {
      statuses: [...store.tasks.getProject(own.id)!.statuses!, { id: "shipped", name: "Shipped", color: "slategray", icon: "flag" }],
      workflowPolicy: { closedStatuses: ["shipped", "done", "canceled"] } as never,
    });
    const card = (title: string, status = "todo") => {
      const task = store.tasks.createTask({ projectId: own.id, title, status });
      ask(bb, task.id);
      return task;
    };
    store.tasks.createTask({ projectId: own.id, title: "Asks nothing" });
    expect((await call("navigationBadge", null)).result).toEqual({ count: 0 });
    card("Waiting");
    const two = card("Two questions");
    ask(bb, two.id, "q_second");
    card("Closed by the project's own status", "shipped");
    const archived = card("Archived");
    bb.storage.database().prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(new Date().toISOString(), archived.id);
    const oracle = card("Held by Oracle");
    bb.storage.database().prepare("INSERT INTO oracle_routes (question_id, task_id, tracker_id, bb_project_id, thread_id, generation, revision, state, updated_at) VALUES (?, ?, ?, 'proj_example', 'thr_oracle', 1, 1, 'pending', ?)").run(`q_${oracle.id}`, oracle.id, own.id, new Date().toISOString());
    expect((await call("navigationBadge", null)).result).toEqual({ count: 2 });
    await call("globalSettings.set", { values: { badgeWaitingOnOwner: false } });
    const off = await call("navigationBadge", null);
    expect(off.result).toEqual({ count: 0 });
    expect(off.rows).toBe(0);
  });
});
