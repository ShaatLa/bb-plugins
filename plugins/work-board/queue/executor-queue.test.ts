import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGER } from "../attention/fixtures";
import { fixture, fixtures } from "../schedule/fixture";
import { claimDue, getStart, insertStart } from "../schedule/store";
import { receiptPolling } from "../steer";
import { sweepQueueStarts } from "./executor-start";
import { recoverQueueStarts } from "./queue-starts";
import { drainStartReminders, executorHead, queueWaitingFor, stayOf, sweepStartQueues } from "./start-queue";
import { onQueueChanged, rowOf } from "./store";

const EXEC = "thr_exec";
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof fixture>;
const queue = (f: F, task: { id: string }, extra: { position?: number; thread?: string } = {}) => f.call("queueAdd", { taskId: task.id, threadId: extra.thread ?? EXEC, actor: "owner", ...(extra.position ? { position: extra.position } : {}) });
const sweep = (f: F) => sweepStartQueues(f.bb);
const toManager = (f: F) => f.threads.requests.filter((request) => request.threadId === MANAGER && request.text.includes("'s queue and can start"));
const toExecutor = (f: F) => f.threads.requests.filter((request) => request.threadId === EXEC);
const startRows = (f: F) => f.db.prepare<[], { state: string; thread_id: string; error: string | null }>("SELECT state, thread_id, error FROM queue_starts ORDER BY created_at, rowid").all();
const reminderRows = (f: F) => f.db.prepare<[], { task_key: string; state: string }>("SELECT task_key, state FROM task_start_reminders ORDER BY created_at, rowid").all();
const review = (f: F, task: { id: string }) => f.store.tasks.updateTask(task.id, { status: "in_review", statusLog: { by: "Owner" } });
const status = (f: F, task: { id: string }) => f.store.tasks.getTask(task.id)!.status;
const startThread = (f: F, task: { id: string }, actor = MANAGER) => f.call("startNow", { taskId: task.id, launch: { kind: "thread" }, actor });
const dependsOn = (f: F, task: { id: string }, blocker: { id: string }) => f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?)").run(task.id, blocker.id);
const waiting = async (f: F) => Object.fromEntries(((await f.call("queueList", { threadId: EXEC })).queues[0]?.entries ?? []).map((entry: any) => [entry.key, entry.waiting?.reason ?? null]));
const comments = (f: F, task: { id: string }) => f.store.tasks.listComments(task.id).filter((comment) => comment.kind === "system").map((comment) => comment.body);

describe("the reminder for an executor queue", () => {
  it("goes once to the live manager when the first card can start after the previous one reached review", async () => {
    const f = fixture();
    const [a, b, c] = [f.card("A", "in_progress"), f.card("B", "todo"), f.card("C", "todo")];
    await queue(f, a); await queue(f, b); await queue(f, c);
    await sweep(f);
    expect(toManager(f)).toHaveLength(0); // the current card is in work
    review(f, a);
    await sweep(f); await sweep(f);
    expect(toManager(f)).toHaveLength(1);
    expect(toManager(f)[0]!.text).toMatch(new RegExp(`\\[${b.key}\\]\\(/plugins/work-board/work-board/task/${b.key}\\) · B is next in .+'s queue and can start: ${a.key} reached review and its predecessors are Done\\. Start it with: \`bb work-board start ${b.key}\`, or from the card\\.`));
    expect(reminderRows(f)).toEqual([{ task_key: b.key, state: "sent" }]);
    expect(toExecutor(f)).toHaveLength(0); // the session is not messaged
  });

  it("goes when a startable card is queued first into an empty queue, without a previous-card part", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    await sweep(f);
    expect(toManager(f)).toHaveLength(1);
    expect(toManager(f)[0]!.text).toContain("can start: its predecessors are Done. Start it with: `bb work-board start");
    expect(toManager(f)[0]!.text).not.toContain("reached review");
    expect(toExecutor(f)).toHaveLength(0);
  });

  it("says the previous card was closed when it was closed", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "in_progress"), f.card("B", "todo")];
    await queue(f, a); await queue(f, b);
    f.store.tasks.updateTask(a.id, { status: "done", statusLog: { by: "Owner" } });
    await sweep(f);
    expect(toManager(f)[0]!.text).toContain(`can start: ${a.key} was closed and its predecessors are Done.`);
  });

  it("waits while the card is blocked or scheduled, and reminds when the predecessor is Done or the schedule is canceled", async () => {
    const f = fixture();
    const [blocker, a, b] = [f.card("Blocker", "in_progress"), f.card("A", "todo"), f.card("B", "todo")];
    dependsOn(f, a, blocker);
    await queue(f, a);
    await sweep(f);
    expect(toManager(f)).toHaveLength(0);
    expect(await waiting(f)).toEqual({ [a.key]: "blocked" });
    f.store.tasks.updateTask(blocker.id, { status: "done", statusLog: { by: "Owner" } });
    await sweep(f);
    expect(toManager(f)).toHaveLength(1);
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    await f.schedule("+10m", f.gate, MANAGER, b.id);
    await queue(f, b);
    await sweep(f);
    expect(toManager(f)).toHaveLength(1);
    expect(await waiting(f)).toEqual({ [b.key]: "scheduled" });
    await f.call("cancelScheduledStart", { taskId: b.id, actor: MANAGER });
    await sweep(f);
    expect(toManager(f)).toHaveLength(2);
  });

  it("is not repeated after a reorder away and back, and is sent again after remove and re-add", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await queue(f, a); await queue(f, b);
    await sweep(f);
    expect(toManager(f)).toHaveLength(1);
    await f.call("queueMove", { taskId: a.id, position: 2, actor: "owner" });
    await sweep(f);
    expect(toManager(f)).toHaveLength(2); // B is first now: its own reminder
    await f.call("queueMove", { taskId: a.id, position: 1, actor: "owner" });
    await sweep(f);
    expect(toManager(f)).toHaveLength(2); // A was reminded in this stay already
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    await queue(f, a, { position: 1 });
    await sweep(f);
    expect(toManager(f)).toHaveLength(3);
  });

  /** A reminder row as the sweep leaves it before delivery, so the drain's own check can be tried. */
  const pending = (f: F, card: { id: string; key: string }, thread = EXEC) =>
    f.db.prepare("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state) VALUES (?,?,?,?,?,'ready',?,'owner',?,'pending')")
      .run(`rem_${card.key}`, f.tracker.id, card.id, card.key, stayOf(f.db, card.id, thread)!, JSON.stringify({ title: card.key, host: "", executor: thread, session: "session", command: `bb work-board start ${card.key}`, gate: false }), new Date().toISOString());

  it("cancels a reminder that is no longer true before delivery, which does not count: coming back reminds", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await queue(f, a); await queue(f, b);
    pending(f, a);
    await f.call("queueMove", { taskId: a.id, position: 2, actor: "owner" });
    await drainStartReminders(f.bb);
    expect(reminderRows(f)).toEqual([{ task_key: a.key, state: "canceled" }]);
    expect(toManager(f)).toHaveLength(0);
    await f.call("queueMove", { taskId: a.id, position: 1, actor: "owner" });
    await sweep(f);
    expect(reminderRows(f).map((row) => row.state)).toEqual(["canceled", "sent"]);
    expect(toManager(f)).toHaveLength(1);
    expect(toManager(f)[0]!.text).toContain(`bb work-board start ${a.key}\``);
  });

  it("cancels a reminder for a card that was started or got blocked or scheduled", async () => {
    const f = fixture();
    const [a, b, c] = [f.card("A", "todo"), f.card("B", "todo"), f.card("C", "todo")];
    await queue(f, a); await queue(f, b, { thread: "thr_other" }); await queue(f, c, { thread: "thr_third" });
    pending(f, a); pending(f, b, "thr_other"); pending(f, c, "thr_third");
    f.store.tasks.updateTask(a.id, { status: "in_progress", statusLog: { by: "Owner" } });
    dependsOn(f, b, f.card("Blocker", "in_progress"));
    await f.schedule("+10m", f.gate, MANAGER, c.id);
    await drainStartReminders(f.bb);
    expect(reminderRows(f).map((row) => row.state)).toEqual(["canceled", "canceled", "canceled"]);
    expect(toManager(f)).toHaveLength(0);
  });

  it("is written on the card, not sent to an ancestor, when the manager is archived", async () => {
    const f = fixture();
    f.threads.threads.set(MANAGER, { archived: true });
    f.threads.threads.set("thr_boss", {});
    const a = f.card("A", "todo");
    await queue(f, a);
    await sweep(f);
    expect(f.threads.requests).toHaveLength(0);
    expect(reminderRows(f)).toEqual([{ task_key: a.key, state: "on_card" }]);
    expect(comments(f, a).join("\n")).toContain("is next in");
    expect(Object.values(await waiting(f))).toEqual(["reminder_on_card"]);
  });

  it("sends nothing when the project has no manager and says so", async () => {
    const f = fixture();
    f.db.prepare("DELETE FROM attention_manager").run();
    await queue(f, f.card("A", "todo"));
    await sweep(f);
    expect(f.threads.requests).toHaveLength(0);
    expect(Object.values(await waiting(f))).toEqual(["no_manager"]);
  });

  it("looks again on every queue change, status change and schedule change, and the sweep catches what was missed", async () => {
    const f = fixture();
    const seen: string[] = [];
    const off = onQueueChanged((projectId) => { if (projectId === f.tracker.id) seen.push(projectId); });
    const [blocker, a] = [f.card("Blocker", "in_progress"), f.card("A", "todo")];
    dependsOn(f, a, blocker);
    await queue(f, a);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    f.store.tasks.updateTask(blocker.id, { status: "done", statusLog: { by: "Owner" } });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    await queue(f, a);
    await f.schedule("+10m", f.gate, MANAGER, a.id);
    await f.call("cancelScheduledStart", { taskId: a.id, actor: MANAGER });
    await vi.waitFor(() => expect(seen).toHaveLength(5));
    off();
    expect(toManager(f)).toHaveLength(0); // no listener swept: only the minute sweep reminds
    await sweep(f);
    expect(toManager(f)).toHaveLength(1);
  });
});

describe("start KEY to the executor", () => {
  it("sends the card to the session with a marker, and moves it to In Progress only after the send is recorded", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await queue(f, a); await queue(f, b);
    const result = await startThread(f, a);
    expect(result.queueStart).toMatchObject({ state: "sent", threadId: EXEC, taskId: a.id });
    expect(toExecutor(f)).toHaveLength(1);
    expect(toExecutor(f)[0]!.text).toMatch(/<!-- work-board-queue-start:[0-9a-f-]+ -->/);
    expect(toExecutor(f)[0]!.text).toContain(a.key);
    expect(status(f, a)).toBe("in_progress");
    expect(startRows(f)).toEqual([{ state: "sent", thread_id: EXEC, error: null }]);
    expect(f.store.tasks.listTaskThreads(a.id)).toHaveLength(1);
    expect(status(f, b)).toBe("todo");
    // The card stays current in the queue and a second start is refused.
    await expect(startThread(f, a)).rejects.toThrow(/already in in_progress|already in progress or was sent|was sent/);
  });

  it("works through the CLI for a card in an executor queue and takes no arguments", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    const refused = await f.run(["start", a.key, "--agent", "codex/gpt-5"]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr + refused.stdout).toMatch(/queued for thr_exec: the session already exists/);
    const withArgs = await f.run(["start", a.key, "--", "--role", "impl"]);
    expect(withArgs.exitCode).not.toBe(0);
    const started = await f.run(["start", a.key]);
    expect(started.exitCode).toBe(0);
    expect(started.stdout).toContain(`Started ${a.key}: sent to thr_exec`);
    expect(status(f, a)).toBe("in_progress");
    expect(f.world.starts).toHaveLength(0); // Spawn Gate was not asked
  });

  it("refuses a card that is not first, blocked, closed, scheduled, in work, or whose executor is gone", async () => {
    const f = fixture();
    const [a, b, blocked, closed, scheduled, working] = [f.card("A", "todo"), f.card("B", "todo"), f.card("Blocked", "todo"), f.card("Closed", "todo"), f.card("Sched", "todo"), f.card("Work", "in_progress")];
    dependsOn(f, blocked, f.card("Blocker", "in_progress"));
    await queue(f, a); await queue(f, b);
    await expect(startThread(f, b)).rejects.toThrow(new RegExp(`${b.key} is queued behind ${a.key} for thr_exec; bring it to the front of that lead's cards first \\(bb work-board queue move ${b.key} --position 1\\)`));
    await queue(f, blocked, { thread: "thr_b" });
    await expect(startThread(f, blocked)).rejects.toThrow(/is blocked by/);
    await queue(f, closed, { thread: "thr_c" });
    f.store.tasks.updateTask(closed.id, { status: "done", statusLog: { by: "Owner" } });
    await expect(startThread(f, closed)).rejects.toThrow(/closed or archived|not queued for a lead/);
    await f.schedule("+10m", f.gate, MANAGER, scheduled.id);
    await queue(f, scheduled, { thread: "thr_d" });
    await expect(startThread(f, scheduled)).rejects.toThrow(/has a scheduled start/);
    await queue(f, working, { thread: "thr_e" });
    await expect(startThread(f, working)).rejects.toThrow(/already in in_progress; there is nothing to start/);
    await expect(startThread(f, f.card("Free", "todo"))).rejects.toThrow(/not queued for a lead/);
    const gone = f.card("Gone", "todo");
    await queue(f, gone, { thread: "thr_g" });
    f.threads.threads.set("thr_g", { archived: true });
    await expect(startThread(f, gone)).rejects.toThrow(/archived, deleted or stopping/);
    expect(startRows(f)).toEqual([]);
    expect(toExecutor(f)).toHaveLength(0);
  });

  it("gives one send for two concurrent starts", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    let release!: () => void;
    f.threads.sendGate = new Promise<void>((resolve) => { release = resolve; });
    const settled = Promise.allSettled([startThread(f, a), startThread(f, a)]);
    await vi.waitFor(() => expect(startRows(f)).toHaveLength(1));
    release();
    const results = await settled;
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(toExecutor(f)).toHaveLength(1);
    expect(startRows(f)).toEqual([{ state: "sent", thread_id: EXEC, error: null }]);
  });

  it("leaves a card whose plan is not approved where it is, and still refuses a second send in the stay", async () => {
    const f = fixture();
    f.store.tasks.updateProject(f.tracker.id, { planning: "required" });
    const a = f.card("A", "todo");
    await queue(f, a);
    expect((await startThread(f, a)).queueStart.state).toBe("sent");
    expect(status(f, a)).toBe("todo");
    await expect(startThread(f, a)).rejects.toThrow(/was sent/);
    expect(toExecutor(f)).toHaveLength(1);
  });

  it("marks a definite failure failed and lets a new start try again", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 });
    await expect(startThread(f, a)).rejects.toThrow(/was not started: rejected. Nothing was sent/);
    expect(startRows(f).map((row) => row.state)).toEqual(["failed"]);
    expect(status(f, a)).toBe("todo");
    f.threads.sendMode = "inline";
    expect((await startThread(f, a)).queueStart.state).toBe("sent");
    expect(startRows(f).map((row) => row.state)).toEqual(["failed", "sent"]);
    expect(status(f, a)).toBe("in_progress");
  });

  it("makes a lost response unknown, never resends it, finds it by its marker and then records it as sent and moves the card", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, a)).rejects.toThrow(/has an unknown outcome.*--resolve sent\|not-sent/);
    f.threads.sendLandsThenThrows = false;
    expect(startRows(f).map((row) => row.state)).toEqual(["unknown"]);
    expect(status(f, a)).toBe("todo");
    await expect(startThread(f, a)).rejects.toThrow(/unknown outcome/);
    await sweepQueueStarts(f.bb, f.store);
    expect(startRows(f).map((row) => row.state)).toEqual(["sent"]);
    expect(status(f, a)).toBe("in_progress");
    expect(f.threads.sends).toBe(1);
  });

  it("turns a start interrupted in sending into unknown at restart and sends nothing", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, a)).rejects.toThrow();
    f.threads.sendLandsThenThrows = false;
    f.db.prepare("UPDATE queue_starts SET state='sending'").run();
    expect(recoverQueueStarts(f.db)).toBe(1);
    expect(startRows(f).map((row) => row.state)).toEqual(["unknown"]);
    const sends = f.threads.sends;
    await expect(startThread(f, a)).rejects.toThrow(/unknown outcome/);
    expect(f.threads.sends).toBe(sends);
  });

  it.each(["while the message is on its way", "before a late confirmation"])("keeps a card its owner returned to Backlog %s, and records the start", async (when) => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    const back = () => f.store.tasks.updateTask(a.id, { status: "backlog", statusLog: { by: "Owner" } });
    if (when === "while the message is on its way") {
      let release = () => {};
      f.threads.sendGate = new Promise<void>((resolve) => { release = resolve; });
      const started = startThread(f, a);
      await vi.waitFor(() => expect(f.threads.sends).toBe(1));
      back();
      release();
      await started;
    } else {
      f.threads.sendLandsThenThrows = true;
      await expect(startThread(f, a)).rejects.toThrow(/unknown outcome/);
      f.threads.sendLandsThenThrows = false;
      back();
      await sweepQueueStarts(f.bb, f.store);
    }
    expect(startRows(f).map((row) => row.state)).toEqual(["sent"]);
    expect(status(f, a)).toBe("backlog");
    expect(f.db.prepare("SELECT thread_id, role FROM task_threads WHERE task_id=?").all(a.id)).toEqual([{ thread_id: EXEC, role: "lead" }]);
    expect(comments(f, a).filter((body) => body.includes("moved while this start was in flight"))).toHaveLength(1);
  });

  it("resolves an unknown start by hand: not-sent allows a new start, sent records it", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await queue(f, a); await queue(f, b, { thread: "thr_other" });
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, a)).rejects.toThrow();
    await expect(startThread(f, b)).rejects.toThrow();
    f.threads.sendLandsThenThrows = false;
    await expect(f.call("resolveQueueStart", { taskId: a.id, outcome: "not-sent", actor: "thr_stranger" })).rejects.toThrow(/Only the one who started it/);
    expect((await f.call("resolveQueueStart", { taskId: a.id, outcome: "not-sent", actor: MANAGER })).queueStart.state).toBe("failed");
    expect(await startThread(f, a)).toMatchObject({ queueStart: { state: "sent" } });
    expect(status(f, a)).toBe("in_progress");
    expect((await f.call("resolveQueueStart", { taskId: b.id, outcome: "sent", actor: "owner" })).queueStart.state).toBe("sent");
    expect(status(f, b)).toBe("in_progress");
    // The accepted send keeps its hold until the host shows the exact input finished: a recheck without that proof refuses and changes nothing.
    await expect(f.call("resolveQueueStart", { taskId: b.id, outcome: "sent", actor: "owner" })).rejects.toThrow(/not confirmed finished/);
  });

  it("writes a card comment once when an unknown start cannot be confirmed in an hour", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, a)).rejects.toThrow();
    f.threads.sendLandsThenThrows = false;
    f.threads.rows.length = 0; // the marker cannot be found
    await sweepQueueStarts(f.bb, f.store);
    expect(comments(f, a).filter((body) => body.includes("could not be confirmed"))).toHaveLength(0);
    f.db.prepare("UPDATE queue_starts SET attempted_at='2000-01-01T00:00:00.000Z'").run();
    await sweepQueueStarts(f.bb, f.store); await sweepQueueStarts(f.bb, f.store);
    expect(comments(f, a).filter((body) => body.includes("could not be confirmed"))).toHaveLength(1);
    expect(startRows(f).map((row) => row.state)).toEqual(["unknown"]);
  });

  it("refuses a new start while one is in flight or unknown even after the card was removed and queued again", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, a)).rejects.toThrow();
    f.threads.sendLandsThenThrows = false;
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    await queue(f, a);
    await expect(startThread(f, a)).rejects.toThrow(/unknown outcome.*--resolve/);
    f.db.prepare("UPDATE queue_starts SET state='sending'").run();
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    await queue(f, a);
    await expect(startThread(f, a)).rejects.toThrow(/already in progress or was sent|was sent/);
    expect(f.threads.sends).toBe(1);
  });

  it("keeps the two launch paths apart: a scheduled start blocks a manual one, and a start in flight, unknown or sent blocks scheduling", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await queue(f, a); await queue(f, b, { thread: "thr_other" });
    await f.schedule("+10m", f.gate, MANAGER, b.id);
    await expect(startThread(f, b)).rejects.toThrow(/has a scheduled start/);
    await expect(f.call("changeScheduledStart", { taskId: b.id, at: "+20m", actor: MANAGER })).resolves.toBeDefined();
    // A start in flight stops a due scheduled start from being claimed, and scheduling is refused in every live state.
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, a)).rejects.toThrow();
    f.threads.sendLandsThenThrows = false;
    await expect(f.schedule("+10m", f.gate, MANAGER, a.id)).rejects.toThrow(/to thr_exec has an unknown outcome.*a scheduled start cannot be set/);
    f.db.prepare("UPDATE queue_starts SET state='sending'").run();
    await expect(f.schedule("+10m", f.gate, MANAGER, a.id)).rejects.toThrow(/in progress/);
    f.db.prepare("UPDATE scheduled_starts SET state='canceled'").run();
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,parent_thread_id,created_at,updated_at) VALUES ('s_due',?,?,'2000-01-01T00:00:00.000Z','spawn_gate','[]','thr_x','scheduled','thr_x','2000-01-01T00:00:00.000Z','2000-01-01T00:00:00.000Z')").run(a.id, f.tracker.id);
    expect(claimDue(f.db, new Date().toISOString())).toBeUndefined();
    expect(getStart(f.db, "s_due")!.state).toBe("scheduled");
    f.db.prepare("UPDATE scheduled_starts SET state='canceled'").run();
    f.db.prepare("UPDATE queue_starts SET state='sent'").run();
    await expect(f.schedule("+10m", f.gate, MANAGER, a.id)).rejects.toThrow(/was already started in thr_exec|was sent; its exact input is not yet confirmed finished/);
  });

  it("confirms late: moves nothing and comments when the card was closed, moved to another project or queued elsewhere", async () => {
    const f = fixture();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
    const [closed, moved, requeued, same] = [f.card("Closed", "todo"), f.card("Moved", "todo"), f.card("Requeued", "todo"), f.card("Same", "todo")];
    for (const card of [closed, moved, requeued, same]) {
      await queue(f, card, { thread: `thr_${card.key.toLowerCase().replace("-", "")}` });
    }
    f.threads.sendLandsThenThrows = true;
    for (const card of [closed, moved, requeued, same]) await expect(startThread(f, card)).rejects.toThrow();
    f.threads.sendLandsThenThrows = false;
    f.store.tasks.updateTask(closed.id, { status: "done", statusLog: { by: "Owner" } });
    f.store.tasks.moveTaskToProject(moved.id, other.id);
    await f.call("queueRemove", { taskId: requeued.id, actor: "owner" });
    await queue(f, requeued, { thread: "thr_elsewhere" });
    f.threads.rows.length = 0;
    f.threads.rows.push(...[]);
    // The markers are in each session's history again, as they would be after a delivery.
    for (const row of f.db.prepare<[], { marker: string; thread_id: string }>("SELECT marker, thread_id FROM queue_starts").all()) f.threads.dispatch(`seed ${row.marker}`, row.thread_id);
    await sweepQueueStarts(f.bb, f.store);
    expect(startRows(f).map((row) => row.state)).toEqual(["sent", "sent", "sent", "sent"]);
    for (const card of [closed, moved, requeued]) expect(comments(f, card).some((body) => /was confirmed late; check that session/.test(body))).toBe(true);
    expect(status(f, closed)).toBe("done");
    expect(status(f, moved)).toBe("todo");
    expect(status(f, requeued)).toBe("todo");
    expect(rowOf(f.db, requeued.id)).toMatchObject({ thread_id: "thr_elsewhere" });
    expect(comments(f, same).some((body) => /confirmed late/.test(body))).toBe(false);
    expect(status(f, same)).toBe("in_progress");
  });
});

describe("a start whose card changed while it was in flight or unknown", () => {
  const places = (f: F, task: { id: string }) => { const row = rowOf(f.db, task.id); return row ? { thread_id: row.thread_id, position: row.position } : undefined; };
  const linked = (f: F, task: { id: string }) => f.store.tasks.listTaskThreads(task.id).length;
  /** Starts the card with its send held, so the test can change the card before the answer comes back. */
  const inFlight = async (f: F, task: { id: string }) => {
    let release!: () => void;
    f.threads.sendGate = new Promise<void>((resolve) => { release = resolve; });
    const result = startThread(f, task).catch((error: unknown) => error);
    await vi.waitFor(() => expect(startRows(f)).toHaveLength(1));
    return { release, result };
  };

  it("leaves a card that was removed and added again to the same executor alone when the unknown start is resolved sent", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, a)).rejects.toThrow();
    f.threads.sendLandsThenThrows = false;
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    await queue(f, a);
    await f.call("resolveQueueStart", { taskId: a.id, outcome: "sent", actor: MANAGER });
    expect(startRows(f).map((row) => row.state)).toEqual(["sent"]);
    expect(status(f, a)).toBe("todo");
    expect(places(f, a)).toEqual({ thread_id: EXEC, position: 1 });
    expect(linked(f, a)).toBe(0);
    expect(comments(f, a).some((body) => /was confirmed late; check that session/.test(body))).toBe(true);
    expect(comments(f, a).some((body) => body.includes("Dispatched to existing thread"))).toBe(false);
  });

  it("does not move a card that was queued elsewhere while its send was in flight, records sent and comments", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    const flight = await inFlight(f, a);
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    await queue(f, a, { thread: "thr_elsewhere" });
    flight.release();
    expect(await flight.result).toMatchObject({ queueStart: { state: "sent" } });
    expect(startRows(f).map((row) => row.state)).toEqual(["sent"]);
    expect(status(f, a)).toBe("todo");
    expect(places(f, a)).toEqual({ thread_id: "thr_elsewhere", position: 1 });
    expect(linked(f, a)).toBe(0);
    expect(comments(f, a).some((body) => /was sent, but the card changed meanwhile.*check that session/.test(body))).toBe(true);
  });

  it("does not move a card that was removed and added again to the same executor while its send was in flight", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    const flight = await inFlight(f, a);
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    await queue(f, a);
    flight.release();
    expect(await flight.result).toMatchObject({ queueStart: { state: "sent" } });
    expect(status(f, a)).toBe("todo");
    expect(places(f, a)).toEqual({ thread_id: EXEC, position: 1 });
    expect(comments(f, a).some((body) => /changed meanwhile/.test(body))).toBe(true);
  });

  it("does not move or link a card that changed project while its send was in flight", async () => {
    const f = fixture();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
    const a = f.card("A", "todo");
    await queue(f, a);
    const flight = await inFlight(f, a);
    f.store.tasks.moveTaskToProject(a.id, other.id);
    flight.release();
    expect(await flight.result).toMatchObject({ queueStart: { state: "sent" } });
    expect(startRows(f).map((row) => row.state)).toEqual(["sent"]);
    expect(f.store.tasks.getTask(a.id)!.projectId).toBe(other.id);
    expect(status(f, a)).toBe("todo");
    expect(linked(f, a)).toBe(0);
    expect(comments(f, a).some((body) => /changed meanwhile/.test(body))).toBe(true);
  });

  it("still moves and links the card on the normal path", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    const flight = await inFlight(f, a);
    flight.release();
    expect(await flight.result).toMatchObject({ queueStart: { state: "sent" } });
    expect(status(f, a)).toBe("in_progress");
    expect(linked(f, a)).toBe(1);
    expect(comments(f, a).some((body) => /changed meanwhile/.test(body))).toBe(false);
  });
});

describe("scheduling a queued card", () => {
  it("is for the manager and the owner only; a schedule set before queuing stays", async () => {
    const f = fixture();
    const [a, b, c] = [f.card("A", "todo"), f.card("B", "todo"), f.card("C", "todo")];
    await f.schedule("+10m", f.gate, "thr_setter", c.id);
    await queue(f, a); await queue(f, c, { thread: "thr_other" });
    await expect(f.schedule("+10m", f.gate, "thr_setter", a.id)).rejects.toThrow(new RegExp(`${a.key} is queued for thr_exec; only the manager or the owner can schedule it`));
    await expect(f.call("changeScheduledStart", { taskId: c.id, at: "+30m", actor: "thr_setter" })).rejects.toThrow(/only the manager or the owner can schedule it/);
    await expect(f.schedule("+10m", f.gate, MANAGER, a.id)).resolves.toBeDefined();
    await expect(f.call("changeScheduledStart", { taskId: c.id, at: "+30m", actor: MANAGER })).resolves.toBeDefined();
    await f.call("startNow", { taskId: b.id, launch: f.gate, actor: "thr_setter" }); // a card in no queue is not restricted
    f.db.prepare("DELETE FROM attention_manager").run();
    await expect(f.schedule("+10m", f.gate, "owner", a.id)).rejects.toThrow(/already has a scheduled start/);
  });

  it("launches at its time, leaves the queue with cause scheduled, messages nobody in the queue and reminds about the next card", async () => {
    const f = fixture();
    const [a, b, c] = [f.card("A", "todo"), f.card("B", "todo"), f.card("C", "todo")];
    await queue(f, a); await queue(f, b); await queue(f, c);
    await f.schedule("+10m", f.gate, MANAGER, a.id);
    await sweep(f);
    expect(toManager(f)).toHaveLength(0); // scheduled: no reminder
    await expect(startThread(f, a)).rejects.toThrow(/has a scheduled start/);
    f.due(undefined, a.id);
    await f.sweep();
    expect((await f.info(a.id))!.state).toBe("launched");
    expect(f.db.prepare<[string], { cause: string }>("SELECT cause FROM task_queue_log WHERE task_id=? AND action='remove'").get(a.id)).toEqual({ cause: "scheduled" });
    expect(rowOf(f.db, a.id)).toBeUndefined();
    expect(toExecutor(f)).toHaveLength(0);
    await sweep(f);
    expect(toManager(f)).toHaveLength(1);
    expect(toManager(f)[0]!.text).toContain(`[${b.key}]`);
  });

  it("removes a queued second card whose scheduled start launches, with cause scheduled", async () => {
    const f = fixture();
    const [a, b] = [f.card("A", "in_progress"), f.card("B", "todo")];
    await queue(f, a); await queue(f, b);
    await f.schedule("+10m", f.gate, MANAGER, b.id);
    f.due(undefined, b.id);
    await f.sweep();
    expect(f.db.prepare<[string], { cause: string }>("SELECT cause FROM task_queue_log WHERE task_id=? AND action='remove'").get(b.id)).toEqual({ cause: "scheduled" });
    expect(toExecutor(f)).toHaveLength(0);
  });

  it("insertStart refuses an agent too, not only the RPC", () => {
    const f = fixture();
    const a = f.card("A", "todo");
    f.db.prepare("INSERT INTO task_queue(task_id, project_id, thread_id, position, added_by, added_at) VALUES (?,?,?,1,'owner',?)").run(a.id, f.tracker.id, EXEC, new Date().toISOString());
    expect(() => insertStart(f.db, { taskId: a.id, startAt: "2030-01-01T00:00:00.000Z", launch: { mode: "spawn_gate", args: [] }, setter: "thr_setter", parentThreadId: "thr_setter" })).toThrow(/only the manager or the owner can schedule it/);
  });
});

describe("waiting lines for an executor queue", () => {
  it("shows why each card waits, and what became of the first card's reminder", async () => {
    const f = fixture();
    const [a, b, c, d] = [f.card("A", "in_progress"), f.card("B", "todo"), f.card("C", "todo"), f.card("D", "todo")];
    const blocker = f.card("Blocker", "in_progress");
    dependsOn(f, c, blocker);
    await queue(f, a); await queue(f, b); await queue(f, c); await queue(f, d);
    await f.schedule("+10m", f.gate, MANAGER, d.id);
    expect(await waiting(f)).toEqual({ [a.key]: null, [b.key]: "behind_head", [c.key]: "blocked", [d.key]: "scheduled" });
    review(f, a);
    expect(await waiting(f)).toEqual({ [b.key]: "ready", [c.key]: "blocked", [d.key]: "scheduled" });
    const list = await f.call("queueList", { threadId: EXEC });
    expect(list.queues[0].entries.find((entry: any) => entry.key === c.key).waiting).toMatchObject({
      detail: `blocked by ${blocker.key} (in_progress)`,
      blockers: [{ key: blocker.key, status: "in_progress" }],
    });
    expect(list.queues[0].entries.find((entry: any) => entry.key === d.key).waiting.detail).toMatch(/^scheduled for .+: it starts in a new session then$/);
    await sweep(f);
    expect((await waiting(f))[b.key]).toBe("reminded");
    expect(await queueWaitingFor(f.bb, [b.id])).toSatisfy((map: Map<string, { reason: string }>) => map.get(b.id)?.reason === "reminded");
    const meta = (await f.call("listTaskCardMeta", { taskIds: [b.id] })).metadata[0];
    expect(meta.queue).toMatchObject({ kind: "executor", threadId: EXEC, position: 1, waiting: { reason: "reminded" } });
    const shown = JSON.parse((await f.run(["show", b.key, "--json"])).stdout);
    expect(shown.queue.waiting.reason).toBe("reminded");
    expect(executorHead(f.db, f.tracker.id, EXEC)?.taskId).toBe(b.id);
  });

  it("has no head while a start to the session is in flight or sent", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await queue(f, a);
    expect(executorHead(f.db, f.tracker.id, EXEC)?.taskId).toBe(a.id);
    f.store.tasks.updateProject(f.tracker.id, { planning: "required" });
    await startThread(f, a);
    expect(executorHead(f.db, f.tracker.id, EXEC)).toBeUndefined();
  });
});
