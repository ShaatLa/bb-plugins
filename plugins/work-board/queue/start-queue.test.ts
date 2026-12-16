import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { MANAGER } from "../attention/fixtures";
import { attachNamedTaskThread } from "../lifecycle/discovery";
import { fixture, fixtures, rpcError } from "../schedule/fixture";
import { recoverScheduledStarts } from "../schedule/service";
import { claimManualStart, insertStart, recordOutcome } from "../schedule/store";
import { receiptPolling } from "../steer";
import { getWorkflowPolicy } from "../shared/workflow-policy";
import { CAPACITY_CACHE_MS, bbCli, hostCapacity, resetCapacityCache } from "./capacity";
import { registerQueue } from "./index";
import { UNKNOWN_REMINDER_MS, drainStartReminders, resetUnknownWindows, startQueueHead, startQueueCards, sweepStartQueues } from "./start-queue";
import { dropThreadQueues } from "./store";

const realRun = bbCli.run;
/** What the bb CLI answers; each test changes it. */
const cli = { calls: [] as string[][], project: "ok" as "ok" | "fail" | "no-host", limit: 8 as number | null, total: 5 as number | "bad" };
beforeEach(() => {
  receiptPolling.tries = 1; receiptPolling.delayMs = 0;
  Object.assign(cli, { calls: [], project: "ok", limit: 8, total: 5 });
  resetCapacityCache(); resetUnknownWindows();
  bbCli.run = async (args) => {
    cli.calls.push([...args]);
    if (args[0] === "project") {
      if (cli.project === "fail") throw new Error("bb project show exited 1");
      return JSON.stringify({ sources: [{ isDefault: false, hostId: "host_other" }, ...(cli.project === "no-host" ? [] : [{ isDefault: true, hostId: "host_a" }])] });
    }
    if (args[0] === "concurrency-limit") return JSON.stringify({ hosts: [{ id: "host_a", name: "Example Mac", effectiveLimit: cli.limit }] });
    if (args[0] === "thread") return JSON.stringify({ total: cli.total });
    throw new Error(`unexpected bb ${args.join(" ")}`);
  };
});
afterEach(async () => { bbCli.run = realRun; await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof fixture>;
const keys = (f: F) => startQueueCards(f.db, f.tracker.id).map((card) => card.key);
const startAdd = (f: F, task: { id: string }, actor = MANAGER, position?: number) => f.call("queueAdd", { taskId: task.id, start: true, actor, ...(position ? { position } : {}) });
const waiting = async (f: F) => Object.fromEntries(((await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0]?.entries ?? []).map((entry: any) => [entry.key, entry.waiting?.reason]));
const reminders = (f: F) => f.threads.requests.filter((request) => request.threadId === MANAGER && request.text.includes("start queue"));
const reminderRows = (f: F) => f.db.prepare<[], { task_key: string; state: string; kind: string }>("SELECT task_key, state, kind FROM task_start_reminders ORDER BY created_at, rowid").all();
const sweep = (f: F, now?: () => number) => sweepStartQueues(f.bb, undefined, now);
const dependsOn = (f: F, task: { id: string }, blocker: { id: string }) => f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?)").run(task.id, blocker.id);

describe("start queue store", () => {
  it("lets the manager and the owner add, move and remove, and refuses another agent; the reserved value never leaves", async () => {
    const f = fixture();
    const [a, b, c] = [f.card("A", "todo"), f.store.tasks.createTask({ projectId: f.tracker.id, title: "B", status: "backlog" }), f.card("C", "todo")];
    const first = await startAdd(f, a);
    expect(first).toMatchObject({ kind: "start", threadId: null, position: 1, taskId: a.id });
    await startAdd(f, b, "owner");
    await startAdd(f, c, MANAGER, 1);
    expect(keys(f)).toEqual([c.key, a.key, b.key]);
    expect(await f.call("queueMove", { taskId: b.id, position: 1, actor: MANAGER })).toMatchObject({ kind: "start", threadId: null, position: 1 });
    await expect(startAdd(f, f.card("D", "todo"), "thr_other")).rejects.toThrow(/Only the project's manager thr_manager or the owner can change a card that has no lead/);
    await expect(f.call("queueRemove", { taskId: a.id, actor: "thr_other" })).rejects.toThrow(/Only the project's manager/);
    const removed = await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    expect(removed).toMatchObject({ kind: "start", threadId: null });
    const everything = JSON.stringify([first, removed, await f.call("queueList", { projectId: f.tracker.id }), (await f.call("listTaskCardMeta", { taskIds: [b.id] })).metadata[0].queue]);
    expect(everything).not.toMatch(/"threadId":"start"/);
    expect(f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM task_queue_log WHERE action='add' AND thread_id='start'").get()!.n).toBe(3);
  });

  it("takes open cards without a verified live executor, and a card sits in one queue", async () => {
    const f = fixture();
    const working = f.card("W", "in_progress"), waitingCard = f.card("T", "todo");
    await expect(startAdd(f, working)).resolves.toMatchObject({ kind: "start" });
    await f.call("queueRemove", { taskId: working.id, actor: MANAGER });
    await startAdd(f, waitingCard);
    await expect(f.call("queueAdd", { taskId: waitingCard.id, threadId: "thr_exec", actor: "owner" })).rejects.toThrow(/already queued #1 with no lead; move or remove it first/);
    await f.call("queueRemove", { taskId: waitingCard.id, actor: "owner" });
    await f.call("queueAdd", { taskId: waitingCard.id, threadId: "thr_exec", actor: "owner" });
    await expect(startAdd(f, waitingCard)).rejects.toThrow(/already queued #1 for thr_exec/);
  });

  it("keeps a successor queued in a custom planning role and preserves executor queues", async () => {
    const f = fixture();
    const project = f.store.tasks.getProject(f.tracker.id)!;
    f.store.tasks.updateProject(project.id, {
      statuses: [...project.statuses!, { id: "design", name: "Design" }],
      workflowPolicy: { ...getWorkflowPolicy(project), planningStatus: "design" },
    });
    const a = f.card("Start queue", "todo"), b = f.card("Executor queue", "todo");
    await startAdd(f, a);
    await f.call("queueAdd", { taskId: b.id, threadId: "thr_worker", actor: "owner" });
    for (const card of [a, b]) f.store.tasks.updateTask(card.id, { status: "design", statusLog: { by: "Owner" } });
    expect(keys(f)).toEqual([a.key]);
    expect((await f.call("queueList", { threadId: "thr_worker", projectId: project.id })).queues[0].entries[0].key).toBe(b.key);
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await expect(startAdd(f, a)).resolves.toMatchObject({ kind: "start" });
    await sweep(f);
    expect(reminderRows(f).some(row => row.task_key === a.key && row.state === "sent")).toBe(true);
  });

  it("repairs an existing row only after a discovered executor is verified and promotes the next head", async () => {
    const f = fixture();
    const a = f.card("Already in work", "todo"), b = f.card("Next card", "todo");
    await startAdd(f, a); await startAdd(f, b);
    await f.call("config.set", { projectId: f.tracker.id, key: "executorHolderRoles", value: ["worker"] });
    const link = (id: string, role: string) => attachNamedTaskThread(f.bb, f.store, makeThreadResponse({
      id, title: `${a.key} ${role}: Outside launch`, projectId: f.tracker.linkedBbProjectId!, status: "active",
    }));
    link("thr_reader", "reader");
    await expect(waiting(f)).resolves.toMatchObject({ [a.key]: "ready" });
    link("thr_worker", "worker");
    f.threads.getError = new Error("Temporary lookup failure");
    await sweep(f);
    expect(keys(f)).toEqual([a.key, b.key]);
    expect(reminderRows(f)).toEqual([]);
    f.threads.getError = undefined;
    await sweep(f);
    expect(keys(f)).toEqual([b.key]);
    expect(reminderRows(f).map(row => row.task_key)).toEqual([b.key]);
    expect(f.store.tasks.getTask(a.id)?.status).toBe("todo");
    await expect(startAdd(f, a)).rejects.toThrow(/live executor/);
  });

  it.each(["in_progress", "in_testing"] as const)("reminds for a successor in %s with a failed former executor", async status => {
    const f = fixture();
    const card = f.card("Successor", status);
    f.threads.threads.set("thr_former", { status: "error" });
    f.store.tasks.upsertTaskThread({
      taskId: card.id, threadId: "thr_former", title: "Former worker",
      presetName: "Agent", liveStatus: "failed", linkOrigin: "delegate_existing",
    });
    await startAdd(f, card);
    await sweep(f);
    expect(reminderRows(f)).toEqual([{ task_key: card.key, state: "sent", kind: "ready" }]);
    f.store.tasks.upsertTaskThread({
      taskId: card.id, threadId: "thr_successor", title: "Current worker",
      presetName: "Agent", liveStatus: "working", linkOrigin: "manual",
    });
    await sweep(f);
    expect(keys(f)).toEqual([]);
    expect(reminderRows(f)).toHaveLength(1);
  });

  it("holds the stay after a launch response until the new session is attached and verified", async () => {
    const f = fixture();
    const card = f.card("Successor", "in_progress");
    await startAdd(f, card);
    const claimed = claimManualStart(f.db, {
      taskId: card.id, setter: MANAGER, parentThreadId: MANAGER,
      startAt: new Date().toISOString(), launch: { mode: "spawn_gate", args: [] },
    });
    recordOutcome(f.db, claimed.id, "launching", { state: "launched", threadId: "thr_new" });
    expect(keys(f)).toEqual([card.key]);
    await sweep(f);
    expect(reminderRows(f)).toEqual([]);
    expect(keys(f)).toEqual([card.key]);
    await expect(f.call("startNow", { taskId: card.id, launch: f.gate, actor: MANAGER })).rejects.toThrow(/could not verify/i);
    f.store.tasks.upsertTaskThread({
      taskId: card.id, threadId: "thr_new", title: "New worker",
      presetName: "Agent", liveStatus: "working", linkOrigin: "manual",
    });
    await sweep(f);
    expect(keys(f)).toEqual([]);
  });

  it("can remind for a successor if the launched session failed before attachment", async () => {
    const f = fixture();
    const card = f.card("Successor", "in_testing");
    await startAdd(f, card);
    const claimed = claimManualStart(f.db, {
      taskId: card.id, setter: MANAGER, parentThreadId: MANAGER,
      startAt: new Date().toISOString(), launch: { mode: "spawn_gate", args: [] },
    });
    recordOutcome(f.db, claimed.id, "launching", { state: "launched", threadId: "thr_failed" });
    f.threads.threads.set("thr_failed", { status: "error" });
    await sweep(f);
    expect(keys(f)).toEqual([card.key]);
    expect(reminderRows(f)).toEqual([{ task_key: card.key, state: "sent", kind: "ready" }]);
  });

  it("withdraws a previously queued start reminder without dropping a user message", async () => {
    const f = fixture();
    f.threads.sendMode = "queue";
    const card = f.card("Waiting", "todo");
    await startAdd(f, card);
    await sweep(f);
    const reminder = f.threads.rows.find(row => row.content[0]?.text.includes("work-board-start-reminder:"))!;
    expect(reminder).toBeDefined();
    f.store.tasks.updateTask(card.id, { status: "in_progress", statusLog: { by: "Owner" } });
    expect(keys(f)).toEqual([card.key]);
    f.store.tasks.upsertTaskThread({
      taskId: card.id, threadId: "thr_worker", title: "Assigned worker",
      presetName: "Agent", liveStatus: "working", linkOrigin: "manual",
    });
    const user = f.threads.addRow(MANAGER, `Real follow-up quoting the notice:\n${reminder.content[0]?.text}`, "user");
    const gateRow = (row: typeof user) => ({ id: row.id, content: row.content, originPluginId: row.originPluginId, senderThreadId: null });
    registerDispatchGate(f.bb);
    const decide = f.harness.registrations.hooks["message.dispatch"]!;
    const context = (rows: (typeof user)[]) => makeMessageDispatchHookContext({ thread: { id: MANAGER }, queuedMessages: rows.map(gateRow) });
    expect(await decide(context([reminder, user]))).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(f.threads.rows.map(row => row.id)).toEqual([user.id]));
    expect(await decide(context([user]))).toEqual({ action: "proceed" });
  });

  it("refuses a manual start from a queued stay after an executor has attached", async () => {
    const f = fixture();
    const card = f.card("Already being worked on", "todo");
    await startAdd(f, card);
    f.store.tasks.upsertTaskThread({
      taskId: card.id, threadId: "thr_worker", title: "Assigned worker",
      presetName: "Agent", liveStatus: "working", linkOrigin: "manual",
    });
    await expect(f.call("startNow", { taskId: card.id, launch: f.gate, actor: MANAGER })).rejects.toThrow(/already started/);
    expect(f.start(card.id)).toBeUndefined();
    expect(f.world.starts.filter(start => !start.dryRun)).toEqual([]);
  });

  it("reconciles an attached executor without waiting for the scheduled sweep", async () => {
    const f = fixture();
    const card = f.card("Waiting", "todo");
    cli.total = 8;
    await startAdd(f, card);
    registerQueue(f.bb, f.store);
    await sweep(f);
    f.store.tasks.upsertTaskThread({
      taskId: card.id, threadId: "thr_worker", title: "Assigned worker",
      presetName: "Agent", liveStatus: "working", linkOrigin: "manual",
    });
    await vi.waitFor(() => expect(keys(f)).toEqual([]));
    expect(reminderRows(f)).toEqual([]);
  });

  it("preserves the stay across work statuses and leaves on closure", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await startAdd(f, a); await startAdd(f, b);
    f.store.tasks.updateTask(b.id, { status: "in_progress", statusLog: { by: "Owner" } });
    expect(keys(f)).toEqual([a.key, b.key]);
    f.store.tasks.updateTask(a.id, { status: "backlog", statusLog: { by: "Owner" } });
    expect(keys(f)).toEqual([a.key, b.key]);
    f.store.tasks.updateTask(a.id, { status: "in_progress", statusLog: { by: "Work Board", cause: "PR opened" } });
    expect(keys(f)).toEqual([a.key, b.key]);
    f.store.tasks.updateTask(a.id, { status: "done", statusLog: { by: "Owner" } });
    f.store.tasks.updateTask(b.id, { status: "canceled", statusLog: { by: "Owner" } });
    expect(keys(f)).toEqual([]);
    expect(f.db.prepare<[], { cause: string }>("SELECT cause FROM task_queue_log WHERE action='remove' ORDER BY id").all().map((row) => row.cause)).toEqual(["closed", "closed"]);
    expect(f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM task_queue_notices").get()!.n).toBe(0);
    const c = f.card("C", "todo");
    await startAdd(f, c);
    f.store.tasks.updateTask(c.id, { status: "canceled", statusLog: { by: "Owner" } });
    expect(keys(f)).toEqual([]);
  });

  it("does not match the reserved value when an executor thread's queues are dropped", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    expect(dropThreadQueues(f.db, "start", "thread archived")).toBe(0);
    expect(keys(f)).toEqual([a.key]);
  });
});

describe("head and waiting reasons", () => {
  it("skips blocked cards and cards with an active scheduled start, keeps their place, and a canceled predecessor still blocks", async () => {
    const f = fixture();
    const [a, b, c, d] = [f.card("A", "todo"), f.card("B", "todo"), f.card("C", "todo"), f.card("D", "todo")];
    const blocker = f.card("Open", "in_progress"), canceled = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Gone", status: "canceled" });
    for (const card of [a, b, c, d]) await startAdd(f, card);
    dependsOn(f, a, blocker);
    await f.schedule("+10m", f.gate, MANAGER, b.id);
    expect(startQueueHead(startQueueCards(f.db, f.tracker.id))?.key).toBe(c.key);
    expect(await waiting(f)).toEqual({ [a.key]: "blocked", [b.key]: "scheduled", [c.key]: "ready", [d.key]: "behind_head" });
    expect(keys(f)).toEqual([a.key, b.key, c.key, d.key]);
    f.store.tasks.updateTask(blocker.id, { status: "done", statusLog: { by: "Owner" } });
    dependsOn(f, b, canceled);
    expect(startQueueHead(startQueueCards(f.db, f.tracker.id))?.key).toBe(a.key);
    const list = (await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries;
    expect(list.find((entry: any) => entry.key === b.key).waiting).toMatchObject({
      detail: `blocked by ${canceled.key} (canceled)`,
      blockers: [{ key: canceled.key, status: "canceled" }],
    });
  });

  it("shows capacity on the head only: full, unknown, ready, reminded and no manager", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await startAdd(f, a); await startAdd(f, b);
    cli.total = 8; resetCapacityCache();
    expect((await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting).toMatchObject({ reason: "capacity_full", detail: "machine capacity full on Example Mac (8 of 8 active threads)" });
    cli.project = "fail"; resetCapacityCache();
    expect(await waiting(f)).toEqual({ [a.key]: "capacity_unknown", [b.key]: "behind_head" });
    cli.project = "ok"; cli.total = 5; resetCapacityCache();
    expect((await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting).toMatchObject({ reason: "ready", detail: "ready — machine capacity: Example Mac has room (5 of 8 active threads)" });
    await sweep(f);
    expect((await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting.reason).toBe("reminded");
    f.db.prepare("DELETE FROM task_start_reminders").run();
    f.db.prepare("DELETE FROM attention_manager").run();
    expect((await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting).toMatchObject({ reason: "no_manager", detail: "No manager to remind" });
  });
});

describe("capacity", () => {
  it("is free below the limit, full at it, and pending threads are never counted", async () => {
    const f = fixture();
    expect(await hostCapacity(f.bb, f.tracker.id, 1)).toMatchObject({ state: "free", hostId: "host_a", hostName: "Example Mac", running: 5, limit: 8 });
    resetCapacityCache(); cli.total = 8;
    expect(await hostCapacity(f.bb, f.tracker.id, 1)).toMatchObject({ state: "full", running: 8, limit: 8 });
    expect(cli.calls.filter((call) => call[0] === "thread").every((call) => call.join(" ") === "thread count --status active --host host_a --json")).toBe(true);
  });

  it("is unknown, with the reason, when a read fails, the host or the limit is missing", async () => {
    const f = fixture();
    for (const [change, reason] of [[() => { cli.project = "fail"; }, /bb project show exited 1/], [() => { cli.project = "no-host"; }, /no default source host/], [() => { cli.project = "ok"; cli.limit = null; }, /no concurrency limit is known for Example Mac/], [() => { cli.limit = 8; cli.total = "bad"; }, /active thread count of Example Mac is unreadable/]] as const) {
      change(); resetCapacityCache();
      expect(await hostCapacity(f.bb, f.tracker.id, 1)).toMatchObject({ state: "unknown", reason: expect.stringMatching(reason) });
    }
    f.db.prepare("UPDATE projects SET linked_bb_project_id=NULL WHERE id=?").run(f.tracker.id);
    expect(await hostCapacity(f.bb, f.tracker.id, 1)).toMatchObject({ state: "unknown", reason: "the project is not linked to a bb project" });
  });

  it("is read once a minute: the answer is cached for 60 seconds", async () => {
    const f = fixture();
    await hostCapacity(f.bb, f.tracker.id, 1_000);
    const reads = cli.calls.length;
    await hostCapacity(f.bb, f.tracker.id, 1_000 + CAPACITY_CACHE_MS - 1);
    expect(cli.calls.length).toBe(reads);
    await hostCapacity(f.bb, f.tracker.id, 1_000 + CAPACITY_CACHE_MS);
    expect(cli.calls.length).toBe(reads * 2);
  });

  it("reads the host's room once for two projects on the same host, and its host once per project", async () => {
    const f = fixture();
    const other = f.tracker.id + "_other";
    f.db.prepare("INSERT INTO projects (id, name, prefix, color, linked_bb_project_id, created_at) VALUES (?, 'Other', 'OTH', '#888888', 'proj_other', '2026-01-01T00:00:00.000Z')").run(other);
    await hostCapacity(f.bb, f.tracker.id, 1_000);
    await hostCapacity(f.bb, other, 1_001);
    await hostCapacity(f.bb, other, 1_002);
    expect(cli.calls.map((call) => call[0])).toEqual(["project", "concurrency-limit", "thread", "project"]);
  });

  it("shares one read between concurrent calls", async () => {
    const f = fixture();
    const results = await Promise.all([hostCapacity(f.bb, f.tracker.id, 1_000), hostCapacity(f.bb, f.tracker.id, 1_000), hostCapacity(f.bb, f.tracker.id, 1_000)]);
    expect(results.map((result) => result.state)).toEqual(["free", "free", "free"]);
    expect(cli.calls.map((call) => call[0])).toEqual(["project", "concurrency-limit", "thread"]);
  });

  it("does not reuse a failure: the next call reads again", async () => {
    const f = fixture();
    cli.project = "fail";
    expect(await hostCapacity(f.bb, f.tracker.id, 1_000)).toMatchObject({ state: "unknown" });
    cli.project = "ok"; cli.limit = null;
    expect(await hostCapacity(f.bb, f.tracker.id, 1_001)).toMatchObject({ state: "unknown", reason: expect.stringMatching(/no concurrency limit/) });
    cli.limit = 8;
    expect(await hostCapacity(f.bb, f.tracker.id, 1_002)).toMatchObject({ state: "free", running: 5, limit: 8 });
    expect(await hostCapacity(f.bb, f.tracker.id, 1_003)).toMatchObject({ state: "free" });
    expect(cli.calls.filter((call) => call[0] === "thread").length).toBe(1);
  });

  it("is not read when no project has a start queue", async () => {
    const f = fixture();
    await sweep(f);
    expect(cli.calls).toEqual([]);
  });
});

describe("the reminder", () => {
  it("is sent once to the manager with the capacity, and not again on a sweep or a reorder", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await startAdd(f, a); await startAdd(f, b);
    await sweep(f);
    expect(reminders(f)).toHaveLength(1);
    expect(reminders(f)[0]!.text).toContain(`${a.key}](/plugins/work-board/work-board/task/${a.key}) · A is next in the start queue and can start now: its predecessors are Done and Example Mac has room (5/8 running). Start it with: \`bb work-board start ${a.key} -- --card ${a.key} --role impl\` (the project's default arguments; pass others after \`--\`), or from the card.`);
    expect(reminderRows(f)).toEqual([{ task_key: a.key, state: "sent", kind: "ready" }]);
    await sweep(f);
    await f.call("queueMove", { taskId: a.id, position: 2, actor: MANAGER });
    await f.call("queueMove", { taskId: a.id, position: 1, actor: MANAGER });
    await sweep(f);
    expect(reminders(f)).toHaveLength(1);
  });

  it("names the command with the project's own default arguments, or an agent command without Spawn Gate's Script mode", async () => {
    const f = fixture();
    f.db.prepare("INSERT INTO scheduled_start_settings(project_id, args) VALUES (?,?)").run(f.tracker.id, "--card {key} --role check --machine example");
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await sweep(f);
    expect(reminders(f)[0]!.text).toContain(`\`bb work-board start ${a.key} -- --card ${a.key} --role check --machine example\``);
    f.world.installed = false;
    f.db.prepare("DELETE FROM task_start_reminders").run();
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await startAdd(f, a);
    await sweep(f);
    const text = reminders(f).at(-1)!.text;
    expect(text).toContain(`\`bb work-board start ${a.key} --agent provider/model\``);
    expect(text).not.toContain("--role");
  });

  it("is sent again after the card leaves and is added back: a new stay", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await sweep(f);
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await startAdd(f, a);
    await sweep(f);
    expect(reminders(f)).toHaveLength(2);
    expect(reminderRows(f).map((row) => row.state)).toEqual(["sent", "sent"]);
  });

  it("waits while capacity is full and is sent when it frees; unknown waits 15 minutes in a row", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    let now = 10_000_000;
    cli.total = 8;
    await sweep(f, () => now);
    expect(reminders(f)).toHaveLength(0);
    cli.project = "fail"; now += 2 * CAPACITY_CACHE_MS;
    await sweep(f, () => now);
    now += UNKNOWN_REMINDER_MS - CAPACITY_CACHE_MS;
    await sweep(f, () => now);
    expect(reminders(f)).toHaveLength(0);
    expect(reminderRows(f)).toEqual([]);
    cli.project = "ok"; cli.total = 8; now += CAPACITY_CACHE_MS; // full again: the unknown window is reset
    await sweep(f, () => now);
    cli.project = "fail"; now += CAPACITY_CACHE_MS;
    await sweep(f, () => now);
    now += UNKNOWN_REMINDER_MS - CAPACITY_CACHE_MS;
    await sweep(f, () => now);
    expect(reminders(f)).toHaveLength(0);
    now += CAPACITY_CACHE_MS;
    await sweep(f, () => now);
    expect(reminders(f)).toHaveLength(1);
    expect(reminders(f)[0]!.text).toMatch(/is next in the start queue; its predecessors are Done, but capacity on the host could not be read for 15 minutes \(bb project show exited 1\)\. Check the host first\. Start it with: `bb work-board start ATT-\d+ -- --card ATT-\d+ --role impl`/);
    expect(reminderRows(f)).toEqual([{ task_key: a.key, state: "sent", kind: "capacity_unknown" }]);
    cli.project = "ok"; cli.total = 5; now += 2 * CAPACITY_CACHE_MS;
    await sweep(f, () => now);
    expect(reminders(f)).toHaveLength(1); // one reminder per stay
  });

  it("keeps the capacity deadline across an unreadable executor check", async () => {
    const f = fixture();
    const card = f.card("Waiting", "todo");
    await startAdd(f, card);
    f.store.tasks.upsertTaskThread({
      taskId: card.id, threadId: "thr_reader", title: `${card.key} reader: Check`,
      presetName: "Agent", liveStatus: "idle", linkOrigin: "discovery",
    });
    cli.project = "fail";
    let now = 10_000_000;
    await sweep(f, () => now);
    f.threads.getError = new Error("Cannot read the attached reader");
    now += UNKNOWN_REMINDER_MS / 2;
    await sweep(f, () => now);
    expect(reminderRows(f)).toEqual([]);
    expect(await waiting(f)).toEqual({ [card.key]: undefined });
    f.threads.getError = undefined;
    now += UNKNOWN_REMINDER_MS / 2;
    await sweep(f, () => now);
    expect(reminderRows(f)).toEqual([{ task_key: card.key, state: "sent", kind: "capacity_unknown" }]);
  });

  it("sends free capacity as soon as it frees", async () => {
    const f = fixture();
    await startAdd(f, f.card("A", "todo"));
    let now = 50_000_000;
    cli.total = 8;
    await sweep(f, () => now);
    cli.total = 7; now += CAPACITY_CACHE_MS;
    await sweep(f, () => now);
    expect(reminders(f)).toHaveLength(1);
    expect(reminders(f)[0]!.text).toContain("(7/8 running)");
  });

  it("sends nothing and shows it on the card when the project has no manager", async () => {
    const f = fixture();
    f.db.prepare("DELETE FROM attention_manager").run();
    await f.call("queueAdd", { taskId: f.card("A", "todo").id, start: true, actor: "owner" });
    await sweep(f);
    expect(f.threads.requests).toHaveLength(0);
    expect(reminderRows(f)).toEqual([]);
    expect(Object.values(await waiting(f))).toEqual(["no_manager"]);
  });

  /** A reminder row as the sweep leaves it before delivery, so the drain's own check can be tried. */
  const pending = (f: F, card: { id: string; key: string }, state = "pending") => {
    f.db.prepare("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state, recipient, attempted_at) VALUES (?,?,?,?,?,'ready',?,'owner',?,?,?,?)")
      .run(`rem_${card.key}_${state}`, f.tracker.id, card.id, card.key, startQueueCards(f.db, f.tracker.id).find((entry) => entry.taskId === card.id)?.stayId ?? "none", JSON.stringify({ title: "A", host: "Example Mac", running: 5, limit: 8 }), new Date().toISOString(), state, state === "pending" ? null : MANAGER, state === "pending" ? null : new Date().toISOString());
  };

  it("never tells an ancestor of an archived manager: nothing is sent and the card gets the one comment", async () => {
    const f = fixture();
    f.threads.threads.set(MANAGER, { archived: true, parent: "thr_parent" });
    const a = f.card("A", "todo");
    await startAdd(f, a);
    expect((await waiting(f))[a.key]).toBe("no_live_manager");
    await sweep(f);
    await sweep(f);
    expect(f.threads.requests.filter((request) => request.text.includes("start queue"))).toEqual([]);
    expect(reminderRows(f)).toEqual([{ task_key: a.key, state: "on_card", kind: "ready" }]);
    const commentsOnCard = f.store.tasks.listComments(a.id).filter((comment) => comment.body.includes("is next in the start queue"));
    expect(commentsOnCard).toHaveLength(1);
    expect(commentsOnCard[0]!.body).toContain("No live thread could be told");
    const line = (await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting;
    expect(line).toMatchObject({ reason: "reminder_on_card" });
    expect(line.detail).toContain("no live manager; written on the card");
  });

  it("says in the waiting line what became of the reminder: being sent, not delivered, sent, unconfirmed", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    pending(f, a);
    const line = async () => (await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting;
    expect(await line()).toMatchObject({ reason: "reminding", detail: expect.stringContaining("ready — reminder being sent") });
    // A send in flight has already counted its attempt: it is still "being sent", not a failure.
    f.db.prepare("UPDATE task_start_reminders SET state='sending', attempts=1").run();
    expect(await line()).toMatchObject({ reason: "reminding", detail: expect.stringContaining("reminder being sent") });
    f.db.prepare("UPDATE task_start_reminders SET state='pending', attempts=1, last_error='transport down'").run();
    expect(await line()).toMatchObject({ reason: "reminder_failed", detail: expect.stringContaining("reminder not delivered: transport down, retrying") });
    f.db.prepare("UPDATE task_start_reminders SET state='unknown'").run();
    expect(await line()).toMatchObject({ reason: "reminder_unconfirmed", detail: expect.stringContaining("reminder sent, delivery unconfirmed") });
    f.db.prepare("UPDATE task_start_reminders SET state='sent'").run();
    expect(await line()).toMatchObject({ reason: "reminded", detail: expect.stringMatching(/the manager was reminded \d{4}-/) });
  });

  it("cancels a reminder that is no longer true right before the send: left, blocked, started now", async () => {
    const f = fixture();
    const [a, b, c] = [f.card("A", "todo"), f.card("B", "todo"), f.card("C", "todo")];
    for (const card of [a, b, c]) await startAdd(f, card);
    // Not the head: a card behind another one is not reminded.
    pending(f, b);
    await drainStartReminders(f.bb);
    expect(reminderRows(f).map((row) => row.state)).toEqual(["canceled"]);
    f.db.prepare("DELETE FROM task_start_reminders").run();
    pending(f, a);
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await drainStartReminders(f.bb);
    expect(reminderRows(f)[0]!.state).toBe("canceled");
    f.db.prepare("DELETE FROM task_start_reminders").run();
    await startAdd(f, a, MANAGER, 1);
    pending(f, a);
    const blocker = f.card("Reopened", "in_progress");
    dependsOn(f, a, blocker);
    await drainStartReminders(f.bb);
    expect(reminderRows(f)[0]!.state).toBe("canceled");
    f.db.prepare("DELETE FROM task_start_reminders").run();
    f.db.prepare("DELETE FROM task_dependencies").run();
    pending(f, a);
    await f.schedule("+10m", f.gate, MANAGER, a.id);
    await drainStartReminders(f.bb);
    expect(reminderRows(f)[0]!.state).toBe("canceled");
    expect(reminders(f)).toHaveLength(0);
  });

  it("cancels an already claimed reminder if an executor was attached before transport", async () => {
    const f = fixture();
    const card = f.card("Already started outside", "todo");
    await startAdd(f, card);
    pending(f, card);
    f.store.tasks.upsertTaskThread({
      taskId: card.id, threadId: "thr_worker", title: "Assigned worker",
      presetName: "Agent", liveStatus: "working", linkOrigin: "manual",
    });
    await drainStartReminders(f.bb);
    expect(keys(f)).toEqual([]);
    expect(reminderRows(f)).toEqual([{ task_key: card.key, state: "canceled", kind: "ready" }]);
    expect(reminders(f)).toEqual([]);
  });

  it("counts a canceled row as no reminder: the card gets its first one when it becomes head again in the same stay", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await startAdd(f, a); await startAdd(f, b);
    const blocker = f.card("Open", "in_progress");
    pending(f, a);
    dependsOn(f, a, blocker);
    await drainStartReminders(f.bb);
    expect(reminderRows(f).map((row) => row.state)).toEqual(["canceled"]);
    await sweep(f); // B is the head now and is reminded
    expect(reminderRows(f).map((row) => `${row.task_key}:${row.state}`)).toEqual([`${a.key}:canceled`, `${b.key}:sent`]);
    f.db.prepare("DELETE FROM task_dependencies").run();
    await f.call("queueMove", { taskId: a.id, position: 1, actor: MANAGER }); // a reorder: the same stay
    await sweep(f);
    expect(reminderRows(f).map((row) => `${row.task_key}:${row.state}`)).toEqual([`${a.key}:canceled`, `${b.key}:sent`, `${a.key}:sent`]);
  });

  it("never resends a row a restart left in sending, and never cancels it", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    pending(f, a, "sending");
    f.db.prepare("UPDATE task_start_reminders SET attempts=1").run();
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER }); // even a card that left keeps its reconciliation
    await drainStartReminders(f.bb);
    expect(reminders(f)).toHaveLength(0);
    expect(["unknown", "sent"]).toContain(reminderRows(f)[0]!.state);
  });

  it("cannot hold two reminders of one stay", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    pending(f, a);
    expect(() => pending(f, a, "sent")).toThrow(/UNIQUE/);
  });
});

describe("Start now", () => {
  it("refuses a closed card, a blocked one and one with a scheduled start, and stores nothing", async () => {
    const f = fixture();
    const blocker = f.card("Open", "in_progress"), closed = f.card("Closed", "done"), blocked = f.card("Blocked", "todo");
    dependsOn(f, blocked, blocker);
    await expect(f.call("startNow", { taskId: closed.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(/closed or archived/);
    await expect(f.call("startNow", { taskId: blocked.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(new RegExp(`blocked by ${blocker.key} \\(in_progress\\)`));
    await f.schedule("+10m");
    const scheduled = f.start()!.id;
    await expect(f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(/cancel the scheduled start first/);
    expect(f.start()!.id).toBe(scheduled); // no second start was stored
    // The closed and the blocked card were refused without leaving any start behind: the public answer is empty, and the store has no row at all (it would also show a canceled one).
    for (const refused of [closed, blocked]) { expect(await f.info(refused.id)).toBeNull(); expect(f.start(refused.id)).toBeUndefined(); }
    expect(f.world.starts.filter((call) => !call.dryRun)).toEqual([]);
  });

  it("dry-runs first and stores nothing when the builder refuses", async () => {
    const f = fixture();
    f.world.start = async (input) => { if (input.dryRun) throw rpcError("handler_error", 'builder.py exited 1: {"reasonCode":"missing_required_sections"}'); return { dryRun: false, threadId: "thr_launched" }; };
    await expect(f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(/refuses these arguments \(missing_required_sections\)/);
    expect(f.start()).toBeUndefined();
    expect(f.world.starts.map((call) => call.dryRun)).toEqual([true]);
  });

  it("launches through the scheduled-start path, marks it manual, and the card leaves the start queue", async () => {
    const f = fixture();
    await startAdd(f, f.task);
    const { scheduledStart } = await f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" });
    expect(scheduledStart).toMatchObject({ state: "launched", threadId: "thr_launched", manual: true, setter: "thr_setter" });
    expect(f.world.starts.map((call) => call.dryRun)).toEqual([true, false]);
    expect((await f.info())!.manual).toBe(true);
    expect(keys(f)).toEqual([]);
    expect(f.db.prepare<[], { cause: string }>("SELECT cause FROM task_queue_log WHERE action='remove'").get()!.cause).toBe("started");
    expect(f.comments()[0]).toContain("Started now by thr_setter");
    expect(f.events()).toEqual(["launching", "launched"]);
    expect(f.start()!.attached).toBe(true);
  });

  it("writes a final refusal on the card and tells the setter", async () => {
    const f = fixture();
    f.world.start = async (input) => { if (input.dryRun) return { dryRun: true }; throw rpcError("handler_error", "Project has no source checkout on this machine"); };
    const { scheduledStart } = await f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" });
    expect(scheduledStart).toMatchObject({ state: "refused", error: "Project has no source checkout on this machine" });
    expect(f.comments("%refused%")).toHaveLength(1);
    await f.sweep(); // delivers what the refusal queued
    expect(f.to("thr_setter")).toEqual([expect.stringMatching(/was refused and nothing was started/)]);
  });

  it("ends a pace refusal as \"not now\": no comment, no notice, and no sweep launches it later", async () => {
    const f = fixture();
    f.world.start = async (input) => { if (input.dryRun) return { dryRun: true }; throw rpcError("handler_error", "Provider pace is over its limit; wait until Monday"); };
    const { scheduledStart } = await f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" });
    expect(scheduledStart).toMatchObject({ state: "refused", error: "not now: Provider pace is over its limit; wait until Monday" });
    expect(f.comments("%refused%")).toEqual([]);
    f.world.start = undefined;
    await f.sweep();
    expect(f.to("thr_setter")).toEqual([]); // a sweep delivers any notice the refusal queued: none
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(1);
    expect((await f.info())!.state).toBe("refused");
  });

  it("ends a policy read failure after the claim as \"not now\" and never hands it back to the sweep", async () => {
    const f = fixture();
    f.world.start = async (input) => { if (input.dryRun) { f.world.configFail = true; return { dryRun: true }; } return { dryRun: false, threadId: "thr_launched" }; };
    const { scheduledStart } = await f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" });
    expect(scheduledStart.state).toBe("refused");
    expect(scheduledStart.error).toMatch(/^not now: could not read the Spawn Gate launch policy/);
    f.world.configFail = false;
    await f.sweep();
    expect(f.world.starts.filter((call) => !call.dryRun)).toEqual([]);
    expect(f.comments("%refused%")).toEqual([]);
  });

  it("keeps an unknown outcome until it is resolved by hand, and no start or schedule can run meanwhile", async () => {
    const f = fixture();
    f.world.start = async (input) => { if (input.dryRun) return { dryRun: true }; throw new Error("socket closed"); };
    const { scheduledStart } = await f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" });
    expect(scheduledStart.state).toBe("unknown");
    f.world.start = undefined;
    await expect(f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(/outcome is unknown: resolve the previous start first/);
    await expect(f.schedule()).rejects.toThrow(/outcome is unknown/);
    await f.call("resolveScheduledStart", { taskId: f.task.id, notLaunched: true, actor: "owner" });
    expect((await f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" })).scheduledStart.state).toBe("launched");
  });

  it("gives one launch and one \"already in progress\" for two concurrent calls", async () => {
    const f = fixture();
    f.world.start = async (input) => { await new Promise((resolve) => setTimeout(resolve, 20)); return input.dryRun ? { dryRun: true } : { dryRun: false, threadId: "thr_launched" }; };
    const results = await Promise.allSettled([f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" }), f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" })]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason.message).toMatch(/already in progress or unresolved/);
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(1);
  });

  it("gives one launch when a scheduled start appears between the check and the claim", async () => {
    const f = fixture();
    let inserted = "";
    f.world.start = async (input) => {
      if (input.dryRun && !f.start()) inserted = insertStart(f.db, { taskId: f.task.id, startAt: "2000-01-01T00:00:00.000Z", launch: { mode: "spawn_gate", args: ["--card", f.task.key] }, setter: "thr_setter", parentThreadId: "thr_setter" }).id;
      return input.dryRun ? { dryRun: true } : { dryRun: false, threadId: "thr_launched" };
    };
    await expect(f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(/already in progress or unresolved/);
    await f.sweep();
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(1);
    expect(f.start()!.id).toBe(inserted); // the only start is the one that appeared between the check and the claim
  });

  it("refuses when a predecessor is reopened before the claim", async () => {
    const f = fixture();
    const blocker = f.card("Reopened", "in_progress");
    f.world.start = async (input) => { if (input.dryRun) dependsOn(f, f.task, blocker); return input.dryRun ? { dryRun: true } : { dryRun: false, threadId: "thr_launched" }; };
    await expect(f.call("startNow", { taskId: f.task.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(/is blocked by/);
    expect(f.start()).toBeUndefined();
  });

  it("makes a restart during launching an unknown outcome, never launched again by itself", async () => {
    const f = fixture();
    const start = claimManualStart(f.db, { taskId: f.task.id, startAt: new Date().toISOString(), launch: { mode: "spawn_gate", args: ["--card", f.task.key] }, setter: "thr_setter", parentThreadId: "thr_setter" });
    expect(start.state).toBe("launching");
    expect(recoverScheduledStarts(f.db)).toBe(1);
    expect((await f.info())!.state).toBe("unknown");
    await f.sweep();
    expect(f.world.starts).toEqual([]);
  });
});

describe("CLI and JSON", () => {
  it("adds, lists, moves, removes and shows the start queue, and no output carries the reserved value", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    const outputs: string[] = [];
    const ok = async (args: string[], env: Record<string, string> = { BB_THREAD_ID: MANAGER }) => { const result = await f.run(args, env); outputs.push(result.stdout, result.stderr ?? ""); return result; };
    expect((await ok(["queue", "add", a.key, "--start"])).stdout).toContain(`${a.key} is #1 in the project queue, no lead`);
    await ok(["queue", "add", b.key, "--start", "--position", "1", "--json"]);
    const listed = JSON.parse((await ok(["queue", "list", "--start", "--project", f.tracker.prefix, "--json"])).stdout).queues[0];
    expect(listed).toMatchObject({ kind: "start", threadId: null });
    expect(listed.entries.map((entry: any) => [entry.key, entry.waiting.reason])).toEqual([[b.key, "ready"], [a.key, "behind_head"]]);
    const text = (await ok(["queue", "list", "--start", "--project", f.tracker.prefix])).stdout;
    expect(text).toContain(`#1  ${b.key}`);
    expect(text).toContain(`waiting behind ${b.key}`);
    expect((await ok(["queue", "move", a.key, "--position", "1"])).stdout).toContain(`${a.key} is #1 in the project queue, no lead`);
    const shown = JSON.parse((await ok(["show", a.key, "--json"])).stdout).queue;
    expect(shown).toMatchObject({ kind: "start", threadId: null, position: 1 });
    expect((await ok(["show", a.key])).stdout).toMatch(/Project queue #1, no lead/);
    const refused = await f.run(["queue", "add", f.card("C", "todo").key, "--start"], { BB_THREAD_ID: "thr_other" });
    outputs.push(refused.stdout, refused.stderr ?? "");
    expect(refused.exitCode).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toMatch(/Only the project's manager/);
    expect((await ok(["queue", "remove", a.key])).stdout).toBe(`${a.key} left the project queue`);
    await expect(f.call("queueList", { projectId: f.tracker.id, start: true, threadId: "thr_x" })).rejects.toThrow();
    for (const output of outputs) { expect(output).not.toMatch(/"threadId":"start"|thread start|for start\b|queue of start|"thread_id"/i); }
  });

  it("starts a card through the start command and tells how it ended", async () => {
    const f = fixture();
    const launched = await f.run(["start", f.task.key]);
    expect(launched.stdout).toContain(`Started ${f.task.key}: launched thr_launched`);
    expect(f.world.starts.at(-1)!.args).toEqual(["--card", f.task.key, "--role", "impl"]); // no `--`: the project's default arguments
    const fresh = f.card("Fresh", "todo");
    await f.run(["start", fresh.key, "--", "--card", fresh.key, "--role", "check"]);
    expect(f.world.starts.at(-1)!.args).toEqual(["--card", fresh.key, "--role", "check"]);
    const second = f.card("B", "todo");
    f.world.start = async (input) => { if (input.dryRun) return { dryRun: true }; throw rpcError("handler_error", "Provider pace is over its limit"); };
    const notNow = await f.run(["start", second.key]);
    expect(notNow.exitCode).not.toBe(0);
    expect(`${notNow.stdout}${notNow.stderr}`).toMatch(/was not started, not now: Provider pace is over its limit/);
  });
});
