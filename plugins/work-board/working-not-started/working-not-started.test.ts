import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { MANAGER } from "../attention/fixtures";
import { fixture, fixtures } from "../schedule/fixture";
import { receiptPolling } from "../steer";
import { BATCH, COOLDOWN_MS, DISCOVERY_RESERVE, GRACE_MS, MAX_GAP_MS, selectBatch, sweepWorkingNotStarted, workingNotStartedReport } from "./service";

const MINUTE = 60_000;
const START = Date.parse("2026-12-01T10:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  receiptPolling.tries = 1; receiptPolling.delayMs = 0;
});
afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof fixture>;
interface Session { active: boolean; status?: string; turn: string; focus?: string | null; parent?: string; brief?: string; briefFails?: boolean }

/** A world of sessions behind the thread reads: running or not, the turn they are in, the card a turn was dispatched for, and their first brief. */
function world(f: F) {
  const sessions = new Map<string, Session>();
  const base = f.threads.sdk.threads;
  const shape = async (threadId: string) => {
    const original = await base.get({ threadId });
    const s = sessions.get(threadId);
    return s ? { ...original, status: s.status ?? (s.active ? "active" : "idle"), runtime: { ...original.runtime, displayStatus: s.active ? "active" : "idle" }, ...(s.parent ? { parentThreadId: s.parent } : {}) } : original;
  };
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => shape(threadId));
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds: string[] }) => Promise.all(threadIds.map(shape)));
  f.harness.sdk.stub("threads.interactions.list", async () => []);
  f.harness.sdk.stub("threads.events.list", async (args: { threadId: string; types: string[]; order?: string; limit?: string; beforeSeq?: string }) => {
    const s = sessions.get(args.threadId);
    if (s && args.types.includes("turn/input/accepted") && args.types.includes("turn/completed") && args.limit === "1") return s.active ? [{ seq: 20, type: "turn/input/accepted", scope: { kind: "turn", turnId: s.turn }, data: { clientRequestId: `req_${s.turn}` } }] : [];
    // The focus read looks before the accepted turn (seq 20); the receipt search reads other pages.
    if (s && args.types.includes("client/turn/requested") && args.order === "desc" && args.beforeSeq === "20") return [{ seq: 19, type: "client/turn/requested", data: { requestId: `req_${s.turn}`, input: [{ type: "text", text: s.focus ? `<!-- work-board-task:${s.focus} -->\nGo` : "Go" }] } }];
    if (s && args.types.includes("client/turn/requested") && args.order === "asc") {
      if (s.briefFails) throw new Error("history unavailable");
      return s.brief ? [{ seq: 1, type: "client/turn/requested", data: { requestId: "req_first", input: [{ type: "text", text: s.brief }] } }] : [];
    }
    return base.events.list(args as never);
  });
  return {
    sessions,
    set(threadId: string, patch: Partial<Session>) { sessions.set(threadId, { active: false, turn: "t1", ...sessions.get(threadId), ...patch }); },
  };
}
type W = ReturnType<typeof world>;
/** Deliveries queue behind a running turn, as they do for a busy session. */
const make = (): [F, W] => { const f = fixture(); f.threads.sendMode = "queue"; return [f, world(f)]; };

const card = (f: F, title: string, status = "todo") => f.store.tasks.createTask({ projectId: f.tracker.id, title, status });
const attach = (f: F, task: { id: string }, threadId: string, linkOrigin: string | null, presetName = "Agent") =>
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId, title: threadId, presetName, liveStatus: "working", linkOrigin: linkOrigin as never });
/** Detaches a session the way the CLI does: the link goes and a system comment records it. */
const detach = (f: F, task: { id: string }, threadId: string) => {
  const link = f.store.tasks.listTaskThreads(task.id).find((item) => item.threadId === threadId)!;
  f.store.tasks.deleteTaskThread(link.id);
  f.db.prepare("INSERT INTO comments(id, task_id, kind, author_name, body, created_at) VALUES (?, ?, 'system', 'Work Board', ?, ?)").run(`c_${Math.random()}`, task.id, `Thread detached (manual): @thread:${threadId}`, new Date().toISOString());
};
const gateFor = (f: F, threadId: string) => {
  registerDispatchGate(f.bb);
  const decide = f.harness.registrations.hooks["message.dispatch"]!;
  return () => decide(makeMessageDispatchHookContext({ thread: { id: threadId }, attempt: "start-turn", queuedMessages: f.threads.rows.filter((row) => row.threadId === threadId).map((row) => ({ id: row.id, content: row.content, originPluginId: row.originPluginId, senderThreadId: null })) }));
};
const parentLink = (f: F, task: { id: string }, threadId: string) => attach(f, task, threadId, "parent", "Parent thread");
const mode = (f: F, value: string | null) => f.call("config.set", { projectId: f.tracker.id, key: "workingNotStartedMode", value });
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
const sweep = (f: F) => sweepWorkingNotStarted(f.bb, f.store);
/** Sweeps once a minute for `minutes`. */
async function run(f: F, minutes: number, each?: (minute: number) => void) {
  for (let minute = 1; minute <= minutes; minute++) { advance(MINUTE); each?.(minute); await sweep(f); }
}
/** The first sweep opens the stay; after it the card has to stay qualified for the grace. */
const reach = async (f: F) => { await sweep(f); await run(f, GRACE_MS / MINUTE); };
const reminders = (f: F) => f.db.prepare<[], any>("SELECT * FROM wns_reminders ORDER BY created_at, rowid").all();
const queued = (f: F, threadId: string) => f.threads.rows.filter((row) => row.threadId === threadId && f.threads.text(row).includes("work-board-working-not-started")).map((row) => f.threads.text(row));
/** The recipient's turn took every queued reminder: what the gate records when it lets one through. */
const admit = (f: F) => f.db.prepare("UPDATE wns_reminders SET admitted_at=confirmed_at, waiting=0 WHERE confirmed_at IS NOT NULL AND admitted_at IS NULL").run();
/** A reminder read and gone from the queue. */
const read = (f: F) => { admit(f); f.threads.rows.splice(0); };
const stays = (f: F) => f.db.prepare<[], any>("SELECT * FROM wns_stays").all();

/** The ordinary case: a delegated worker, executing this very card. */
function executorCard(f: F, w: W, title = "A", status = "todo") {
  const task = card(f, title, status);
  attach(f, task, "thr_exec", "delegate_existing");
  w.set("thr_exec", { active: true, focus: task.id });
  return task;
}

describe("the setting", () => {
  it("is off by default, validated, changed one key at a time and per project", async () => {
    const f = fixture();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
    expect((await f.call("config.get", { projectId: f.tracker.id })).values).toMatchObject({ workingNotStartedMode: "off" });
    await expect(mode(f, "always")).rejects.toThrow(/off, measure, remind/);
    await expect(mode(f, "measure")).resolves.toMatchObject({ value: "measure" });
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "workingNotStartedMode" })).toMatchObject({ values: { workingNotStartedMode: "measure" } });
    expect((await f.call("config.get", { projectId: other.id })).values).toMatchObject({ workingNotStartedMode: "off" });
    await expect(mode(f, null)).resolves.toMatchObject({ value: "off" });
  });

  it("leaves an off project out of observation and delivery altogether", async () => {
    const [f, w] = make();
    executorCard(f, w);
    await reach(f);
    expect(stays(f)).toEqual([]);
    expect(reminders(f)).toEqual([]);
    expect(f.db.prepare("SELECT count(*) AS n FROM wns_day_stats").get()).toEqual({ n: 0 });
    expect(f.threads.sends).toBe(0);
  });
});

describe("a verified executor", () => {
  it("is reminded, queued and never steered, once the card stayed worked on for the grace; the card is named, linked, and the status left to it", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    const send = vi.spyOn(f.threads.sdk.threads, "send");
    await sweep(f);
    await run(f, GRACE_MS / MINUTE - 1);
    expect(reminders(f)).toEqual([]);
    await run(f, 1);
    expect(queued(f, "thr_exec")).toHaveLength(1);
    const text = queued(f, "thr_exec")[0]!;
    expect(text).toContain(`[${a.key}](/plugins/work-board/work-board/task/${a.key})`);
    expect(text).toMatch(/is in Todo/);
    expect(text).toContain(`bb work-board update ${a.key} --status <status>`);
    expect(text).toMatch(/yours to choose/);
    expect(send.mock.calls.every(([input]) => (input as { mode?: string }).mode === "queue-if-active")).toBe(true);
    expect(reminders(f)).toMatchObject([{ cause: "working_not_started", kind: "executor", status: "todo", recipient: "thr_exec", state: "sent" }]);
    expect(f.threads.rows.filter((row) => row.threadId === MANAGER)).toEqual([]);
  });

  it("sends nothing for a short burst, a card moved during the grace, or a stay that was interrupted, changed turn or went unreadable", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await sweep(f);
    await run(f, 9);
    w.set("thr_exec", { active: false }); // interrupted at minute 9
    await run(f, 1);
    expect(stays(f)).toEqual([]);
    w.set("thr_exec", { active: true });
    await run(f, 9);
    w.set("thr_exec", { turn: "t2" }); // a new turn restarts the grace, not the stay
    await run(f, 9);
    expect(reminders(f)).toEqual([]);
    w.sessions.get("thr_exec")!.briefFails = true;
    f.harness.sdk.stub("threads.list", async () => { throw new Error("outage"); });
    await run(f, 1); // an unreadable read breaks the run
    expect(stays(f)).toEqual([]);
    expect(reminders(f)).toEqual([]);
    expect(f.db.prepare("SELECT unknown FROM wns_day_stats").get()).toEqual({ unknown: 1 });
  });

  it("is not reminded when the card moved during the grace", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await sweep(f);
    await run(f, 5);
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    await run(f, 10);
    expect(reminders(f)).toEqual([]);
    expect(stays(f)).toEqual([]);
  });

  it("does not take a card whose status is a work status, closed, archived, an epic, or with only an epic's children working", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    for (const status of ["in_progress", "in_review", "done", "canceled"]) { const t = card(f, status, status); attach(f, t, `thr_${status}`, "delegate_existing"); w.set(`thr_${status}`, { active: true, focus: t.id }); }
    const archived = executorCard(f, w, "Archived");
    f.db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(new Date().toISOString(), archived.id);
    const epic = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Epic", status: "todo", type: "epic" } as never);
    attach(f, epic, "thr_epic", "delegate_existing"); w.set("thr_epic", { active: true, focus: epic.id });
    const child = card(f, "Child", "in_progress");
    f.store.tasks.updateTask(child.id, { epicId: epic.id } as never);
    await reach(f);
    expect(reminders(f)).toEqual([]);
    expect(stays(f).filter((stay) => stay.task_id !== archived.id)).toEqual([]);
  });

  it("requires the session's turn to focus the card, or no focus with the card as its only assigned one", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = card(f, "A"), b = card(f, "B");
    attach(f, a, "thr_exec", "delegate_existing");
    w.set("thr_exec", { active: true, focus: b.id }); // explicitly on another card
    await reach(f);
    expect(stays(f)).toEqual([]);
    w.set("thr_exec", { focus: null, turn: "t2" }); // no focus, one assigned card
    advance(2000); // past the one-second sampling cache
    await sweep(f);
    expect(stays(f)).toMatchObject([{ task_id: a.id, kind: "executor" }]);
    attach(f, b, "thr_exec", "delegate_existing"); // now two assigned cards and no focus
    await run(f, 1);
    expect(stays(f)).toEqual([]);
    w.set("thr_exec", { focus: a.id, turn: "t3" }); // matching focus per card
    await run(f, 1);
    expect(stays(f)).toMatchObject([{ task_id: a.id }]);
  });

  it("does not count a session attached for another role, a competing worker, the manager, or a session that cannot be told apart", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const reviewed = card(f, "Reviewed");
    attach(f, reviewed, "thr_reviewer", "discovery");
    f.db.prepare("INSERT INTO task_plan_reviews(task_id, version, reviewer_kind, reviewer_thread, submitted_at, outcome) VALUES (?,1,'thread','thr_reviewer',?,'pending')").run(reviewed.id, new Date().toISOString());
    w.set("thr_reviewer", { active: true, focus: reviewed.id });
    const competing = card(f, "Competing");
    attach(f, competing, "thr_one", "delegate_existing"); attach(f, competing, "thr_two", "delegate_existing");
    w.set("thr_one", { active: true, focus: competing.id }); w.set("thr_two", { active: true, focus: competing.id });
    const managed = card(f, "Managed");
    attach(f, managed, MANAGER, "delegate_existing");
    w.set(MANAGER, { active: true, focus: managed.id });
    await reach(f);
    expect(stays(f)).toEqual([]);
    expect(reminders(f)).toEqual([]);
  });
});

describe("an inherited Parent thread link", () => {
  it("makes a parent reminder, not an executor one, when the linked session works on something else", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = card(f, "A", "backlog");
    parentLink(f, a, "thr_lead");
    w.set("thr_lead", { active: true, focus: null });
    await reach(f);
    expect(reminders(f)).toMatchObject([{ kind: "parent", recipient: "thr_lead", status: "backlog", state: "sent", cause: "working_not_started" }]);
    const text = queued(f, "thr_lead")[0]!;
    expect(text).toContain(`bb work-board update ${a.key} --status <status>`);
    expect(text).toContain(`bb work-board detach ${a.key}`);
    expect(text).toMatch(/parent thread/);
  });

  it("is sent to the manager only when the manager is itself the linked parent", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = card(f, "A");
    parentLink(f, a, MANAGER);
    w.set(MANAGER, { active: true, focus: null });
    await reach(f);
    expect(reminders(f)).toMatchObject([{ kind: "parent", recipient: MANAGER }]);
    const other = card(f, "B");
    attach(f, other, "thr_worker", "delegate_existing");
    w.set("thr_worker", { active: false });
    await run(f, 12);
    expect(reminders(f).filter((row) => row.task_id === other.id)).toEqual([]);
  });

  it("is the executor's reminder when the parent has positive evidence for this very card, and the manager is never promoted", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = card(f, "A");
    parentLink(f, a, "thr_lead");
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,thread_id,created_at,updated_at) VALUES ('s1',?,?,?,'spawn_gate','[]','owner','launched','thr_lead',?,?)").run(a.id, f.tracker.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    w.set("thr_lead", { active: true, focus: a.id });
    await reach(f);
    expect(reminders(f)).toMatchObject([{ kind: "executor", recipient: "thr_lead" }]);
    const b = card(f, "B");
    parentLink(f, b, MANAGER);
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,thread_id,created_at,updated_at) VALUES ('s2',?,?,?,'spawn_gate','[]','owner','launched',?,?,?)").run(b.id, f.tracker.id, new Date().toISOString(), MANAGER, new Date().toISOString(), new Date().toISOString());
    w.set(MANAGER, { active: true, focus: b.id });
    await run(f, 12);
    expect(reminders(f).filter((row) => row.task_id === b.id)).toMatchObject([{ kind: "parent", recipient: MANAGER }]);
  });

  it("stays a link reminder, never an executor one, when a different live executor is resolved, even an idle one", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = card(f, "A");
    attach(f, a, "thr_exec", "delegate_existing");
    w.set("thr_exec", { active: false }); // the card's live executor, idle between turns
    parentLink(f, a, "thr_lead");
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,thread_id,created_at,updated_at) VALUES ('s1',?,?,?,'spawn_gate','[]','owner','launched','thr_lead',?,?)").run(a.id, f.tracker.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    w.set("thr_lead", { active: true, focus: a.id }); // focused, with a recorded launch: evidence that would promote it alone
    await reach(f);
    expect(reminders(f)).toMatchObject([{ kind: "parent", recipient: "thr_lead" }]);
    expect(queued(f, "thr_exec")).toEqual([]);
    // Without the other executor the same parent is an executor.
    const b = card(f, "B");
    parentLink(f, b, "thr_lead2");
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,thread_id,created_at,updated_at) VALUES ('s2',?,?,?,'spawn_gate','[]','owner','launched','thr_lead2',?,?)").run(b.id, f.tracker.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    w.set("thr_lead2", { active: true, focus: b.id });
    await run(f, 12);
    expect(reminders(f).filter((row) => row.task_id === b.id)).toMatchObject([{ kind: "executor", recipient: "thr_lead2" }]);
  });

  it("is a first work brief naming this card and a configured holder role that makes the parent an executor", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    await f.call("config.set", { projectId: f.tracker.id, key: "executorHolderRoles", value: ["impl"] });
    const a = card(f, "A");
    parentLink(f, a, "thr_lead");
    w.set("thr_lead", { active: true, focus: a.id, brief: `card=${a.key} role=impl` });
    await reach(f);
    expect(reminders(f)).toMatchObject([{ kind: "executor" }]);
    const b = card(f, "B");
    parentLink(f, b, "thr_lead2");
    w.set("thr_lead2", { active: true, focus: b.id, brief: `card=${b.key} role=lead` });
    await run(f, 12);
    expect(reminders(f).filter((row) => row.task_id === b.id)).toMatchObject([{ kind: "parent" }]);
  });

  it("is dropped for ambiguity, a plan reviewer, a competing worker, or an unreadable brief; and an executor takes priority", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const two = card(f, "Two");
    parentLink(f, two, "thr_p1"); parentLink(f, two, "thr_p2");
    w.set("thr_p1", { active: true }); w.set("thr_p2", { active: true });
    const reviewer = card(f, "Reviewer");
    parentLink(f, reviewer, "thr_rev");
    f.db.prepare("INSERT INTO task_plan_reviews(task_id, version, reviewer_kind, reviewer_thread, submitted_at, outcome) VALUES (?,1,'thread','thr_rev',?,'pending')").run(reviewer.id, new Date().toISOString());
    w.set("thr_rev", { active: true });
    const compete = card(f, "Compete");
    parentLink(f, compete, "thr_p3"); attach(f, compete, "thr_helper", "discovery");
    w.set("thr_p3", { active: true }); w.set("thr_helper", { active: true, focus: compete.id });
    const unreadable = card(f, "Unreadable");
    parentLink(f, unreadable, "thr_p4"); attach(f, unreadable, "thr_h2", "discovery");
    w.set("thr_p4", { active: true }); w.set("thr_h2", { active: true, briefFails: true });
    const both = executorCard(f, w, "Both");
    parentLink(f, both, "thr_p5"); w.set("thr_p5", { active: true });
    await reach(f);
    expect(stays(f).map((stay) => [stay.task_id === both.id, stay.kind])).toEqual([[true, "executor"]]);
  });

  it("is withdrawn from the queue once the link or the recipient changed, or an executor now stands in for it, but not when a turn ends", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = card(f, "A");
    parentLink(f, a, "thr_lead");
    w.set("thr_lead", { active: true });
    await reach(f);
    registerDispatchGate(f.bb);
    const decide = f.harness.registrations.hooks["message.dispatch"]!;
    const ctx = () => makeMessageDispatchHookContext({ thread: { id: "thr_lead" }, attempt: "start-turn", queuedMessages: f.threads.rows.filter((row) => row.threadId === "thr_lead").map((row) => ({ id: row.id, content: row.content, originPluginId: row.originPluginId, senderThreadId: null })) });
    w.set("thr_lead", { active: false }); // the turn ended: the notice still stands for the next input
    expect(await decide(ctx())).toEqual({ action: "proceed" });
    expect(f.db.prepare("SELECT waiting, admitted_at FROM wns_reminders").get()).toMatchObject({ waiting: 0 });
    f.threads.addRow("thr_lead", f.threads.text(f.threads.rows[0]!), "work-board");
    attach(f, a, "thr_new", "delegate_existing"); w.set("thr_new", { active: true, focus: a.id });
    expect(await decide(ctx())).toMatchObject({ action: "wait" });
  });
});

describe("the sampling gap", () => {
  it("restarts the grace when two observations are more than 150 seconds apart", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    executorCard(f, w);
    await sweep(f);
    await run(f, 8);
    advance(MAX_GAP_MS + 1000); // a gap: not joined, not charged
    await sweep(f);
    await run(f, 8); // 16 minutes after the first observation, but only 8 after the gap
    expect(reminders(f)).toEqual([]);
    await run(f, 2);
    expect(reminders(f)).toHaveLength(1);
  });

  it("joins two observations exactly at the gap limit", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    executorCard(f, w);
    await sweep(f);
    for (let step = 0; step < 6; step++) { advance(MAX_GAP_MS); await sweep(f); }
    expect(f.db.prepare("SELECT sum(ms) AS ms FROM wns_day_cards").get()).toEqual({ ms: 6 * MAX_GAP_MS });
    expect(reminders(f)).toHaveLength(1);
  });
});

describe("the sweep's batches", () => {
  it("reads every card in turn when a stable prefix of more than a batch does not qualify, and keeps the gap rule for a qualifying card", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    // The idle prefix sorts first and fills a whole batch; the working card is created last.
    const idle = Array.from({ length: BATCH }, (_, index) => { const t = card(f, `Idle ${index}`); attach(f, t, "thr_idle", "delegate_existing"); return t; });
    const last = executorCard(f, w, "Last");
    await sweep(f);
    expect(stays(f)).toEqual([]);
    expect(f.db.prepare("SELECT count(*) AS n FROM wns_sampled").get()).toEqual({ n: BATCH });
    advance(MINUTE);
    await sweep(f);
    expect(stays(f)).toMatchObject([{ task_id: last.id, kind: "executor" }]);
    // The next batch is the sampled-first rotation again: the card is read every other sweep here, past the 150 s gap, so its run restarts instead of being joined.
    advance(MINUTE); await sweep(f);
    advance(MINUTE); await sweep(f);
    expect(stays(f)[0]!.grace_since).toBe(stays(f)[0]!.started_at);
    expect(idle.length).toBe(BATCH);
    // A project that leaves the setting drops the sampling record.
    await mode(f, "off");
    expect(f.db.prepare("SELECT count(*) AS n FROM wns_sampled").get()).toEqual({ n: 0 });
  });
});

describe("open stays and discovery in one sweep", () => {
  it("reads open stays every sweep and still reserves slots for discovery", () => {
    const f = fixture();
    const candidates = Array.from({ length: 400 }, (_, index) => ({ id: `t${String(index).padStart(3, "0")}`, projectId: f.tracker.id, key: `K-${index}`, status: "todo" }));
    const stay = (id: string, at: string) => f.db.prepare("INSERT INTO wns_stays(task_id, project_id, task_key, stay_id, kind, status, recipient, link_id, turn_key, started_at, grace_since, observed_at) VALUES (?,?,?,?,'executor','todo','thr_x','l','t',?,?,?)").run(id, f.tracker.id, id, `s_${id}`, at, at, at);
    // 90 open stays: only the least recently observed 70 are reserved, the rest of the batch is discovery.
    for (let index = 0; index < 90; index++) stay(candidates[300 + index]!.id, `2026-12-01T10:${String(index % 60).padStart(2, "0")}:00.000Z`);
    const batch = selectBatch(f.db, f.tracker.id, candidates);
    expect(batch).toHaveLength(BATCH);
    const open = batch.filter((card) => Number(card.id.slice(1)) >= 300 && Number(card.id.slice(1)) < 390);
    expect(open).toHaveLength(BATCH - DISCOVERY_RESERVE);
    expect(batch.length - open.length).toBe(DISCOVERY_RESERVE);
    // Few stays: all of them, and the rest is discovery.
    f.db.prepare("DELETE FROM wns_stays").run();
    for (let index = 0; index < 5; index++) stay(candidates[390 + index]!.id, "2026-12-01T10:00:00.000Z");
    const few = selectBatch(f.db, f.tracker.id, candidates);
    expect(few.filter((card) => Number(card.id.slice(1)) >= 390 && Number(card.id.slice(1)) < 395)).toHaveLength(5);
    expect(few).toHaveLength(BATCH);
  });

  it("completes the grace of a qualifying card among more than 200 candidates while discovery keeps advancing", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    for (let index = 0; index < 250; index++) { const t = card(f, `Idle ${index}`); attach(f, t, "thr_idle", "delegate_existing"); }
    const last = executorCard(f, w, "Last");
    // Discovery alone reaches the last card on the third sweep.
    await sweep(f); advance(MINUTE); await sweep(f); advance(MINUTE); await sweep(f);
    expect(stays(f)).toMatchObject([{ task_id: last.id, kind: "executor" }]);
    const opened = stays(f)[0]!.started_at;
    await run(f, GRACE_MS / MINUTE);
    // Read every sweep, so it was never restarted by the gap and the reminder is due.
    expect(stays(f)[0]!.started_at).toBe(opened);
    expect(reminders(f)).toMatchObject([{ task_id: last.id, kind: "executor", state: "sent" }]);
    // Discovery kept rotating through the idle cards behind it.
    const oldest = f.db.prepare<[], { at: string }>("SELECT min(sampled_at) AS at FROM wns_sampled").get()!.at;
    expect(Date.now() - Date.parse(oldest)).toBeLessThanOrEqual(4 * MINUTE);
    expect(f.db.prepare("SELECT count(*) AS n FROM wns_sampled").get()).toEqual({ n: 251 });
  });
});

describe("a queued reminder at the pre-turn gate", () => {
  const gate = (f: F, threadId: string) => {
    registerDispatchGate(f.bb);
    const decide = f.harness.registrations.hooks["message.dispatch"]!;
    return () => decide(makeMessageDispatchHookContext({ thread: { id: threadId }, attempt: "start-turn", queuedMessages: f.threads.rows.filter((row) => row.threadId === threadId).map((row) => ({ id: row.id, content: row.content, originPluginId: row.originPluginId, senderThreadId: null })) }));
  };

  it("is admitted for the executor's next input, even after its turn ended, and marked read", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    executorCard(f, w);
    await reach(f);
    w.set("thr_exec", { active: false });
    expect(await gate(f, "thr_exec")()).toEqual({ action: "proceed" });
    expect(f.db.prepare("SELECT waiting, admitted_at FROM wns_reminders").get()).toMatchObject({ waiting: 0, admitted_at: expect.any(String) });
  });

  it.each([
    ["the card moved", (f: F, a: { id: string }) => { f.store.tasks.updateTask(a.id, { status: "in_progress" }); }],
    ["the card was archived", (f: F, a: { id: string }) => { f.db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(new Date().toISOString(), a.id); }],
    ["the setting was switched off", (f: F) => mode(f, "off")],
    ["the setting went back to Measure only", (f: F) => mode(f, "measure")],
    ["the executor's attachment changed", (f: F, a: { id: string }) => { detach(f, a, "thr_exec"); attach(f, a, "thr_other", "delegate_existing"); }],
  ])("is withdrawn when %s", async (_name, change) => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await reach(f);
    await change(f, a);
    expect(await gate(f, "thr_exec")()).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(f.threads.rows.filter((row) => row.threadId === "thr_exec")).toEqual([]));
  });

  it.each([
    ["the executor's thread went into error", (f: F, w: W) => w.set("thr_exec", { status: "error" })],
    ["the executor's session ended for the card", (f: F) => { f.db.prepare("UPDATE task_threads SET live_status='completed'").run(); }],
  ])("is withdrawn by the sweep's live-executor rules when %s, unlike an ended turn", async (_name, change) => {
    const [f, w] = make();
    await mode(f, "remind");
    executorCard(f, w);
    await reach(f);
    const decide = gate(f, "thr_exec");
    // The turn ending alone is no change: the idle live executor still takes it.
    w.set("thr_exec", { active: false });
    expect(await decide()).toEqual({ action: "proceed" });
    f.threads.addRow("thr_exec", f.threads.text(f.threads.rows[0]!), "work-board");
    f.db.prepare("UPDATE wns_reminders SET admitted_at=NULL, waiting=1").run();
    change(f, w);
    expect(await decide()).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
  });

  it("is withdrawn from a thread that is not its recipient", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    executorCard(f, w);
    await reach(f);
    const row = f.threads.rows[0]!;
    f.threads.addRow("thr_elsewhere", f.threads.text(row), "work-board");
    expect(await gate(f, "thr_elsewhere")()).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
  });
});

describe("the reminder's guards", () => {
  it("waits out the cooldown from the confirmed enqueue, holds while a reminder is unread, and cannot be bypassed by a relink or toggling", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await reach(f);
    expect(reminders(f)).toHaveLength(1);
    // Unread and queued: no second one even after the cooldown.
    await run(f, 59);
    expect(reminders(f)).toHaveLength(1);
    await mode(f, "off"); await mode(f, "remind");
    await run(f, 12);
    expect(reminders(f)).toHaveLength(1);
    detach(f, a, "thr_exec");
    read(f); // the recipient's turn took it and the row left the queue
    await run(f, 1);
    attach(f, a, "thr_exec", "delegate_existing");
    await run(f, 12);
    expect(reminders(f).length).toBeLessThanOrEqual(2);
    expect(Date.parse(reminders(f)[1]?.created_at ?? new Date(START + 10 * COOLDOWN_MS).toISOString()) - Date.parse(reminders(f)[0].confirmed_at)).toBeGreaterThanOrEqual(COOLDOWN_MS);
  });

  it("reminds a parent link once per attachment and status stay", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = card(f, "A");
    parentLink(f, a, "thr_lead");
    w.set("thr_lead", { active: true });
    await reach(f);
    read(f);
    await run(f, 2 * 60);
    expect(reminders(f).filter((row) => row.kind === "parent")).toHaveLength(1);
    // The card leaves and returns: a new status stay.
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    await run(f, 2);
    f.store.tasks.updateTask(a.id, { status: "todo" });
    await run(f, 2 * 60);
    expect(reminders(f).filter((row) => row.kind === "parent")).toHaveLength(2);
  });

  it("never resends a reminder a restart interrupted, and retries only a confirmed non-write", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 });
    await reach(f);
    expect(reminders(f)).toMatchObject([{ state: "pending", attempts: 1 }]);
    expect(queued(f, "thr_exec")).toEqual([]);
    f.threads.sendMode = "queue";
    f.db.prepare("UPDATE wns_reminders SET next_at=NULL").run();
    await run(f, 1);
    expect(reminders(f)).toMatchObject([{ state: "sent", attempts: 2 }]);
    // A restart left `sending`: the delivery searches by marker and does not send again.
    const b = card(f, "B");
    attach(f, b, "thr_exec2", "delegate_existing"); w.set("thr_exec2", { active: true, focus: b.id });
    f.threads.sendMode = "queue";
    f.threads.sendLandsThenThrows = true;
    await reach(f);
    const sent = f.threads.sends;
    f.db.prepare("UPDATE wns_reminders SET state='sending' WHERE task_id=?").run(b.id);
    f.threads.sendLandsThenThrows = false;
    await run(f, 1);
    expect(f.threads.sends).toBe(sent);
    expect(reminders(f).find((row) => row.task_id === b.id)!.state).not.toBe("pending");
    void a;
  });
});

describe("Measure only", () => {
  it("records the same observation without sending, and Remind then reminds", async () => {
    const [f, w] = make();
    await mode(f, "measure");
    const a = executorCard(f, w);
    await reach(f);
    expect(f.threads.sends).toBe(0);
    expect(reminders(f)).toMatchObject([{ state: "measured", kind: "executor", cause: "working_not_started" }]);
    await run(f, 30);
    expect(reminders(f)).toHaveLength(1); // one per stay
    const report = workingNotStartedReport(f.db, f.tracker.id, 1);
    expect(report).toMatchObject({ mode: "measure", days: [{ day: "2026-12-01", executor: { cards: 1 }, measured: 1, reminders: { executor: { enqueued: 0 } } }] });
    expect(report.days[0]!.executor.cardHours).toBeGreaterThan(0.6);
    await mode(f, "remind");
    await run(f, 1);
    expect(queued(f, "thr_exec")).toHaveLength(1);
    void a;
  });
});

describe("the metrics", () => {
  it("charge consecutive observations only, split at UTC midnight, and omit gaps and unknown reads", async () => {
    const [f, w] = make();
    await mode(f, "measure");
    vi.setSystemTime(Date.parse("2026-12-01T23:57:00.000Z"));
    const a = executorCard(f, w);
    await sweep(f);
    await run(f, 6); // 23:58 .. 00:03
    const hoursOf = (day: string) => f.db.prepare<[string], { ms: number }>("SELECT ms FROM wns_day_cards WHERE day=?").get(day)?.ms;
    expect(hoursOf("2026-12-01")).toBe(3 * MINUTE);
    expect(hoursOf("2026-12-02")).toBe(3 * MINUTE);
    advance(MAX_GAP_MS + 1000); // a gap: nothing charged, a new stay
    await sweep(f);
    expect(hoursOf("2026-12-02")).toBe(3 * MINUTE);
    f.harness.sdk.stub("threads.list", async () => { throw new Error("outage"); });
    await run(f, 2);
    expect(hoursOf("2026-12-02")).toBe(3 * MINUTE);
    void a;
  });

  it("credit each move out of not-started to the latest eligible reminder once, and a detach for a parent link", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    const b = card(f, "B");
    parentLink(f, b, "thr_lead");
    w.set("thr_lead", { active: true });
    await reach(f);
    expect(reminders(f)).toHaveLength(2);
    admit(f);
    advance(5 * MINUTE);
    f.store.tasks.updateTask(a.id, { status: "backlog" }); // not-started to not-started: no credit
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    detach(f, b, "thr_lead");
    await sweep(f);
    const rows = reminders(f);
    expect(rows.find((row) => row.task_id === a.id)).toMatchObject({ followed_kind: "status" });
    expect(rows.find((row) => row.task_id === b.id)).toMatchObject({ followed_kind: "detached" });
    const day = workingNotStartedReport(f.db, f.tracker.id, 1).days[0]!;
    expect(day.reminders).toEqual({ executor: { enqueued: 1, delivered: 1, withdrawn: 0, followedByMove: 1 }, parent: { enqueued: 1, delivered: 1, withdrawn: 0, followedByMove: 0, followedByDetach: 1 } });
    expect(day.parent.cards).toBe(1);
    expect(day.executor.cards).toBe(1);
  });

  it("does not count a reminder withdrawn unread as delivered or credit a move that follows, but keeps its cooldown; an admitted one counts", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await reach(f);
    const decide = gateFor(f, "thr_exec");
    await mode(f, "measure"); // the queued reminder goes stale
    expect(await decide()).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(f.threads.rows.filter((row) => row.threadId === "thr_exec")).toEqual([]));
    await mode(f, "remind");
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    advance(MINUTE);
    await sweep(f);
    expect(reminders(f)).toMatchObject([{ state: "sent", admitted_at: null, withdrawn_at: expect.any(String), followed_kind: "none" }]);
    const day = workingNotStartedReport(f.db, f.tracker.id, 1).days[0]!;
    expect(day.reminders.executor).toEqual({ enqueued: 1, delivered: 0, withdrawn: 1, followedByMove: 0 });
    // The enqueue still starts the cooldown: back in Todo and worked on again, nothing is sent within the hour.
    f.store.tasks.updateTask(a.id, { status: "todo" });
    await run(f, 14);
    expect(reminders(f)).toHaveLength(1);
    expect(queued(f, "thr_exec")).toEqual([]);
  });

  it("marks a withdrawal only after the removal is confirmed, and a row found gone unread is withdrawn", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await reach(f);
    const decide = gateFor(f, "thr_exec");
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    f.threads.deleteFail = true;
    await decide();
    await vi.waitFor(() => expect(f.threads.deletes).toBeGreaterThan(0));
    expect(f.db.prepare("SELECT withdrawn_at FROM wns_reminders").get()).toEqual({ withdrawn_at: null });
    f.threads.deleteFail = false;
    advance(10_000);
    await decide();
    await vi.waitFor(() => expect(f.db.prepare<[], { withdrawn_at: string | null }>("SELECT withdrawn_at FROM wns_reminders").get()!.withdrawn_at).not.toBeNull());
    // Another reminder, deleted by someone else before any turn took it.
    const [g, x] = make();
    await mode(g, "remind");
    executorCard(g, x);
    await reach(g);
    g.threads.rows.splice(0);
    advance(MINUTE);
    await sweep(g);
    expect(g.db.prepare("SELECT admitted_at, waiting, withdrawn_at IS NOT NULL AS withdrawn FROM wns_reminders").get()).toEqual({ admitted_at: null, waiting: 0, withdrawn: 1 });
  });

  it("counts an admitted reminder as delivered and credits the move that follows, whether the gate took it or it went inline", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await reach(f);
    const decide = gateFor(f, "thr_exec");
    expect(await decide()).toEqual({ action: "proceed" });
    f.threads.rows.splice(0);
    advance(5 * MINUTE);
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    await sweep(f);
    expect(reminders(f)).toMatchObject([{ followed_kind: "status", withdrawn_at: null }]);
    expect(workingNotStartedReport(f.db, f.tracker.id, 1).days[0]!.reminders.executor).toEqual({ enqueued: 1, delivered: 1, withdrawn: 0, followedByMove: 1 });
    // Inline: dispatched at once, so the turn took it when it was confirmed.
    const [g, x] = make();
    g.threads.sendMode = "inline";
    await mode(g, "remind");
    const b = executorCard(g, x);
    await reach(g);
    expect(reminders(g)).toMatchObject([{ state: "sent", admitted_at: expect.any(String) }]);
    advance(5 * MINUTE);
    g.store.tasks.updateTask(b.id, { status: "in_progress" });
    await sweep(g);
    expect(reminders(g)).toMatchObject([{ followed_kind: "status" }]);
  });

  it("report nothing as followed after the window, and keep the retention bounded", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await reach(f);
    admit(f);
    advance(61 * MINUTE);
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    await sweep(f);
    expect(reminders(f)[0]).toMatchObject({ followed_kind: null });
    advance(15 * MINUTE);
    await sweep(f);
    expect(reminders(f)[0]).toMatchObject({ followed_kind: "none" });
    f.db.prepare("INSERT INTO wns_day_cards(project_id, day, task_id, kind, ms) VALUES (?, '2020-01-01', 'old', 'executor', 1)").run(f.tracker.id);
    await sweep(f);
    expect(f.db.prepare("SELECT count(*) AS n FROM wns_day_cards WHERE day='2020-01-01'").get()).toEqual({ n: 0 });
  });
});
