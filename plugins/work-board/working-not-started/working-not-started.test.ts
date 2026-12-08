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
type Report = { mode: string; days: { day: string; executor: { cards: number; cardHours: number }; parent: { cards: number; cardHours: number }; coverage?: { sweeps: number; unknownObservations: number }; reminders: unknown }[]; recent: { createdAt: string; cause: string; kind: string; key: string; status: string; recipient: string | null; state: string; confirmedAt: string | null; admittedAt: string | null; withdrawnAt: string | null; followed: string | null; withdrawnBecause: string | null }[] };
/** What the owner reads in the report: the day totals and the latest reminders. */
const report = async (f: F) => await f.call("workingNotStartedReport", { projectId: f.tracker.id, days: 30 }) as Report;
/** Whether the move window of the first reminder was judged: the report shows both an open and a judged-"no move" reminder as not followed, so this one column is read where that difference is the guarantee. */
const followedKind = async (f: F) => f.db.prepare<[], { followed_kind: string | null }>("SELECT followed_kind FROM wns_reminders ORDER BY created_at, rowid").get()!.followed_kind;
/** The reminders the report lists, oldest first. */
const reminders = async (f: F) => (await report(f)).recent.slice().reverse();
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
    expect(await reminders(f)).toEqual([]);
    expect((await report(f)).days).toEqual([]);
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
    expect(await reminders(f)).toEqual([]);
    await run(f, 1);
    expect(queued(f, "thr_exec")).toHaveLength(1);
    const text = queued(f, "thr_exec")[0]!;
    expect(text).toContain(`[${a.key}](/plugins/work-board/work-board/task/${a.key})`);
    expect(text).toMatch(/is in Todo/);
    expect(text).toContain(`bb work-board update ${a.key} --status <status>`);
    expect(text).toMatch(/yours to choose/);
    expect(send.mock.calls.every(([input]) => (input as { mode?: string }).mode === "queue-if-active")).toBe(true);
    expect(await reminders(f)).toMatchObject([{ cause: "working_not_started", kind: "executor", status: "todo", recipient: "thr_exec", state: "sent" }]);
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
    expect(await reminders(f)).toEqual([]);
    w.sessions.get("thr_exec")!.briefFails = true;
    f.harness.sdk.stub("threads.list", async () => { throw new Error("outage"); });
    await run(f, 1); // an unreadable read breaks the run
    expect(stays(f)).toEqual([]);
    expect(await reminders(f)).toEqual([]);
    expect((await report(f)).days[0]!.coverage).toMatchObject({ unknownObservations: 1 });
  });

  it("is not reminded when the card moved during the grace", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    await sweep(f);
    await run(f, 5);
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    await run(f, 10);
    expect(await reminders(f)).toEqual([]);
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
    expect(await reminders(f)).toEqual([]);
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
    expect(await reminders(f)).toEqual([]);
  });
});

describe("inherited and manager references", () => {
  it("does not measure or remind those links, even when active or focused, and still reminds an actual worker", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const inherited = card(f, "Inherited");
    parentLink(f, inherited, "thr_parent");
    w.set("thr_parent", { active: true, focus: inherited.id });
    const managed = card(f, "Managed");
    attach(f, managed, MANAGER, "manual");
    f.db.prepare("UPDATE task_threads SET role='manager' WHERE task_id=?").run(managed.id);
    w.set(MANAGER, { active: true, focus: managed.id });
    const work = executorCard(f, w, "Worker");
    parentLink(f, work, "thr_parent");
    await reach(f);
    expect(stays(f)).toMatchObject([{ task_id: work.id, kind: "executor" }]);
    expect(await reminders(f)).toMatchObject([{ key: work.key, recipient: "thr_exec", kind: "executor" }]);
    expect(queued(f, "thr_parent")).toEqual([]);
    expect(queued(f, MANAGER)).toEqual([]);
  });

  it("withdraws a queued reminder recorded by the old parent-link rule", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const task = executorCard(f, w);
    await reach(f);
    expect(await reminders(f)).toHaveLength(1);
    // Reproduce a pending row from before inherited links stopped counting.
    f.db.prepare("UPDATE wns_reminders SET kind='parent' WHERE task_id=?").run(task.id);
    parentLink(f, task, "thr_exec");
    expect(await gateFor(f, "thr_exec")()).toMatchObject({ action: "wait" });
    expect(queued(f, "thr_exec")).toEqual([]);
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
    expect(await reminders(f)).toEqual([]);
    await run(f, 2);
    expect(await reminders(f)).toHaveLength(1);
  });

  it("joins two observations exactly at the gap limit", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    executorCard(f, w);
    await sweep(f);
    for (let step = 0; step < 6; step++) { advance(MAX_GAP_MS); await sweep(f); }
    expect((await report(f)).days[0]!.executor.cardHours).toBe(Math.round(6 * MAX_GAP_MS / 36_000) / 100);
    expect(await reminders(f)).toHaveLength(1);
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
    expect(await reminders(f)).toMatchObject([{ key: last.key, kind: "executor", state: "sent" }]);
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
    expect((await reminders(f))[0]).toMatchObject({ state: "sent", admittedAt: expect.any(String) });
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
    expect(await reminders(f)).toHaveLength(1);
    // Unread and queued: no second one even after the cooldown.
    await run(f, 59);
    expect(await reminders(f)).toHaveLength(1);
    await mode(f, "off"); await mode(f, "remind");
    await run(f, 12);
    expect(await reminders(f)).toHaveLength(1);
    detach(f, a, "thr_exec");
    read(f); // the recipient's turn took it and the row left the queue
    await run(f, 1);
    attach(f, a, "thr_exec", "delegate_existing");
    await run(f, 12);
    expect((await reminders(f)).length).toBeLessThanOrEqual(2);
    expect(Date.parse((await reminders(f))[1]?.createdAt ?? new Date(START + 10 * COOLDOWN_MS).toISOString()) - Date.parse((await reminders(f))[0]!.confirmedAt!)).toBeGreaterThanOrEqual(COOLDOWN_MS);
  });

  it("never resends a reminder a restart interrupted, and retries only a confirmed non-write", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 });
    await reach(f);
    expect(await reminders(f)).toMatchObject([{ state: "pending" }]);
    expect(queued(f, "thr_exec")).toEqual([]);
    f.threads.sendMode = "queue";
    f.db.prepare("UPDATE wns_reminders SET next_at=NULL").run();
    await run(f, 1);
    expect(await reminders(f)).toMatchObject([{ state: "sent" }])
    expect(queued(f, "thr_exec")).toHaveLength(1);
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
    expect((await reminders(f)).find((row) => row.key === b.key)!.state).not.toBe("pending");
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
    expect(await reminders(f)).toMatchObject([{ state: "measured", kind: "executor", cause: "working_not_started" }]);
    await run(f, 30);
    expect(await reminders(f)).toHaveLength(1); // one per stay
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
    const hoursOf = async (day: string) => (await report(f)).days.find((entry) => entry.day === day)?.executor.cardHours;
    expect(await hoursOf("2026-12-01")).toBe(0.05);
    expect(await hoursOf("2026-12-02")).toBe(0.05);
    advance(MAX_GAP_MS + 1000); // a gap: nothing charged, a new stay
    await sweep(f);
    expect(await hoursOf("2026-12-02")).toBe(0.05);
    f.harness.sdk.stub("threads.list", async () => { throw new Error("outage"); });
    await run(f, 2);
    expect(await hoursOf("2026-12-02")).toBe(0.05);
    void a;
  });

  it("credit each move out of not-started to the latest eligible reminder once, and a detach for a parent link", async () => {
    const [f, w] = make();
    await mode(f, "remind");
    const a = executorCard(f, w);
    const b = card(f, "B");
    attach(f, b, "thr_lead", "delegate_existing");
    w.set("thr_lead", { active: true, focus: b.id });
    await reach(f);
    expect(await reminders(f)).toHaveLength(2);
    admit(f);
    // Historical parent entries remain reportable and keep attribution.
    f.db.prepare("UPDATE wns_reminders SET kind='parent' WHERE task_id=?").run(b.id);
    f.db.prepare("UPDATE wns_day_cards SET kind='parent' WHERE task_id=?").run(b.id);
    parentLink(f, b, "thr_lead");
    advance(5 * MINUTE);
    f.store.tasks.updateTask(a.id, { status: "backlog" }); // not-started to not-started: no credit
    f.store.tasks.updateTask(a.id, { status: "in_progress" });
    detach(f, b, "thr_lead");
    await sweep(f);
    const rows = (await reminders(f));
    expect(rows.find((row) => row.key === a.key)).toMatchObject({ followed: "status" });
    expect(rows.find((row) => row.key === b.key)).toMatchObject({ followed: "detached" });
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
    expect(await reminders(f)).toMatchObject([{ state: "sent", admittedAt: null, withdrawnAt: expect.any(String), followed: null }]);
    const day = workingNotStartedReport(f.db, f.tracker.id, 1).days[0]!;
    expect(day.reminders.executor).toEqual({ enqueued: 1, delivered: 0, withdrawn: 1, followedByMove: 0 });
    // The enqueue still starts the cooldown: back in Todo and worked on again, nothing is sent within the hour.
    f.store.tasks.updateTask(a.id, { status: "todo" });
    await run(f, 14);
    expect(await reminders(f)).toHaveLength(1);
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
    expect((await reminders(f))[0]!.withdrawnAt).toBeNull();
    f.threads.deleteFail = false;
    advance(10_000);
    await decide();
    await vi.waitFor(async () => expect((await reminders(f))[0]!.withdrawnAt).not.toBeNull());
    // Another reminder, deleted by someone else before any turn took it.
    const [g, x] = make();
    await mode(g, "remind");
    executorCard(g, x);
    await reach(g);
    g.threads.rows.splice(0);
    advance(MINUTE);
    await sweep(g);
    expect((await reminders(g))[0]).toMatchObject({ admittedAt: null, withdrawnAt: expect.any(String) });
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
    expect(await reminders(f)).toMatchObject([{ followed: "status", withdrawnAt: null }]);
    expect(workingNotStartedReport(f.db, f.tracker.id, 1).days[0]!.reminders.executor).toEqual({ enqueued: 1, delivered: 1, withdrawn: 0, followedByMove: 1 });
    // Inline: dispatched at once, so the turn took it when it was confirmed.
    const [g, x] = make();
    g.threads.sendMode = "inline";
    await mode(g, "remind");
    const b = executorCard(g, x);
    await reach(g);
    expect(await reminders(g)).toMatchObject([{ state: "sent", admittedAt: expect.any(String) }]);
    advance(5 * MINUTE);
    g.store.tasks.updateTask(b.id, { status: "in_progress" });
    await sweep(g);
    expect(await reminders(g)).toMatchObject([{ followed: "status" }]);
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
    expect(await followedKind(f)).toBeNull();
    advance(15 * MINUTE);
    await sweep(f);
    expect(await followedKind(f)).toBe("none");
    f.db.prepare("INSERT INTO wns_day_cards(project_id, day, task_id, kind, ms) VALUES (?, '2020-01-01', 'old', 'executor', 1)").run(f.tracker.id);
    await sweep(f);
    expect(f.db.prepare("SELECT count(*) AS n FROM wns_day_cards WHERE day='2020-01-01'").get()).toEqual({ n: 0 });
  });
});
