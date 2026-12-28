import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { createDependencyStore } from "../dependencies/store";
import { startManualPause } from "../pause/store";
import { LEAD_MANAGER_TAIL, LEAD_REMINDER_TAIL } from "../notices/lead-idle-text";
import { standaloneEnvelope } from "../notices/envelope";
import { notifyThread } from "../steer";
import * as environment from "../steer/environment";
import { registerDispatchGate } from "./dispatch-gate";
import { leadAttemptCurrent, leadCards, leadIdleService } from "./lead-idle";
import { WALK_LIMITS } from "./lead-idle-host";
import { registerAttention } from "./rpc";

const LEAD = "thr_lead";
const MANAGER = "thr_manager";
const T0 = Date.parse("2030-01-01T00:00:00.000Z");
const MINUTE = 60_000;

interface FakeThread { parent?: string; status?: string; archived?: boolean; pending?: boolean; background?: number }
interface QueueRow { id: string; threadId: string; state: string; editable: boolean; originPluginId: string | null; updatedAt: string; content: { type: "text"; text: string; mentions: [] }[]; payload: { kind: string }; waitingOn?: { kind: string } }
interface Event { seq: number; type: string; createdAt: number; scope: { kind: string; turnId?: string }; data: Record<string, unknown> }

function createWorld() {
  const world = {
    threads: new Map<string, FakeThread>([[LEAD, {}], [MANAGER, {}]]),
    events: new Map<string, Event[]>(),
    queue: [] as QueueRow[],
    sends: [] as { threadId: string; text: string; sendAt?: number }[],
    /** Sessions a list by id leaves out although their own record exists. */
    omitted: new Set<string>(),
    /** Every host read, in order. */
    reads: [] as string[],
    /** Runs after a Slots status answer, to change the facts behind it. */
    afterSlots: undefined as (() => void) | undefined,
    plugins: [{ id: "slots", enabled: true }, { id: "agent-hub", enabled: true }],
    pluginListFails: false,
    slotsFails: false,
    slotsPools: [] as { pool: string; leases: { holderThreadId: string; ownerThreadId: string }[]; queue: { threadId: string }[] }[],
    asking: [] as string[],
    sendFails: false,
    eventsFail: false,
    childrenFail: false,
    /** The next list of the lead by id waits for this. */
    leadListGate: undefined as Promise<void> | undefined,
    /** Rows the host has claimed for a dispatch: the queue list leaves them out. */
    claimed: new Set<string>(),
  };
  let seq = 0;
  const listed = (id: string) => {
    const thread = world.threads.get(id)!;
    const status = thread.status ?? "idle";
    return {
      ...makeThreadResponse({ id, status: status as never, ...(thread.parent ? { parentThreadId: thread.parent } : {}), ...(thread.archived ? { archivedAt: 1 } : {}), createdAt: T0 - 60 * MINUTE } as never),
      runtime: { displayStatus: status },
      activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: thread.background ?? 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
      hasPendingInteraction: !!thread.pending,
      queuedWork: "none",
    };
  };
  const addRow = (threadId: string, text: string, originPluginId: string | null = "work-board") => {
    const row: QueueRow = { id: `qm_${++seq}`, threadId, state: "queued", editable: true, originPluginId, updatedAt: `u${++seq}`, content: [{ type: "text", text, mentions: [] }], payload: { kind: "message" } };
    world.queue.push(row);
    return row;
  };
  /** A turn that takes `inputs` and completes now. */
  const turn = (threadId: string, inputs: string[] = ["please continue"], options: { compacted?: boolean } = {}) => {
    const events = world.events.get(threadId) ?? [];
    world.events.set(threadId, events);
    const turnId = `turn_${++seq}`;
    for (const text of inputs) {
      const requestId = `req_${++seq}`;
      events.push({ seq: ++seq, type: "client/turn/requested", createdAt: Date.now(), scope: { kind: "thread" }, data: { requestId, input: [{ type: "text", text }] } });
      events.push({ seq: ++seq, type: "turn/input/accepted", createdAt: Date.now(), scope: { kind: "turn", turnId }, data: { clientRequestId: requestId } });
    }
    if (options.compacted) events.push({ seq: ++seq, type: "thread/compacted", createdAt: Date.now(), scope: { kind: "thread" }, data: {} });
    events.push({ seq: ++seq, type: "turn/completed", createdAt: Date.now(), scope: { kind: "turn", turnId }, data: {} });
  };
  /** The thread's next turn ends with a provider error and leaves it in `error`. */
  const fail = (threadId: string, detail = "Weekly limit reached") => {
    turn(threadId);
    const events = world.events.get(threadId)!;
    const done = events.at(-1)!;
    done.data = { status: "failed" };
    events.splice(events.length - 1, 0, { seq: done.seq - 0.5, type: "provider/error", createdAt: Date.now(), scope: done.scope, data: { message: "Provider error", detail } });
    world.threads.get(threadId)!.status = "error";
  };
  /** The queued row leaves the queue and its thread runs a turn on it. */
  const run = (row: QueueRow) => {
    world.queue.splice(world.queue.indexOf(row), 1);
    turn(row.threadId, [row.content[0]!.text]);
  };
  const sdk = {
    threads: {
      get: async ({ threadId }: { threadId: string }) => {
        if (!world.threads.has(threadId)) throw Object.assign(new Error("gone"), { code: "thread_not_found" });
        return listed(threadId);
      },
      list: async ({ threadIds, parentThreadId, limit = 200, offset = 0 }: { threadIds?: string[]; parentThreadId?: string; limit?: number; offset?: number }) => {
        world.reads.push(threadIds ? `list:${threadIds.join(",")}` : `children:${parentThreadId}`);
        if (world.leadListGate && threadIds?.includes(LEAD)) { const gate = world.leadListGate; world.leadListGate = undefined; await gate; }
        if (parentThreadId && world.childrenFail) throw new Error("list unavailable");
        const ids = [...world.threads.keys()].filter((id) => threadIds ? threadIds.includes(id) && !world.omitted.has(id) : world.threads.get(id)!.parent === parentThreadId);
        return ids.slice(offset, offset + limit).map(listed);
      },
      send: async ({ threadId, input, sendAt }: { threadId: string; input: { text: string }[]; sendAt?: number }) => {
        if (world.sendFails) throw Object.assign(new Error("refused"), { status: 400 });
        world.sends.push({ threadId, text: input[0]!.text, ...(sendAt === undefined ? {} : { sendAt }) });
        if (!(sendAt !== undefined && sendAt > Date.now()) && (world.threads.get(threadId)?.status ?? "idle") === "idle") {
          turn(threadId, [input[0]!.text]);
          return { ok: true, delivery: "sent" };
        }
        return { ok: true, delivery: "queued", queuedMessage: addRow(threadId, input[0]!.text) };
      },
      queuedMessages: {
        list: async ({ threadId }: { threadId: string }) => world.queue.filter((row) => row.threadId === threadId && !world.claimed.has(row.id)),
        delete: async ({ queuedMessageId }: { queuedMessageId: string }) => {
          const at = world.queue.findIndex((row) => row.id === queuedMessageId);
          if (at >= 0) world.queue.splice(at, 1);
          return { ok: true };
        },
        update: async () => { throw new Error("no update expected"); },
      },
      events: {
        list: async ({ threadId, types, order = "desc", limit = "50", beforeSeq, afterSeq }: { threadId: string; types: string[]; order?: string; limit?: string; beforeSeq?: string; afterSeq?: string }) => {
          if (world.eventsFail) throw new Error("history unavailable");
          return (world.events.get(threadId) ?? [])
            .filter((event) => types.includes(event.type) && (!beforeSeq || event.seq < Number(beforeSeq)) && (!afterSeq || event.seq > Number(afterSeq)))
            .sort((a, b) => order === "asc" ? a.seq - b.seq : b.seq - a.seq)
            .slice(0, Number(limit));
        },
      },
    },
    plugins: {
      list: async () => {
        if (world.pluginListFails) throw new Error("plugin list unavailable");
        return { plugins: world.plugins };
      },
      callRpc: async ({ pluginId }: { pluginId: string }) => {
        if (pluginId === "slots") {
          if (world.slotsFails) throw new Error("slots unavailable");
          world.reads.push("slots");
          const answer = { ok: true, data: { pools: world.slotsPools } };
          world.afterSlots?.();
          return answer;
        }
        return { asking: world.asking };
      },
    },
  };
  return Object.assign(world, { sdk, addRow, turn, run, fail });
}

const disposers: (() => Promise<unknown>)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T0); });
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  vi.useRealTimers();
});

function setup() {
  const world = createWorld();
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: world.sdk as never });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerAttention(bb);
  disposers.push(async () => harness.dispose());
  const db = bb.storage.database();
  const project = store.tasks.createProject({ name: "Lead idle", prefix: "LEA", color: "blue", linkedBbProjectId: "proj_example" });
  db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(project.id, MANAGER, new Date().toISOString());
  const link = (taskId: string, threadId: string, role: string | null) => {
    store.tasks.upsertTaskThread({ taskId, threadId, title: "Session", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
    db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id=?").run(role, taskId, threadId);
  };
  const card = (title: string, status = "in_progress", lead: string | null = LEAD) => {
    const task = store.tasks.createTask({ projectId: project.id, title, status: status as never });
    if (lead) link(task.id, lead, "lead");
    return task;
  };
  const sweep = () => leadIdleService(bb).sweep();
  /** Move the clock to `minutes` after the start and run one pass. */
  const at = async (minutes: number) => { vi.setSystemTime(T0 + minutes * MINUTE); await sweep(); };
  /** The lead finished its last turn before the start, and observation has begun. */
  const observe = async () => { vi.setSystemTime(T0 - MINUTE); world.turn(LEAD); vi.setSystemTime(T0); await sweep(); };
  const sent = (threadId: string) => world.sends.filter((message) => message.threadId === threadId);
  const queued = (threadId: string) => world.queue.filter((row) => row.threadId === threadId);
  const stops = () => db.prepare<[], { closed_at: string | null; closed_reason: string | null }>("SELECT closed_at, closed_reason FROM lead_idle_stops ORDER BY created_at, rowid").all();
  return { world, bb, harness, store, db, project, card, link, sweep, at, observe, sent, queued, stops };
}

const RUNNING = { name: "ci", app: "github-actions", state: "pending" };

/** Save the card's linked PR and the snapshot Git sync last read of it. */
function linkPr(f: ReturnType<typeof setup>, taskId: string, pr: { state?: string; observedAt?: string; checks?: (typeof RUNNING)[]; excluded?: boolean } = {}) {
  const { excluded = false, state = "open", observedAt = new Date(T0).toISOString(), checks = [RUNNING] } = pr;
  f.db.prepare("INSERT OR REPLACE INTO task_pr_links(task_id, identity, payload) VALUES (?, 'owner/repo#1', ?)").run(taskId, JSON.stringify({ taskId, excluded }));
  f.db.prepare("INSERT OR REPLACE INTO git_pr_snapshots(project_id, identity, payload) VALUES (?, 'owner/repo#1', ?)").run(f.project.id, JSON.stringify({ state, observedAt, checks }));
}

describe("a stopped lead", () => {
  it("is reminded after the grace, then the manager is told once", async () => {
    const f = setup();
    const task = f.card("Example");
    await f.observe();
    // The lead's turn is long past, but observation has just begun: no burst on enable or install.
    await f.at(9);
    expect(f.world.sends).toEqual([]);
    await f.at(11);
    expect(f.sent(LEAD)).toHaveLength(1);
    const reminder = f.sent(LEAD)[0]!.text;
    expect(reminder).toContain("`Stale status`: you stopped with nothing that would wake you on 1 card");
    expect(reminder).toContain(`[LEA-${task.number}](/plugins/work-board/work-board/task/LEA-${task.number}): In Progress`);
    expect(reminder).toContain(LEAD_REMINDER_TAIL);
    expect(standaloneEnvelope(reminder, "work-board", "batch")).toBe(true);
    // Still queued for a slot: it was not read, so it does not escalate however long it waits.
    await f.at(40);
    expect(f.sent(MANAGER)).toEqual([]);
    f.world.run(f.queued(LEAD)[0]!);
    await f.at(41);
    await f.at(49);
    expect(f.sent(MANAGER)).toEqual([]);
    await f.at(51);
    expect(f.sent(MANAGER)).toHaveLength(1);
    expect(f.sent(MANAGER)[0]!.text).toContain(`the lead @thread:${LEAD} stopped on 1 card and did not continue after a reminder`);
    expect(f.sent(MANAGER)[0]!.text).toContain(LEAD_MANAGER_TAIL);
    expect(standaloneEnvelope(f.sent(MANAGER)[0]!.text, "work-board", "batch")).toBe(true);
    f.world.run(f.queued(MANAGER)[0]!);
    await f.at(90);
    await f.at(200);
    expect(f.world.sends).toHaveLength(2);
  });

  it("starts a new stop after a real turn, and keeps it through a compaction", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    f.world.run(f.queued(LEAD)[0]!);
    vi.setSystemTime(T0 + 12 * MINUTE);
    f.world.turn(LEAD, ["/compact"], { compacted: true });
    await f.at(13);
    expect(f.stops()).toEqual([{ closed_at: null, closed_reason: null }]);
    expect(f.sent(LEAD)).toHaveLength(1);
    vi.setSystemTime(T0 + 14 * MINUTE);
    f.world.turn(LEAD, ["a new request"]);
    await f.at(15);
    expect(f.stops()[0]).toMatchObject({ closed_reason: "new turn" });
    expect(f.sent(LEAD)).toHaveLength(1);
    await f.at(25);
    expect(f.sent(LEAD)).toHaveLength(2);
    expect(f.sent(MANAGER)).toEqual([]);
  });

  it("names all of its waiting cards in one message and leaves the others out", async () => {
    const f = setup();
    const first = f.card("First");
    const second = f.card("Second", "todo");
    f.card("In backlog", "backlog");
    f.card("Closed", "done");
    f.card("No lead", "in_progress", null);
    const blocked = f.card("Reported blocked");
    f.db.prepare("UPDATE tasks SET progress_kind='blocked', pending_report_id='report' WHERE id=?").run(blocked.id);
    const settled = f.card("Answered report");
    f.db.prepare("UPDATE tasks SET progress_kind='blocked' WHERE id=?").run(settled.id);
    const working = f.card("Reported working");
    f.db.prepare("UPDATE tasks SET progress_kind='working', pending_report_id='report' WHERE id=?").run(working.id);
    await f.observe();
    await f.at(11);
    expect(f.sent(LEAD)).toHaveLength(1);
    const lines = f.sent(LEAD)[0]!.text.split("\n").filter((line) => line.startsWith("- "));
    expect(lines.map((line) => /\[LEA-(\d+)\]/.exec(line)![1])).toEqual([first, second, settled, working].map((task) => String(task.number)));
  });

  it("leaves out ongoing epics, epics with work in progress and cards queued behind the lead's current card", () => {
    const f = setup();
    const current = f.card("Current", "todo");
    const behind = f.card("Queued behind", "todo");
    [current, behind].forEach((task, index) => f.db.prepare("INSERT INTO task_queue(task_id, project_id, thread_id, position, added_by, added_at) VALUES (?,?,?,?,'owner',?)")
      .run(task.id, f.project.id, LEAD, index + 1, new Date(T0).toISOString()));
    const ongoing = f.card("Ongoing epic");
    const busy = f.card("Epic in work");
    const quiet = f.card("Quiet epic");
    f.db.prepare("UPDATE tasks SET type='epic' WHERE id IN (?,?,?)").run(ongoing.id, busy.id, quiet.id);
    f.db.prepare("INSERT INTO labels(id, project_id, name, color) VALUES ('label_ongoing', ?, 'ongoing', 'blue')").run(f.project.id);
    f.db.prepare("INSERT INTO task_labels(task_id, label_id) VALUES (?, 'label_ongoing')").run(ongoing.id);
    const member = f.card("Member", "in_progress", null);
    f.db.prepare("UPDATE tasks SET epic_id=? WHERE id=?").run(busy.id, member.id);
    expect(leadCards(f.db, f.project.id).map((card) => card.id)).toEqual([current.id, quiet.id]);
  });

  it("is not reminded while the database shows a wait", async () => {
    const f = setup();
    const reported = f.card("Ready");
    f.db.prepare("UPDATE tasks SET progress_kind='ready-close', pending_report_id='report' WHERE id=?").run(reported.id);
    const dependent = f.card("Dependent");
    const predecessor = f.card("Predecessor", "todo", null);
    createDependencyStore(f.db, f.store.tasks).add(dependent.id, predecessor.id);
    const paused = f.card("Paused");
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p1',?,'manual','manual',?,'waits',?,?,1)")
      .run(paused.id, LEAD, new Date(T0).toISOString(), new Date(T0 + 24 * 60 * MINUTE).toISOString());
    // Past its deadline and still there: it waits for a free slot.
    const overdue = f.card("Overdue pause");
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p2',?,'manual','manual',?,'waits',?,?,1)")
      .run(overdue.id, LEAD, new Date(T0 - 2 * MINUTE).toISOString(), new Date(T0 - MINUTE).toISOString());
    const inReview = f.card("Owner plan review");
    const sessionReview = f.card("Session plan review");
    for (const [task, kind] of [[inReview, "owner"], [sessionReview, "thread"]] as const)
      f.db.prepare("INSERT INTO task_plans(task_id,format,version,body,state,updated_at,author_kind,author_name,reviewer_kind) VALUES (?,'markdown',1,'Plan','in_review',?,'agent','Agent',?)")
        .run(task.id, new Date(T0).toISOString(), kind);
    expect(leadCards(f.db, f.project.id).map((card) => card.id)).toEqual([sessionReview.id]);
  });

  it("waits for a watched commit without a result, up to the two-hour mark", async () => {
    const f = setup();
    const watched = (title: string, extra: { reported?: string; stopped?: string } = {}) => {
      const task = f.card(title);
      f.db.prepare("INSERT INTO commit_watches(id,task_id,project_id,repository,sha,registered_at,state,detail,reported,stopped) VALUES (?,?,?,'owner/repo',?,?,'pending','{}',?,?)")
        .run(`watch_${task.id}`, task.id, f.project.id, "a".repeat(40), new Date(T0).toISOString(), extra.reported ?? null, extra.stopped ?? null);
      return task;
    };
    const waiting = watched("Waiting");
    const told = watched("Result told", { reported: "passed" });
    const stopped = watched("Watch over", { stopped: "expired" });
    const ids = (minutes: number) => leadCards(f.db, f.project.id, T0 + minutes * MINUTE).map((card) => card.id);
    expect(ids(119)).toEqual([told.id, stopped.id]);
    expect(ids(120)).toEqual([waiting.id, told.id, stopped.id]);
  });

  it("is not reminded while a watched commit builds, and is once two hours have passed", async () => {
    const f = setup();
    const task = f.card("Example");
    f.db.prepare("INSERT INTO commit_watches(id,task_id,project_id,repository,sha,registered_at,state,detail) VALUES ('watch_example',?,?,'owner/repo',?,?,'pending','{}')")
      .run(task.id, f.project.id, "a".repeat(40), new Date(T0).toISOString());
    await f.observe();
    await f.at(11);
    await f.at(119);
    expect(f.world.sends).toEqual([]);
    await f.at(121);
    expect(f.sent(LEAD)).toHaveLength(1);
  });

  it("is not reminded, nor is the manager told, while a linked PR's checks run", async () => {
    const f = setup();
    const task = f.card("Example");
    linkPr(f, task.id);
    await f.observe();
    for (const minute of [11, 25, 60]) await f.at(minute);
    expect(f.world.sends).toEqual([]);
  });

  it("does not escalate once a linked PR's checks run after the reminder", async () => {
    const f = setup();
    const task = f.card("Example");
    await f.observe();
    await f.at(11);
    f.world.run(f.queued(LEAD)[0]!);
    await f.at(12);
    linkPr(f, task.id);
    for (const minute of [23, 60]) await f.at(minute);
    expect(f.sent(MANAGER)).toEqual([]);
  });

  it("is reminded, then the manager is told, once a linked PR's checks have finished", async () => {
    const f = setup();
    const task = f.card("Example");
    linkPr(f, task.id);
    await f.observe();
    await f.at(11);
    linkPr(f, task.id, { checks: [{ ...RUNNING, state: "passed" }] });
    await f.at(12);
    expect(f.sent(LEAD)).toHaveLength(1);
    f.world.run(f.queued(LEAD)[0]!);
    await f.at(13);
    await f.at(24);
    expect(f.sent(MANAGER)).toHaveLength(1);
  });

  it.each([
    ["an open PR with a running check", {}, false],
    ["a draft PR with a running check", { state: "draft" }, false],
    ["an excluded link", { excluded: true }, true],
    ["a closed PR", { state: "closed" }, true],
    ["a merged PR", { state: "merged" }, true],
    ["only a required check that never reported", { checks: [{ ...RUNNING, app: "required" }] }, true],
    ["a snapshot two hours old", { observedAt: new Date(T0 - 120 * MINUTE).toISOString() }, true],
  ])("judges %s", (_name, pr, eligible) => {
    const f = setup();
    const task = f.card("Example");
    linkPr(f, task.id, pr);
    expect(leadCards(f.db, f.project.id, T0).map((card) => card.id)).toEqual(eligible ? [task.id] : []);
  });

  it.each([
    ["a working grandchild", (world: ReturnType<typeof createWorld>) => { world.threads.set("thr_child", { parent: LEAD }); world.threads.set("thr_grandchild", { parent: "thr_child", status: "active" }); }],
    ["its own background command", (world: ReturnType<typeof createWorld>) => { world.threads.set(LEAD, { background: 1 }); }],
    ["an open interaction", (world: ReturnType<typeof createWorld>) => { world.threads.set(LEAD, { pending: true }); }],
    ["a queued message", (world: ReturnType<typeof createWorld>) => { world.addRow(LEAD, "answer", null); }],
    ["a child's queued message", (world: ReturnType<typeof createWorld>) => { world.threads.set("thr_child", { parent: LEAD }); world.addRow("thr_child", "go on", null); }],
    ["a queued Slots request", (world: ReturnType<typeof createWorld>) => { world.slotsPools = [{ pool: "heavy", leases: [], queue: [{ threadId: LEAD }] }]; }],
    ["a child's heavy lease", (world: ReturnType<typeof createWorld>) => { world.threads.set("thr_child", { parent: LEAD }); world.slotsPools = [{ pool: "heavy", leases: [{ holderThreadId: "thr_child", ownerThreadId: "thr_child" }], queue: [] }]; }],
    ["an owner question in Agent Hub", (world: ReturnType<typeof createWorld>) => { world.asking = [LEAD]; }],
    ["an unreadable plugin list", (world: ReturnType<typeof createWorld>) => { world.pluginListFails = true; }],
    ["an unreadable Slots status", (world: ReturnType<typeof createWorld>) => { world.slotsFails = true; }],
    ["unreadable child sessions", (world: ReturnType<typeof createWorld>) => { world.childrenFail = true; }],
    ["an unreadable history", (world: ReturnType<typeof createWorld>) => { world.eventsFail = true; }],
    ["a running lead", (world: ReturnType<typeof createWorld>) => { world.threads.set(LEAD, { status: "active" }); }],
    ["more levels of child sessions than are read", (world: ReturnType<typeof createWorld>) => { for (let n = 1; n <= 33; n++) world.threads.set(`thr_level_${n}`, { parent: n === 1 ? LEAD : `thr_level_${n - 1}` }); }],
    ["more child sessions than are read", (world: ReturnType<typeof createWorld>) => { for (let n = 0; n <= 1000; n++) world.threads.set(`thr_many_${n}`, { parent: LEAD }); }],
  ])("is not reminded with %s", async (_name, arrange) => {
    const f = setup();
    f.card("Example");
    await f.observe();
    arrange(f.world);
    await f.at(11);
    await f.at(60);
    expect(f.world.sends).toEqual([]);
  });

  it.each([
    ["only a service lease", (world: ReturnType<typeof createWorld>) => { world.slotsPools = [{ pool: "service", leases: [{ holderThreadId: LEAD, ownerThreadId: LEAD }], queue: [] }]; }],
    ["Slots and Agent Hub absent", (world: ReturnType<typeof createWorld>) => { world.plugins = []; world.slotsFails = true; world.asking = [LEAD]; }],
    ["Slots disabled", (world: ReturnType<typeof createWorld>) => { world.plugins = [{ id: "slots", enabled: false }]; world.slotsFails = true; }],
    ["an archived working child", (world: ReturnType<typeof createWorld>) => { world.threads.set("thr_child", { parent: LEAD, status: "active", archived: true }); }],
  ])("is reminded with %s", async (_name, arrange) => {
    const f = setup();
    f.card("Example");
    await f.observe();
    arrange(f.world);
    await f.at(11);
    expect(f.sent(LEAD)).toHaveLength(1);
  });

  it("ends the stop on a wait after the reminder and starts again once the wait ends", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    f.world.run(f.queued(LEAD)[0]!);
    f.world.threads.set("thr_child", { parent: LEAD, status: "active" });
    await f.at(25);
    expect(f.stops()[0]!.closed_reason).toContain("waiting");
    expect(f.sent(MANAGER)).toEqual([]);
    f.world.threads.delete("thr_child");
    await f.at(40);
    expect(f.sent(LEAD)).toHaveLength(2);
    expect(f.sent(MANAGER)).toEqual([]);
  });

  it("withdraws a queued reminder when the lead is replaced and reminds the new lead", async () => {
    const f = setup();
    const task = f.card("Example");
    await f.observe();
    await f.at(11);
    expect(f.queued(LEAD)).toHaveLength(1);
    f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=? AND thread_id=?").run(task.id, LEAD);
    f.world.threads.set("thr_successor", {});
    f.link(task.id, "thr_successor", "lead");
    vi.setSystemTime(T0 + 12 * MINUTE);
    f.world.turn("thr_successor");
    await f.at(13);
    await f.at(14);
    expect(f.queued(LEAD)).toEqual([]);
    await f.at(23);
    expect(f.sent("thr_successor")).toHaveLength(1);
    expect(f.sent(LEAD)).toHaveLength(1);
    expect(f.sent(MANAGER)).toEqual([]);
  });

  it("goes to the manager one threshold after a reminder that left the queue unread", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    f.world.queue.splice(0);
    await f.at(12);
    await f.at(21);
    expect(f.sent(MANAGER)).toEqual([]);
    await f.at(23);
    expect(f.sent(MANAGER)[0]!.text).toContain("could not be confirmed as reminded");
    expect(f.sent(LEAD)).toHaveLength(1);
  });

  it("retries a refused reminder with backoff, then tells the manager", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    f.world.sendFails = true;
    await f.at(11);
    await f.at(13);
    await f.at(20);
    f.world.sendFails = false;
    await f.at(21);
    expect(f.sent(LEAD)).toEqual([]);
    expect(f.sent(MANAGER)).toHaveLength(1);
    expect(f.sent(MANAGER)[0]!.text).toContain("could not be confirmed as reminded");
  });

  it("keeps the manager notice owed while no manager is usable", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    f.world.run(f.queued(LEAD)[0]!);
    f.world.threads.set(MANAGER, { archived: true });
    await f.at(12);
    await f.at(30);
    expect(f.sent(MANAGER)).toEqual([]);
    f.world.threads.set(MANAGER, {});
    await f.at(31);
    await f.at(45);
    expect(f.sent(MANAGER)).toHaveLength(1);
    expect(f.sent(LEAD)).toHaveLength(1);
  });

  it("does not resend a send left unsettled by a restart", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    f.world.queue.splice(0);
    f.db.prepare("UPDATE attention_attempts SET outcome='sending', queued_message_id=NULL").run();
    await f.at(12);
    await f.at(30);
    await f.at(45);
    expect(f.sent(LEAD)).toHaveLength(1);
    expect(f.sent(MANAGER)).toHaveLength(1);
  });

  it("has its own threshold, and reminds where the removed switch was stored as off", async () => {
    const f = setup();
    f.db.prepare("UPDATE projects SET lead_idle_notices='off' WHERE id=?").run(f.project.id);
    f.store.tasks.updateProject(f.project.id, { leadIdleMinutes: 30 });
    f.card("Example");
    await f.observe();
    await f.at(29);
    expect(f.world.sends).toHaveLength(0);
    await f.at(31);
    expect(f.sent(LEAD)).toHaveLength(1);
    // A project with a sent notice can still be deleted.
    expect(f.store.tasks.deleteProject(f.project.id)).toBe(true);
  });

  it("is never extended by another Work Board notice", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    // The lead is running, so the other notice queues too; it must not be merged into the reminder.
    f.world.threads.set(LEAD, { status: "active" });
    await notifyThread(f.bb, LEAD, "another notice");
    expect(f.queued(LEAD)).toHaveLength(2);
  });
});

describe("the dispatch gate on a queued reminder", () => {
  async function judge(change: (f: ReturnType<typeof setup>) => void) {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    registerDispatchGate(f.bb);
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const row = f.queued(LEAD)[0]!;
    const dispatch = () => hook(makeMessageDispatchHookContext({ thread: { id: LEAD }, attempt: "start-turn", queuedMessages: [{ id: row.id, content: row.content, originPluginId: row.originPluginId, senderThreadId: null }] }));
    change(f);
    expect(await dispatch()).toMatchObject({ action: "wait", reason: "checking linked sessions" });
    await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
    return { f, row, decision: await dispatch() };
  }

  it("lets a reminder through while the lead is still stopped", async () => {
    const { decision } = await judge(() => undefined);
    expect(decision).toEqual({ action: "proceed" });
  });

  it("removes a reminder whose lead now has something to wake it", async () => {
    const { f, decision } = await judge((f) => { f.world.threads.set("thr_child", { parent: LEAD, status: "active" }); });
    expect(decision).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(f.queued(LEAD)).toEqual([]));
  });

  it("holds a reminder it cannot check", async () => {
    const { f, decision } = await judge((f) => { f.world.eventsFail = true; });
    expect(decision).toMatchObject({ action: "wait", reason: "Work Board cannot check the reminder recipient" });
    expect(f.queued(LEAD)).toHaveLength(1);
  });
});

const lease = (threadId: string) => [{ pool: "heavy", leases: [{ holderThreadId: threadId, ownerThreadId: threadId }], queue: [] }];
const claimed = (row: QueueRow) => ({ id: row.id, content: row.content, originPluginId: row.originPluginId, senderThreadId: null });

/** A queued reminder and the gate that judges it, alone or together with other claimed rows. */
async function gated() {
  const f = setup();
  const task = f.card("Example");
  await f.observe();
  await f.at(11);
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const reminder = f.queued(LEAD)[0]!;
  const dispatch = (...rows: QueueRow[]) => hook(makeMessageDispatchHookContext({ thread: { id: reminder.threadId }, attempt: "start-turn", queuedMessages: rows.map(claimed) }));
  const checked = async (...rows: QueueRow[]) => {
    const before = f.harness.recheckCount;
    expect(await dispatch(...rows)).toMatchObject({ action: "wait", reason: "checking linked sessions" });
    await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(before));
  };
  return { ...f, task, reminder, dispatch, checked };
}

describe("a reminder claimed together with real input", () => {
  it.each([
    ["cannot be checked", (world: ReturnType<typeof createWorld>) => { world.eventsFail = true; }],
    ["is stale", (world: ReturnType<typeof createWorld>) => { world.asking = [LEAD]; }],
  ])("is taken back alone when it %s, and the input goes through", async (_name, arrange) => {
    const g = await gated();
    const owner = g.world.addRow(LEAD, "the owner's answer", null);
    arrange(g.world);
    await g.checked(g.reminder, owner);
    expect(await g.dispatch(g.reminder, owner)).toMatchObject({ action: "wait" });
    await vi.waitFor(() => expect(g.queued(LEAD)).toEqual([owner]));
    expect(await g.dispatch(owner)).toEqual({ action: "proceed" });
    await vi.waitFor(() => expect(g.db.prepare("SELECT state FROM attention_withdrawals").all()).toEqual([{ state: "done" }]));
  });
});

describe("a reminder claimed with input the queue list does not show", () => {
  it("is taken back alone, on the strength of the claimed group", async () => {
    const g = await gated();
    const owner = g.world.addRow(LEAD, "the owner's answer", null);
    g.world.claimed = new Set([g.reminder.id, owner.id]);
    await g.checked(g.reminder, owner);
    g.world.claimed.clear();
    expect(await g.dispatch(g.reminder, owner)).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(g.queued(LEAD)).toEqual([owner]));
    expect(await g.dispatch(owner)).toEqual({ action: "proceed" });
  });

  it("goes with another project's reminder to the same lead, which is no reason to drop it", async () => {
    const f = setup();
    f.card("Example");
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red", linkedBbProjectId: "proj_other" });
    f.link(f.store.tasks.createTask({ projectId: other.id, title: "Elsewhere", status: "in_progress" as never }).id, LEAD, "lead");
    await f.observe();
    await f.at(11);
    const first = f.queued(LEAD)[0]!;
    const second = f.world.addRow(LEAD, first.content[0]!.text);
    registerDispatchGate(f.bb);
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const dispatch = () => hook(makeMessageDispatchHookContext({ thread: { id: LEAD }, attempt: "start-turn", queuedMessages: [first, second].map(claimed) }));
    f.world.claimed = new Set([first.id, second.id]);
    expect(await dispatch()).toMatchObject({ reason: "checking linked sessions" });
    await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
    expect(await dispatch()).toEqual({ action: "proceed" });
  });
});

describe("a host verdict at the gate", () => {
  it("is not reused after it has aged: a run started meanwhile is seen", async () => {
    const g = await gated();
    await g.checked(g.reminder);
    g.world.slotsPools = lease(LEAD);
    vi.setSystemTime(Date.now() + 10_000);
    await g.checked(g.reminder);
    expect(await g.dispatch(g.reminder)).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(g.queued(LEAD)).toEqual([]));
  });

  it("does not hold other input once it has aged", async () => {
    const g = await gated();
    const owner = g.world.addRow(LEAD, "the owner's answer", null);
    await g.checked(g.reminder, owner);
    vi.setSystemTime(Date.now() + 10_000);
    expect(await g.dispatch(g.reminder, owner)).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(g.queued(LEAD)).toEqual([owner]));
  });
});

describe("a notice whose project was deleted", () => {
  it("is removed from the queue instead of holding the input behind it", async () => {
    const g = await gated();
    expect(g.store.tasks.deleteProject(g.project.id)).toBe(true);
    const owner = g.world.addRow(LEAD, "the owner's answer", null);
    expect(await g.dispatch(g.reminder, owner)).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(g.queued(LEAD)).toEqual([owner]));
    expect(await g.dispatch(owner)).toEqual({ action: "proceed" });
    const hook = g.harness.registrations.hooks["message.dispatch"]!;
    expect(await hook(makeMessageDispatchHookContext({ thread: { id: LEAD }, attempt: "start-turn", originPluginId: "work-board", input: { text: g.reminder.content[0]!.text }, queuedMessages: [] })))
      .toMatchObject({ action: "reject" });
  });
});

describe("one stop per lead and turn", () => {
  it("adds a card that becomes eligible to a stop that has told nobody yet", async () => {
    const f = setup();
    const first = f.card("First");
    await f.observe();
    f.world.sendFails = true;
    await f.at(11);
    const second = f.card("Second");
    f.world.sendFails = false;
    await f.at(13);
    expect(f.stops()).toHaveLength(1);
    expect(f.sent(LEAD)).toHaveLength(1);
    for (const task of [first, second]) expect(f.sent(LEAD)[0]!.text).toContain(`[LEA-${task.number}]`);
  });

  it("gives a card that becomes eligible after a notice its own reminder and escalation", async () => {
    const f = setup();
    const first = f.card("First");
    await f.observe();
    await f.at(11);
    const second = f.card("Second");
    await f.at(12);
    const rev = () => f.db.prepare<[], { rev: number }>("SELECT rev FROM attention_rev").get()!.rev;
    const before = rev();
    await f.at(13);
    // The first reminder is still unread: the newer one waits, and nothing is claimed for it.
    expect(f.sent(LEAD)).toHaveLength(1);
    expect(rev()).toBe(before);
    f.world.run(f.queued(LEAD)[0]!);
    await f.at(14);
    expect(f.sent(LEAD)).toHaveLength(2);
    expect(f.sent(LEAD)[1]!.text).toContain(`[LEA-${second.number}]`);
    expect(f.sent(LEAD)[1]!.text).not.toContain(`[LEA-${first.number}]`);
    f.world.run(f.queued(LEAD)[0]!);
    for (const minute of [15, 23, 25]) await f.at(minute);
    const told = f.sent(MANAGER).map((message) => [first, second].filter((task) => message.text.includes(`[LEA-${task.number}]`)).map((task) => task.title));
    expect(told).toEqual([["First"], ["Second"]]);
    for (const row of f.queued(MANAGER)) f.world.run(row);
    const third = f.card("Third");
    for (const minute of [26, 27]) await f.at(minute);
    expect(f.sent(LEAD)).toHaveLength(3);
    expect(f.sent(LEAD)[2]!.text).toContain(`[LEA-${third.number}]`);
    expect(f.sent(LEAD)[2]!.text).not.toContain(`[LEA-${second.number}]`);
  });

  it("keeps a read reminder counted when a card it named leaves", async () => {
    const f = setup();
    const first = f.card("First");
    f.card("Second");
    await f.observe();
    await f.at(11);
    f.world.run(f.queued(LEAD)[0]!);
    f.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(first.id);
    await f.at(12);
    await f.at(13);
    await f.at(60);
    expect(f.sent(LEAD)).toHaveLength(1);
    expect(f.sent(MANAGER)).toHaveLength(1);
  });

  it("reminds once per project for a lead shared by two, whatever their order", async () => {
    const f = setup();
    f.card("Example");
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red", linkedBbProjectId: "proj_other" });
    f.link(f.store.tasks.createTask({ projectId: other.id, title: "Elsewhere", status: "in_progress" as never }).id, LEAD, "lead");
    await f.observe();
    await f.at(11);
    await f.at(12);
    expect(f.sent(LEAD)).toHaveLength(1);
    f.world.run(f.queued(LEAD)[0]!);
    await f.at(13);
    await f.at(14);
    expect(f.sent(LEAD)).toHaveLength(2);
    expect(f.stops().filter((stop) => stop.closed_at !== null)).toEqual([]);
    f.world.run(f.queued(LEAD)[0]!);
    for (const minute of [15, 16, 30, 31, 60]) await f.at(minute);
    expect(f.sent(LEAD)).toHaveLength(2);
  });
});

describe("facts that are left out or belong to someone else", () => {
  it.each([
    ["working", {}, 0],
    ["archived", { archived: true }, 1],
  ])("judges a %s worker the list leaves out by its own record", async (_name, state, sends) => {
    const f = setup();
    const task = f.card("Example");
    f.world.threads.set("thr_worker", { status: "active", ...state });
    f.link(task.id, "thr_worker", "executor");
    f.world.omitted.add("thr_worker");
    await f.observe();
    await f.at(11);
    expect(f.sent(LEAD)).toHaveLength(sends);
  });

  it.each([
    ["an escalation queued at the lead", (world: ReturnType<typeof createWorld>) => { world.addRow(LEAD, `\`Stale status\`: another lead\n\n${LEAD_MANAGER_TAIL}\n\n<!-- work-board-attention:other -->`); }],
    ["a reminder queued at a child", (world: ReturnType<typeof createWorld>) => { world.threads.set("thr_child", { parent: LEAD }); world.addRow("thr_child", `\`Stale status\`: a child\n\n${LEAD_REMINDER_TAIL}\n\n<!-- work-board-attention:other -->`); }],
  ])("waits for %s", async (_name, arrange) => {
    const f = setup();
    f.card("Example");
    await f.observe();
    arrange(f.world);
    await f.at(11);
    expect(f.world.sends).toEqual([]);
  });
});

describe("the send itself", () => {
  it("is queued for an idle recipient, so the gate judges it before any turn", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    expect(f.world.sends[0]!.sendAt).toBeGreaterThan(Date.now());
    expect(f.queued(LEAD)).toHaveLength(1);
  });

  it("reads the host again, not the sweep's answers, right before it", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    // A Slots run starts just after the sweep's own read of them.
    f.world.afterSlots = () => { f.world.slotsPools = lease(LEAD); };
    await f.at(11);
    expect(f.world.sends).toEqual([]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM attention_attempts").get()).toEqual({ n: 0 });
  });

  it("reads the database first, then the lead, and its sessions only past the threshold", async () => {
    const f = setup();
    const task = f.card("Example", "backlog");
    await f.observe();
    await f.at(11);
    expect(f.world.reads).toEqual([]);
    f.db.prepare("UPDATE tasks SET status='in_progress' WHERE id=?").run(task.id);
    vi.setSystemTime(T0 + 12 * MINUTE);
    f.world.turn(LEAD, ["a new request"]);
    await f.at(13);
    expect(f.world.reads).toEqual([`list:${LEAD}`]);
    f.world.reads.length = 0;
    await f.at(23);
    expect(f.world.reads[0]).toBe(`list:${LEAD}`);
    expect(f.world.reads.indexOf(`children:${LEAD}`)).toBeGreaterThan(0);
    expect(f.world.reads.indexOf("slots")).toBeGreaterThan(f.world.reads.indexOf(`children:${LEAD}`));
  });
});

describe("an escalation and a change of manager", () => {
  const SECOND = "thr_manager_two";
  async function escalated() {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    f.world.run(f.queued(LEAD)[0]!);
    await f.at(12);
    await f.at(23);
    expect(f.queued(MANAGER)).toHaveLength(1);
    f.world.threads.set(SECOND, {});
    const appoint = () => f.db.prepare("UPDATE attention_manager SET manager=? WHERE tracker_id=?").run(SECOND, f.project.id);
    return { ...f, appoint };
  }

  it("takes an unread one back from the former manager and tells the new one", async () => {
    const f = await escalated();
    f.appoint();
    for (const minute of [24, 25, 26]) await f.at(minute);
    expect(f.queued(MANAGER)).toEqual([]);
    expect(f.sent(SECOND)).toHaveLength(1);
    expect(f.sent(LEAD)).toHaveLength(1);
  });

  it("does not tell the new manager what the former one read", async () => {
    const f = await escalated();
    f.world.run(f.queued(MANAGER)[0]!);
    f.appoint();
    for (const minute of [24, 25, 60]) await f.at(minute);
    expect(f.sent(SECOND)).toEqual([]);
  });

  it.each([
    ["failed for good", (row: QueueRow) => { row.state = "failed_exhausted"; }],
    ["was superseded", (row: QueueRow) => { row.waitingOn = { kind: "superseded" }; }],
  ])("tells the manager again when the queued row %s, without reminding the lead", async (_name, give) => {
    const f = await escalated();
    const dead = f.queued(MANAGER)[0]!;
    const attempt = f.db.prepare<[], { attempt_id: string }>("SELECT attempt_id FROM attention_attempts WHERE audience='manager'").get()!.attempt_id;
    give(dead);
    await f.at(23.5);
    expect(f.queued(MANAGER)).not.toContain(dead);
    // Should the host still send the dead row, the gate refuses it.
    expect(leadAttemptCurrent(f.db, attempt)).toBe(false);
    for (const minute of [25, 26, 40]) await f.at(minute);
    expect(f.sent(MANAGER)).toHaveLength(2);
    expect(f.sent(LEAD)).toHaveLength(1);
  });

  it.each([
    ["its text was accepted", (f: Awaited<ReturnType<typeof escalated>>, row: QueueRow) => { f.world.turn(MANAGER, [row.content[0]!.text]); }],
    ["the history cannot be read", (f: Awaited<ReturnType<typeof escalated>>) => { f.world.eventsFail = true; }],
  ])("does not send a failed row again while %s", async (_name, arrange) => {
    const f = await escalated();
    const row = f.queued(MANAGER)[0]!;
    row.state = "failed_exhausted";
    arrange(f, row);
    for (const minute of [24, 25, 40]) await f.at(minute);
    expect(f.sent(MANAGER)).toHaveLength(1);
    expect(f.queued(MANAGER)).toEqual([row]);
  });

  it("is refused at the gate when the former manager's row starts", async () => {
    const f = await escalated();
    registerDispatchGate(f.bb);
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const row = f.queued(MANAGER)[0]!;
    const dispatch = () => hook(makeMessageDispatchHookContext({ thread: { id: MANAGER }, attempt: "start-turn", queuedMessages: [claimed(row)] }));
    f.appoint();
    expect(await dispatch()).toMatchObject({ action: "wait", reason: "checking linked sessions" });
    await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
    expect(await dispatch()).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(f.queued(MANAGER)).toEqual([]));
  });
});

describe("a send that failed before anything was written", () => {
  it.each([["reminder", LEAD], ["escalation", MANAGER]])("tries the %s again, and it arrives once", async (_name, recipient) => {
    const f = setup();
    f.card("Example");
    await f.observe();
    const deliverable = environment.assertSessionDeliverable;
    let failures = 0;
    const spy = vi.spyOn(environment, "assertSessionDeliverable").mockImplementation(async (bb, threadId, known) => {
      if (threadId === recipient && !failures) { failures++; throw new Error("environment unreadable"); }
      return deliverable(bb, threadId, known);
    });
    disposers.push(async () => spy.mockRestore());
    await f.at(11);
    if (recipient === MANAGER) {
      f.world.run(f.queued(LEAD)[0]!);
      await f.at(12);
      await f.at(23);
    }
    expect([failures, f.sent(recipient).length]).toEqual([1, 0]);
    for (const minute of [25, 26, 27]) await f.at(minute);
    expect(f.sent(recipient)).toHaveLength(1);
    // The reminder that never left is retried, not escalated.
    if (recipient === LEAD) expect(f.sent(MANAGER)).toEqual([]);
  });
});

describe("a wait the gate sees between two sweeps", () => {
  it.each([
    ["a child's Slots run", (f: Awaited<ReturnType<typeof gated>>) => {
      f.world.threads.set("thr_child", { parent: LEAD });
      f.world.slotsPools = lease("thr_child");
      return () => { f.world.slotsPools = []; };
    }, "waiting: thr_child has a Slots run"],
    ["an unfinished predecessor", (f: Awaited<ReturnType<typeof gated>>) => {
      const predecessor = f.card("Predecessor", "todo", null);
      createDependencyStore(f.db, f.store.tasks).add(f.task.id, predecessor.id);
      return () => { f.db.prepare("DELETE FROM task_dependencies").run(); };
    }, "no cards left"],
  ])("ends the stop on %s, so the old escalation is not sent again", async (_name, arrange, reason) => {
    const f = await gated();
    f.world.run(f.reminder);
    await f.at(12);
    await f.at(23);
    const escalation = f.queued(MANAGER)[0]!;
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const dispatch = () => hook(makeMessageDispatchHookContext({ thread: { id: MANAGER }, attempt: "start-turn", queuedMessages: [claimed(escalation)] }));
    const release = arrange(f);
    const before = f.harness.recheckCount;
    expect(await dispatch()).toMatchObject({ reason: "checking linked sessions" });
    await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(before));
    expect(await dispatch()).toMatchObject({ reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(f.queued(MANAGER)).toEqual([]));
    release();
    for (const minute of [24, 25, 26]) await f.at(minute);
    expect(f.sent(MANAGER)).toHaveLength(1);
    expect(f.stops()[0]).toMatchObject({ closed_reason: reason });
  });
});

describe("the bound on the sessions a walk asks about", () => {
  const limit = (threads: number) => {
    const before = WALK_LIMITS.threads;
    WALK_LIMITS.threads = threads;
    disposers.push(async () => { WALK_LIMITS.threads = before; });
  };

  it.each([[2, 1], [3, 0], [40, 0]])("counts %i linked workers the list leaves out before reading any", async (workers, sends) => {
    limit(3);
    const f = setup();
    const task = f.card("Example");
    for (let index = 0; index < workers; index++) {
      f.world.threads.set(`thr_worker${index}`, { archived: true });
      f.link(task.id, `thr_worker${index}`, "executor");
      f.world.omitted.add(`thr_worker${index}`);
    }
    await f.observe();
    await f.at(11);
    expect(f.sent(LEAD)).toHaveLength(sends);
    if (!sends) expect(f.world.reads.filter((read) => read.startsWith("list:thr_worker"))).toEqual([]);
  });

  it.each([["live", false], ["archived", true]])("counts %s child sessions", async (_name, archived) => {
    limit(3);
    const f = setup();
    f.card("Example");
    for (let index = 0; index < 5; index++) f.world.threads.set(`thr_child${index}`, { parent: LEAD, archived });
    await f.observe();
    await f.at(11);
    expect(f.world.sends).toEqual([]);
  });
});

describe("a lifted pause", () => {
  const pause = (f: ReturnType<typeof setup>, taskId: string) => startManualPause(f.db, taskId, "waits for a release", 24 * 60 * MINUTE, MANAGER);
  const resume = (f: ReturnType<typeof setup>, taskId: string) => f.harness.callRpc("resumeTask", { taskId, actor: MANAGER });
  const resumeNotices = (f: ReturnType<typeof setup>) => f.sent(LEAD).filter((message) => message.text.includes("work-board-pause-resumed:"));

  /** An idle lead's card, paused for longer than the reminder's threshold. */
  async function paused() {
    const f = setup();
    const task = f.card("Example");
    await f.observe();
    pause(f, task.id);
    await f.at(30);
    expect(f.world.sends).toEqual([]);
    return { f, task };
  }

  /** Holds the resume notice at its read of the lead, right after the resume is committed. */
  async function held(f: ReturnType<typeof setup>, taskId: string) {
    let release!: () => void;
    f.world.leadListGate = new Promise<void>((resolve) => { release = resolve; });
    await resume(f, taskId);
    await vi.waitFor(() => expect(f.world.leadListGate).toBeUndefined());
    return release;
  }

  it("is told to the idle lead once, and that stop is not reminded", async () => {
    const { f, task } = await paused();
    await resume(f, task.id);
    await vi.waitFor(() => expect(f.sent(LEAD)).toHaveLength(1));
    const text = f.sent(LEAD)[0]!.text;
    expect(text).toContain(`[LEA-${task.number}](/plugins/work-board/work-board/task/LEA-${task.number}) is in work again: its pause was lifted (reported actor: @thread:${MANAGER}).`);
    expect(text).toContain("Continue from its Current state");
    await f.at(31);
    await f.at(39);
    expect(f.sent(LEAD)).toHaveLength(1);
    // A new threshold after the turn the message started: the ordinary rules apply again.
    await f.at(41);
    expect(f.sent(LEAD)[1]!.text).toContain(LEAD_REMINDER_TAIL);
  });

  it("lets no reminder through a sweep while the message is being sent", async () => {
    const { f, task } = await paused();
    const release = await held(f, task.id);
    await f.at(31);
    expect(f.world.sends).toEqual([]);
    release();
    await vi.waitFor(() => expect(resumeNotices(f)).toHaveLength(1));
    expect(f.sent(LEAD)).toHaveLength(1);
  });

  it("withdraws an older queued reminder that reaches the gate while the message is being sent", async () => {
    const f = setup();
    const task = f.card("Example");
    await f.observe();
    await f.at(11);
    registerDispatchGate(f.bb);
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const reminder = f.queued(LEAD)[0]!;
    const dispatch = () => hook(makeMessageDispatchHookContext({ thread: { id: LEAD }, attempt: "start-turn", queuedMessages: [claimed(reminder)] }));
    pause(f, task.id);
    const release = await held(f, task.id);
    expect(await dispatch()).toMatchObject({ reason: "checking linked sessions" });
    await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
    expect(await dispatch()).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    release();
    await vi.waitFor(() => expect(resumeNotices(f)).toHaveLength(1));
    await vi.waitFor(() => expect(f.queued(LEAD)).toEqual([]));
  });

  it("leaves the stopped-lead reminder in place when the send fails", async () => {
    const { f, task } = await paused();
    const warn = vi.spyOn(f.bb.log, "warn");
    f.world.sendFails = true;
    await resume(f, task.id);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("Resume notice of")));
    f.world.sendFails = false;
    await f.at(31);
    expect(f.sent(LEAD)).toHaveLength(1);
    expect(f.sent(LEAD)[0]!.text).toContain(LEAD_REMINDER_TAIL);
  });
});

describe("a failed lead", () => {
  const OTHER = "thr_lead_two";
  /** The lead's turn fails `seconds` after the start. */
  const failAt = (f: ReturnType<typeof setup>, seconds: number, lead = LEAD, detail?: string) => {
    vi.setSystemTime(T0 + seconds * 1000);
    f.world.fail(lead, detail);
  };
  const retry = (f: ReturnType<typeof setup>) => { f.world.addRow(LEAD, "Please continue.", null).payload = { kind: "retry" }; };

  it("is told to the manager within two minutes, and gets no reminder", async () => {
    const f = setup();
    const task = f.card("Example");
    await f.observe();
    failAt(f, 30);
    await f.at(1);
    expect(f.world.sends).toEqual([]);
    await f.at(2);
    expect(f.sent(MANAGER)).toHaveLength(1);
    const text = f.sent(MANAGER)[0]!.text;
    expect(text).toContain("`Lead failed`: 1 lead ended its turn with an error");
    expect(text).toContain(`lead @thread:${LEAD}: [LEA-${task.number}](/plugins/work-board/work-board/task/LEA-${task.number}): In Progress`);
    expect(text).toContain("Error: Provider error: Weekly limit reached");
    expect(text).toContain("bb thread retry");
    await f.at(11);
    await f.at(30);
    expect(f.world.sends).toHaveLength(1);
  });

  it("is judged as soon as it is due, without waiting for the next scheduled pass", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0);
    const f = setup();
    f.card("Example");
    await f.observe();
    failAt(f, 10);
    await f.at(0.5);
    expect(f.world.sends).toEqual([]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(f.sent(MANAGER)).toHaveLength(1);
  });

  it("withdraws the reminder it had not read", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    await f.at(11);
    expect(f.queued(LEAD)).toHaveLength(1);
    failAt(f, 12 * 60);
    await f.at(14);
    expect(f.sent(MANAGER)).toHaveLength(1);
    await f.at(15);
    expect(f.queued(LEAD)).toEqual([]);
    expect(f.sent(LEAD)).toHaveLength(1);
  });

  it("says nothing while a retry or another message is queued, and tells a retry that fails again", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    failAt(f, 30);
    retry(f);
    await f.at(3);
    await f.at(30);
    expect(f.world.sends).toEqual([]);
    f.world.queue.length = 0;
    failAt(f, 31 * 60);
    await f.at(33);
    expect(f.sent(MANAGER)).toHaveLength(1);
    f.world.queue.length = 0;
    failAt(f, 40 * 60, LEAD, "Network is down");
    await f.at(42);
    expect(f.sent(MANAGER)).toHaveLength(2);
    expect(f.sent(MANAGER)[1]!.text).toContain("Network is down");
  });

  it("is told once across a restart", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    failAt(f, 30);
    await f.at(2);
    const restarted = await f.harness.reload((bb) => { registerTasksApi(bb, createStore(bb)); registerAttention(bb); });
    disposers.splice(0, disposers.length, async () => restarted.harness.dispose());
    vi.setSystemTime(T0 + 20 * MINUTE);
    await leadIdleService(restarted.bb).sweep();
    expect(f.world.sends).toHaveLength(1);
    // Only the stored record holds it back: the restarted pass does reach this failure.
    restarted.bb.storage.database().prepare("DELETE FROM lead_idle_stops").run();
    await leadIdleService(restarted.bb).sweep();
    expect(f.world.sends).toHaveLength(2);
  });

  it("names leads that failed together in one message", async () => {
    const f = setup();
    const first = f.card("First");
    f.world.threads.set(OTHER, {});
    const second = f.card("Second", "in_progress", OTHER);
    await f.observe();
    failAt(f, 30);
    failAt(f, 70, OTHER, "Network is down");
    // The first is a minute old, the second is not yet.
    await f.at(1.6);
    expect(f.world.sends).toEqual([]);
    await f.at(2.2);
    expect(f.sent(MANAGER)).toHaveLength(1);
    const text = f.sent(MANAGER)[0]!.text;
    expect(text).toContain("2 leads ended their turns");
    expect(text).toContain(`LEA-${first.number}`);
    expect(text).toContain(`LEA-${second.number}`);
    await f.at(5);
    expect(f.world.sends).toHaveLength(1);
  });

  it("is told again after a send that was refused", async () => {
    const f = setup();
    f.card("Example");
    await f.observe();
    failAt(f, 30);
    f.world.sendFails = true;
    await f.at(2);
    f.world.sendFails = false;
    await f.at(3);
    expect(f.sent(MANAGER)).toHaveLength(1);
  });

  it("leaves alone a card that is not reminded about", async () => {
    const f = setup();
    f.card("In backlog", "backlog");
    f.card("Closed", "done");
    await f.observe();
    failAt(f, 30);
    await f.at(3);
    expect(f.world.sends).toEqual([]);
  });
});
