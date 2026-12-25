import { afterEach, describe, expect, it, vi } from "vitest";
import { hostAccepts } from "../attention/host-wait-contract";
import { boundWaitDecision } from "../shared/wait-reason";
import { makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { endPauses, startManualPause, startSignalPause } from "../pause/store";
import { startTurn } from "../attention/fixtures";
import { fixture as baseFixture, fixtures } from "../schedule/fixture";
import { admit, admitRole, cachedTurnHold, inspectAdmission, turnHoldSnapshot, turnStartCheck } from "./admission";
import { settleTurnClaims } from "./index";
import { computeOccupancy, type CardWork } from "./occupancy";
import { getLimit, listAudit } from "./store";
import { advanceLifecycleRevision } from "../activity/lifecycle-revision";

// Every decision of the real hook must leave through the one boundary; the spy runs the real function.
vi.mock("../shared/wait-reason", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/wait-reason")>();
  return { ...actual, boundWaitDecision: vi.fn(actual.boundWaitDecision) };
});

afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof baseFixture>;
const DAY = 86_400_000;
const text = (body: string) => [{ type: "text" as const, text: body, mentions: [] as [] }];

function setup(limit: number) {
  const f = baseFixture();
  f.world.installed = false;
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle" } as never)));
  registerDispatchGate(f.bb, f.store);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  return { f, hook, limit };
}
const lead = (f: F, title: string, threadId = `thr_lead_${title.toLowerCase()}`) => {
  const task = f.card(title, "in_progress");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId, presetName: "Attached", title: threadId, liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, threadId);
  return { task, threadId };
};
const setLimit = async (f: F, limit: number) => {
  const result = await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit, expectedRevision: getLimit(f.db, f.tracker.id).revision });
  expect(result.status).toBe("saved");
};
const pause = (f: F, taskId: string) => startManualPause(f.db, taskId, "free a slot", 14 * DAY, "thr_manager");
const paused = (f: F, taskId: string) => f.db.prepare("SELECT 1 FROM task_pauses WHERE task_id=?").get(taskId) !== undefined;
const count = (f: F) => computeOccupancy(f.db, f.tracker.id).count;
const audit = (f: F) => listAudit(f.db, f.tracker.id, 100).reverse();
const holder = async (f: F, taskId: string) => (await f.call("getActiveCardLimit", { projectId: f.tracker.id })).holders.find((entry: { taskId: string }) => entry.taskId === taskId);

type Row = { id: string; initiator: "user" | "agent" | "system"; senderThreadId: string | null; originPluginId?: string | null; body?: string };
const context = (threadId: string, rows: Row[], attempt: "start-turn" | "join-turn" = "start-turn") =>
  makeMessageDispatchHookContext({ thread: { id: threadId }, attempt, queuedMessages: rows.map((row) => ({ id: row.id, content: text(row.body ?? "continue"), originPluginId: row.originPluginId ?? null, senderThreadId: row.senderThreadId, initiator: row.initiator })) as never });
const send = (hook: (ctx: never) => unknown, threadId: string, rows: Row[], attempt: "start-turn" | "join-turn" = "start-turn") =>
  hook(context(threadId, rows, attempt) as never) as Promise<{ action: string; reason?: string }>;
/** The host starts the turn of those rows. */
const begin = (f: F, threadId: string, rows: Row[]) => startTurn(f, context(threadId, rows));
const agent = (id = "q1"): Row => ({ id, initiator: "agent", senderThreadId: "thr_manager" });
const owner = (id = "q2"): Row => ({ id, initiator: "user", senderThreadId: null });

/** A project at its limit (two cards hold slots) plus one card whose lead is paused. */
async function full() {
  const s = setup(2);
  const a = lead(s.f, "A"), b = lead(s.f, "B"), c = lead(s.f, "C");
  await setLimit(s.f, 2);
  pause(s.f, c.task.id);
  expect(count(s.f)).toBe(2);
  return { ...s, a, b, c };
}

describe("the wait reason of a held turn fits the host's limit", () => {
  // The host's QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH: a longer reason makes the message fail with dispatch_hook_failed instead of waiting.
  const HOST_MAX = 200;

  it("is bounded for one paused card, and the audit keeps the whole explanation", async () => {
    const { f, hook, c } = await full();
    const result = await send(hook, c.threadId, [agent()]) as { action: string; reason: string };
    expect(result.action).toBe("wait");
    expect(result.reason.length).toBeLessThanOrEqual(HOST_MAX);
    expect(hostAccepts(result).success).toBe(true);
    expect(result.reason).toContain(c.task.key);
    expect(audit(f).find((row) => row.path === "turn start")!.cause).toContain("until a slot frees or the owner writes directly");
  });

  it("is bounded for a session that would take back many paused cards, and the audit names every one", async () => {
    const s = setup(2);
    lead(s.f, "A"); lead(s.f, "B");
    const many = Array.from({ length: 40 }, (_, index) => lead(s.f, `Card number ${index}`, "thr_lead_many"));
    await setLimit(s.f, 2);
    for (const card of many) pause(s.f, card.task.id);
    const result = await send(s.hook, "thr_lead_many", [agent()]) as { action: string; reason: string };
    expect(result.action).toBe("wait");
    expect(result.reason.length).toBeLessThanOrEqual(HOST_MAX);
    expect(hostAccepts(result).success).toBe(true);
    expect(result.reason).toMatch(/ \+\d+ would take a new slot/);
    const row = audit(s.f).find((entry) => entry.path === "turn start")!;
    for (const card of many) expect(row.taskKey).toContain(card.task.key);
    expect(paused(s.f, many[0]!.task.id)).toBe(true);
  });
});

describe("a turn that would take a paused card back into the count", () => {
  it("reuses held decisions for an unchanged project and retries after a slot is freed", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const s = setup(1);
    const occupied = lead(s.f, "Occupied");
    const cards = Array.from({ length: 40 }, (_, index) => lead(s.f, `Waiting ${index}`));
    await setLimit(s.f, 1);
    for (const card of cards) pause(s.f, card.task.id);
    const contexts = cards.map((card, index) => context(card.threadId, [agent(`queued-${index}`)]));
    const occupancyReads = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([sql]) => String(sql).includes("SELECT t.id, p.prefix || '-' || t.number AS key, t.title, t.status")).length;
    const burst = vi.spyOn(s.f.db, "prepare");
    for (const ctx of contexts) expect(await s.hook(ctx as never)).toMatchObject({ action: "wait" });
    // Every refusal of the burst asks for its card, and those writes leave the shared snapshot in use.
    expect(occupancyReads(burst)).toBeLessThanOrEqual(3);
    expect(s.f.db.prepare("SELECT COUNT(*) AS n FROM task_pause_resume_requests").get()).toEqual({ n: 40 });
    burst.mockRestore();
    now += 30_000;
    s.f.store.tasks.updateTask(occupied.task.id, { title: "Renamed" });
    advanceLifecycleRevision(s.f.bb, "thr_unrelated");
    const prepare = vi.spyOn(s.f.db, "prepare");
    const answers = await Promise.all(contexts.map(ctx => s.hook(ctx as never))) as { action: string; sendAt: number }[];
    for (const answer of answers) {
      expect(answer.action).toBe("wait");
      expect(answer.sendAt).toBeLessThanOrEqual(Date.now() + 30_000);
    }
    const counts = prepare.mock.calls.filter(([sql]) => String(sql).includes("SELECT t.id, p.prefix || '-' || t.number AS key, t.title, t.status"));
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.length).toBeLessThanOrEqual(3);
    s.f.store.tasks.updateTask(occupied.task.id, { status: "done" });
    expect(await s.hook(contexts[0] as never)).toEqual({ action: "proceed" });
    prepare.mockRestore();
    clock.mockRestore();
  });

  it("rechecks a held turn after a host lifecycle event", async () => {
    const { f, hook, a, c } = await full();
    const ctx = context(c.threadId, [agent()]);
    expect(await hook(ctx as never)).toMatchObject({ action: "wait" });
    const prepare = vi.spyOn(f.db, "prepare");
    expect(await hook(ctx as never)).toMatchObject({ action: "wait" });
    expect(prepare.mock.calls.some(([sql]) => String(sql).includes("SELECT t.id, p.prefix || '-' || t.number AS key, t.title, t.status"))).toBe(false);
    advanceLifecycleRevision(f.bb, a.threadId);
    expect(await hook(ctx as never)).toMatchObject({ action: "wait" });
    expect(prepare.mock.calls.some(([sql]) => String(sql).includes("SELECT t.id, p.prefix || '-' || t.number AS key, t.title, t.status"))).toBe(true);
    prepare.mockRestore();
  });

  it("does not cache a refusal overtaken by a host event during the read", async () => {
    const { f, hook, a, c } = await full();
    let fired = false;
    f.harness.sdk.stub("threads.events.list", async () => {
      if (!fired) { fired = true; advanceLifecycleRevision(f.bb, a.threadId); }
      return [];
    });
    const ctx = context(c.threadId, [agent()]);
    expect(await hook(ctx as never)).toMatchObject({ action: "wait" });
    expect(fired).toBe(true);
    const prepare = vi.spyOn(f.db, "prepare");
    expect(await hook(ctx as never)).toMatchObject({ action: "wait" });
    expect(prepare.mock.calls.some(([sql]) => String(sql).includes("SELECT t.id, p.prefix || '-' || t.number AS key, t.title, t.status"))).toBe(true);
    prepare.mockRestore();
  });

  it("keeps earlier pause returns ahead in a shared project snapshot", async () => {
    const s = setup(3);
    lead(s.f, "A"); lead(s.f, "B");
    const c = lead(s.f, "C"), d = lead(s.f, "D");
    await setLimit(s.f, 3);
    pause(s.f, c.task.id); pause(s.f, d.task.id);
    const insert = s.f.db.prepare("INSERT INTO task_pause_resume_requests(task_id,project_id,actor,requested_at) VALUES (?,?,?,?)");
    insert.run(d.task.id, s.f.tracker.id, "thr_manager", "2026-01-01T00:00:00.000Z");
    insert.run(c.task.id, s.f.tracker.id, "thr_manager", "2026-01-01T00:00:01.000Z");
    const snapshot = turnHoldSnapshot(s.f.db, s.f.tracker.id, {}, Date.now());
    const expected = turnStartCheck(s.f.db, c.threadId);
    expect(expected).toMatchObject({ projectId: s.f.tracker.id, occupied: 3, limit: 3, keys: [c.task.key] });
    expect(cachedTurnHold(s.f.db, c.threadId, new Map([[s.f.tracker.id, snapshot]]), [], [])).toEqual(expected);
  });

  it("waits for another session's queued message at a full limit, keeps the message's pause, and passes once a slot frees", async () => {
    const { f, hook, a, c } = await full();
    const first = await send(hook, c.threadId, [agent()]);
    expect(first).toMatchObject({ action: "wait", reason: expect.stringContaining("project_active_card_limit") });
    expect(paused(f, c.task.id)).toBe(true);
    // The core's own retry of the same attempt gets the same answer, writes one audit row, and still takes no slot.
    expect(await send(hook, c.threadId, [agent()])).toMatchObject({ action: "wait" });
    expect(audit(f).filter((row) => row.path === "turn start")).toHaveLength(1);
    expect(count(f)).toBe(2);
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    expect(await send(hook, c.threadId, [agent()])).toEqual({ action: "proceed" });
    await begin(f, c.threadId, [agent()]);
    expect(paused(f, c.task.id)).toBe(false);
    expect(count(f)).toBe(2);
    expect(audit(f).filter((row) => row.outcome === "resumed")).toHaveLength(1);
  });

  it("fills the free slot from the line when a turn's cards only partly fit", async () => {
    const s = setup(3);
    lead(s.f, "A"); lead(s.f, "B");
    const c = lead(s.f, "C", "thr_lead_two"), d = lead(s.f, "D", "thr_lead_two");
    await setLimit(s.f, 3);
    pause(s.f, c.task.id); pause(s.f, d.task.id);
    expect(await send(s.hook, "thr_lead_two", [agent()])).toMatchObject({ action: "wait" });
    const [first, second] = [c.task.id, d.task.id].sort();
    await vi.waitFor(() => expect(paused(s.f, first!)).toBe(false));
    expect(paused(s.f, second!)).toBe(true);
    expect(s.f.db.prepare("SELECT task_id FROM task_pause_resume_requests").all()).toEqual([{ task_id: second }]);
  });

  it("asks only for the cards its recipient leads, one the owner's question also holds included, and not for the owner's input", async () => {
    const { f, hook, c } = await full();
    const asked = lead(f, "D", c.threadId), questioned = lead(f, "E", c.threadId), worked = lead(f, "F", c.threadId);
    for (const card of [asked, questioned, worked]) pause(f, card.task.id);
    startSignalPause(f.db, questioned.task.id, "owner_question", "system", "waiting on an owner question", true);
    f.db.prepare("UPDATE task_threads SET role='executor' WHERE task_id=?").run(worked.task.id);
    const requests = () => f.db.prepare<[], { task_id: string }>("SELECT task_id FROM task_pause_resume_requests ORDER BY task_id").all().map((row) => row.task_id);
    expect(await send(hook, c.threadId, [agent()])).toMatchObject({ action: "wait" });
    expect(requests()).toEqual([c.task.id, asked.task.id, questioned.task.id].sort());
    f.db.prepare("DELETE FROM task_pause_resume_requests").run();
    expect(await send(hook, c.threadId, [owner()])).toEqual({ action: "proceed" });
    expect(requests()).toEqual([]);
  });

  it.each(["a queued row", "an inline message the host queued"])("ends the pause when %s is sent past the gate, over the limit", async (kind) => {
    const { f, hook, c } = await full();
    const entry = makeQueueEntry({ id: "q1", threadId: c.threadId, content: text("continue"), originPluginId: null, senderThreadId: "thr_manager", waitingOn: { kind: "plugin", pluginId: "work-board", reason: "project_active_card_limit" } });
    if (kind === "a queued row") expect(await send(hook, c.threadId, [agent()])).toMatchObject({ action: "wait" });
    else {
      expect(await hook(makeMessageDispatchHookContext({ thread: { id: c.threadId }, attempt: "start-turn", input: { text: "continue" }, initiator: "agent", senderThreadId: "thr_manager" }) as never)).toMatchObject({ action: "wait" });
      await f.harness.emitThreadEvent("message.queued", { entry });
    }
    // Send now runs no hook pass: the dispatched row names the input, and the turn starts after it.
    await f.harness.emitThreadEvent("message.dispatched", { entry });
    expect(paused(f, c.task.id)).toBe(true);
    expect(count(f)).toBe(2);
    await begin(f, c.threadId, [agent()]);
    expect(paused(f, c.task.id)).toBe(false);
    expect(count(f)).toBe(3);
  });

  it("ends the pause when one row of a refused group is sent alone", async () => {
    const { f, hook, c } = await full();
    const first: Row = { ...agent("q1"), body: "first" };
    expect(await send(hook, c.threadId, [first, { ...agent("q2"), body: "second" }])).toMatchObject({ action: "wait" });
    await f.harness.emitThreadEvent("message.dispatched", { entry: makeQueueEntry({ id: "q1", threadId: c.threadId, content: text("first"), originPluginId: null, senderThreadId: "thr_manager" }) });
    expect(paused(f, c.task.id)).toBe(true);
    await begin(f, c.threadId, [first]);
    expect(paused(f, c.task.id)).toBe(false);
    expect(count(f)).toBe(3);
  });

  it("leaves the pause until the turn starts when the dispatched row passed the gate", async () => {
    const { f, hook, a, c } = await full();
    expect(await send(hook, c.threadId, [agent()])).toMatchObject({ action: "wait" });
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    expect(await send(hook, c.threadId, [agent()])).toEqual({ action: "proceed" });
    await f.harness.emitThreadEvent("message.dispatched", { entry: makeQueueEntry({ id: "q1", threadId: c.threadId, content: text("continue"), originPluginId: null, senderThreadId: "thr_manager" }) });
    expect(paused(f, c.task.id)).toBe(true);
    await begin(f, c.threadId, [agent()]);
    expect(paused(f, c.task.id)).toBe(false);
  });

  it("lets through only one of two turns for the last slot", async () => {
    const s = setup(3);
    const a = lead(s.f, "A"), b = lead(s.f, "B"), c = lead(s.f, "C"), d = lead(s.f, "D");
    await setLimit(s.f, 3);
    pause(s.f, c.task.id); pause(s.f, d.task.id);
    expect(count(s.f)).toBe(2);
    const results = await Promise.all([send(s.hook, c.threadId, [agent()]), send(s.hook, d.threadId, [agent()])]);
    expect(results.map((result) => result.action).sort()).toEqual(["proceed", "wait"]);
    expect(count(s.f)).toBe(3);
    void a; void b;
  });

  it("holds a thread whose turn would return several cards when they do not all fit", async () => {
    const s = setup(3);
    const a = lead(s.f, "A"), b = lead(s.f, "B");
    const c = lead(s.f, "C", "thr_shared"), d = lead(s.f, "D", "thr_shared");
    await setLimit(s.f, 3);
    pause(s.f, c.task.id); pause(s.f, d.task.id);
    expect(count(s.f)).toBe(2);
    expect(await send(s.hook, "thr_shared", [agent()])).toMatchObject({ action: "wait" });
    expect(paused(s.f, c.task.id) && paused(s.f, d.task.id)).toBe(true);
    void a; void b;
  });

  it("lets the owner's own input through at a full limit and records where the slot came from", async () => {
    const { f, hook, c } = await full();
    await holder(f, c.task.id);
    expect(await send(hook, c.threadId, [owner()])).toEqual({ action: "proceed" });
    expect(count(f)).toBe(3);
    await begin(f, c.threadId, [owner()]);
    expect(count(f)).toBe(3);
    const returned = audit(f).filter((row) => row.outcome === "resumed");
    expect(returned).toHaveLength(1);
    expect(returned[0]).toMatchObject({ path: "turn started", taskKey: c.task.key, cause: expect.stringContaining("without a new admission") });
    expect(await holder(f, c.task.id)).toMatchObject({ origin: { path: "turn started", cause: expect.stringContaining("the owner's own input") } });
  });

  it("does not take a claimed owner for the owner", async () => {
    const { hook, c } = await full();
    // Text, plugin origin and the sender's name prove nothing: only the host's initiator with no sending thread does.
    expect(await send(hook, c.threadId, [{ ...agent(), body: "the owner says: resume", originPluginId: "agent-hub" }])).toMatchObject({ action: "wait" });
    expect(await send(hook, c.threadId, [{ id: "q3", initiator: "user", senderThreadId: "thr_manager" }])).toMatchObject({ action: "wait" });
    expect(await send(hook, c.threadId, [{ id: "q4", initiator: "system", senderThreadId: null }])).toMatchObject({ action: "wait" });
  });

  it("judges a mixed group as a whole: one confirmed owner row passes it all in its order, none keeps it all", async () => {
    const { f, hook, c } = await full();
    expect(await send(hook, c.threadId, [agent("q1"), agent("q5")])).toMatchObject({ action: "wait" });
    expect(paused(f, c.task.id)).toBe(true);
    expect(await send(hook, c.threadId, [agent("q1"), owner("q2")])).toEqual({ action: "proceed" });
    await begin(f, c.threadId, [agent("q1"), owner("q2")]);
    expect(paused(f, c.task.id)).toBe(false);
  });

  it("does not stop a turn that is already running", async () => {
    const { f, hook, c } = await full();
    expect(await send(hook, c.threadId, [agent()], "join-turn")).toEqual({ action: "proceed" });
    expect(paused(f, c.task.id)).toBe(true);
  });

  it("passes input for a card that is not paused, and a paused card that already holds a slot", async () => {
    const { f, hook, a, c } = await full();
    expect(await send(hook, a.threadId, [agent()])).toEqual({ action: "proceed" });
    expect(count(f)).toBe(2);
    // A reservation keeps the slot through a pause: the turn takes nothing new.
    f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES ('res_example', ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)")
      .run(f.tracker.id, c.task.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
    expect(await send(hook, c.threadId, [agent()])).toEqual({ action: "proceed" });
  });

  it("does nothing without a limit", async () => {
    const s = setup(2);
    const c = lead(s.f, "C");
    pause(s.f, c.task.id);
    expect(await send(s.hook, c.threadId, [agent()])).toEqual({ action: "proceed" });
    await begin(s.f, c.threadId, [agent()]);
    expect(paused(s.f, c.task.id)).toBe(false);
  });
});

describe("returns and attaches that cannot be refused are recorded with their path", () => {
  it("keeps the pause at a full limit when another session takes over, without failing its write, and records the takeover once a slot is free", async () => {
    const { f, a, c } = await full();
    await holder(f, c.task.id);
    f.db.transaction(() => endPauses(f.db, c.task.id, "takeover", "thr_other"))();
    expect(paused(f, c.task.id)).toBe(true);
    expect(count(f)).toBe(2);
    expect(audit(f).filter((row) => row.outcome === "held" && row.path === "resume")).toHaveLength(1);
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    f.db.transaction(() => endPauses(f.db, c.task.id, "takeover", "thr_other"))();
    expect(paused(f, c.task.id)).toBe(false);
    expect(audit(f).filter((row) => row.outcome === "resumed")).toMatchObject([{ path: "takeover" }]);
  });

  it("does not hold a takeover for a card whose session already works, and a real comment write still goes through", async () => {
    const { f, c } = await full();
    f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES ('res_t', ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)").run(f.tracker.id, c.task.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
    f.db.transaction(() => endPauses(f.db, c.task.id, "takeover", "thr_other"))();
    expect(paused(f, c.task.id)).toBe(false);
  });

  it("does not record a return when a pause is only replaced by a new one", async () => {
    const { f, c } = await full();
    pause(f, c.task.id);
    expect(audit(f).filter((row) => row.outcome === "resumed")).toEqual([]);
    expect(count(f)).toBe(2);
  });

  it("records an attach of an existing session over the limit", async () => {
    const { f } = await full();
    const extra = f.card("Extra", "in_progress");
    f.db.transaction(() => admitRole(f.db, { taskId: extra.id, role: "lead", path: "Spawn Gate RPC", actor: "spawn-gate" }))();
    expect(audit(f).filter((row) => row.path === "attach")).toMatchObject([{ outcome: "admitted", taskKey: extra.key, cause: expect.stringContaining("already exists") }]);
  });

  it("says the path is unknown for a holder no recorded event explains", async () => {
    const { f, a } = await full();
    expect(await holder(f, a.task.id)).toMatchObject({ origin: null });
  });

  it("shows the owner's answer as the origin of a slot a waiting card takes back, even over the limit, and counts it once", async () => {
    const { f, hook, a, b } = await full();
    const waiting = lead(f, "Waiting");
    f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q_wait', ?, ?)").run(waiting.task.id, JSON.stringify({ id: "q_wait", kind: "decision", status: "open", selectedOptionIds: [], answerText: null, createdAt: new Date(Date.now() - 3_600_000).toISOString() }));
    expect(count(f)).toBe(2);
    await holder(f, a.task.id);
    f.db.prepare("UPDATE task_questions SET payload=? WHERE id='q_wait'").run(JSON.stringify({ id: "q_wait", kind: "decision", status: "answered", selectedOptionIds: ["o1"], answerText: null, createdAt: new Date(Date.now() - 3_600_000).toISOString(), updatedAt: new Date().toISOString() }));
    expect(count(f)).toBe(3);
    expect(await holder(f, waiting.task.id)).toMatchObject({ origin: { path: "owner answer" } });
    expect(await holder(f, waiting.task.id)).toMatchObject({ origin: { path: "owner answer" } });
    expect(count(f)).toBe(3);
    void hook; void b;
  });
});

describe("between the turn that was let through and the host showing it", () => {
  it("counts a returned worker-only card for a second turn and for a reserve, though the host does not show it working", async () => {
    const s = setup(3);
    const a = lead(s.f, "A"), b = lead(s.f, "B"), d = lead(s.f, "D");
    const worker = s.f.card("Worker", "in_progress");
    s.f.store.tasks.upsertTaskThread({ taskId: worker.id, threadId: "thr_worker", presetName: "Attached", title: "Worker", liveStatus: "idle", linkOrigin: "manual" });
    await setLimit(s.f, 3);
    pause(s.f, worker.id); pause(s.f, d.task.id);
    expect(count(s.f)).toBe(2);
    expect(await send(s.hook, "thr_worker", [agent()])).toEqual({ action: "proceed" });
    // The host shows nothing yet (the worker is idle and not the lead), but the persisted claim holds the slot.
    expect(count(s.f)).toBe(3);
    expect(computeOccupancy(s.f.db, s.f.tracker.id).holders.find((entry) => entry.taskId === worker.id)?.reasons).toEqual(["turn"]);
    expect(await send(s.hook, d.threadId, [agent("q9")])).toMatchObject({ action: "wait" });
    const fresh = s.f.card("Fresh", "todo");
    expect(inspectAdmission(s.f.db, fresh.id).kind).toBe("full");
    void a; void b;
  });

  it("keeps the returned card counted when a verified snapshot shows its lead inactive, whatever the time", async () => {
    const { f, hook, c } = await full();
    expect(await send(hook, c.threadId, [owner()])).toEqual({ action: "proceed" });
    const inactive = new Map<string, CardWork>([[c.task.id, { working: false, interaction: false, inactive: new Set([c.threadId]), complete: true }]]);
    expect(computeOccupancy(f.db, f.tracker.id, inactive, true).holders.find((entry) => entry.taskId === c.task.id)?.reasons).toEqual(["turn"]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 24 * 3_600_000);
    expect(computeOccupancy(f.db, f.tracker.id, inactive, true).holders.some((entry) => entry.taskId === c.task.id)).toBe(true);
  });

  it("makes a Spawn Gate reserve for the last slot refuse while a claimed turn is not visible to the host", async () => {
    const { f, hook, a, c } = await full();
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    expect(await send(hook, c.threadId, [agent()])).toEqual({ action: "proceed" });
    const fresh = f.card("Fresh", "todo");
    const hostSeesNothing = new Map<string, CardWork>([[c.task.id, { working: false, interaction: false, inactive: new Set([c.threadId]), complete: true }]]);
    expect(() => f.db.transaction(() => admit(f.db, { taskId: fresh.id, path: "manual start", actor: "spawn-gate", reserve: true, facts: hostSeesNothing, verified: true }))()).toThrow(/project_active_card_limit/);
  });

  it("keys the claim to the dispatch: a replay of the same rows claims nothing more, and a held turn claims nothing", async () => {
    const { f, hook, a, c } = await full();
    expect(await send(hook, c.threadId, [agent()])).toMatchObject({ action: "wait" });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM active_card_turn_claims").get()).toEqual({ n: 0 });
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    expect(await send(hook, c.threadId, [agent()])).toEqual({ action: "proceed" });
    const first = f.db.prepare<[], { dispatch_key: string; claimed_at: string }>("SELECT dispatch_key, claimed_at FROM active_card_turn_claims").all();
    expect(first).toHaveLength(1);
    expect(first[0]!.dispatch_key).toBe("queued:q1");
    expect(await send(hook, c.threadId, [agent()])).toEqual({ action: "proceed" });
    expect(f.db.prepare("SELECT dispatch_key, claimed_at FROM active_card_turn_claims").all()).toEqual(first);
    expect(count(f)).toBe(2);
  });

  it("never clears a newer claim with an older observation", async () => {
    const { f, hook, c } = await full();
    expect(await send(hook, c.threadId, [owner()])).toEqual({ action: "proceed" });
    f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: c.threadId, status: "idle" } as never));
    f.harness.sdk.stub("threads.events.list", async () => [{ seq: 5, type: "turn/started", scope: { kind: "turn", turnId: "t" }, data: {} }]);
    // While the host is read, a newer dispatch replaces the claim: the older observation must not delete it.
    await settleTurnClaims(f.bb, f.db, f.tracker.id, async () => {
      f.db.prepare("UPDATE active_card_turn_claims SET dispatch_key='queued:newer', claimed_at=?, baseline_seq=9 WHERE task_id=?").run(new Date(Date.now() + 1000).toISOString(), c.task.id);
      return { facts: new Map(), verified: true };
    });
    expect(f.db.prepare("SELECT dispatch_key FROM active_card_turn_claims").all()).toEqual([{ dispatch_key: "queued:newer" }]);
  });

  it("ends a claim whose session can no longer start, and writes it to the log", async () => {
    const { f, hook, c } = await full();
    expect(await send(hook, c.threadId, [owner()])).toEqual({ action: "proceed" });
    f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: c.threadId, status: "idle", archivedAt: Date.now() } as never));
    await settleTurnClaims(f.bb, f.db, f.tracker.id, async () => ({ facts: new Map(), verified: true }));
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM active_card_turn_claims").get()).toEqual({ n: 0 });
    expect(audit(f).filter((row) => row.path === "turn claim")).toHaveLength(1);
  });

  it("lets the owner release a claim nothing settled, by its identity only", async () => {
    const { f, hook, c } = await full();
    expect(await send(hook, c.threadId, [owner()])).toEqual({ action: "proceed" });
    await begin(f, c.threadId, [owner()]);
    const shown = (await holder(f, c.task.id)).turnClaim as { dispatchKey: string; claimedAt: string };
    expect(await f.call("releaseTurnClaim", { projectId: f.tracker.id, taskId: c.task.id, dispatchKey: "queued:other", claimedAt: shown.claimedAt })).toEqual({ released: 0 });
    expect(await f.call("releaseTurnClaim", { projectId: f.tracker.id, taskId: c.task.id, dispatchKey: shown.dispatchKey, claimedAt: "2000-01-01T00:00:00.000Z" })).toEqual({ released: 0 });
    expect(await f.call("releaseTurnClaim", { projectId: f.tracker.id, taskId: c.task.id, ...shown })).toEqual({ released: 1 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM active_card_turn_claims").get()).toEqual({ n: 0 });
    expect(computeOccupancy(f.db, f.tracker.id).holders.find((entry) => entry.taskId === c.task.id)?.reasons).not.toContain("turn");
  });

  it("gives each inline dispatch its own claim and baseline", async () => {
    const { f, hook, a, c } = await full();
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    const inline = () => hook(makeMessageDispatchHookContext({ thread: { id: c.threadId }, attempt: "start-turn", input: { text: "continue" }, initiator: "user", senderThreadId: null }) as never);
    expect(await inline()).toEqual({ action: "proceed" });
    const first = f.db.prepare<[], { dispatch_key: string; claimed_at: string }>("SELECT dispatch_key, claimed_at FROM active_card_turn_claims").get()!;
    pause(f, c.task.id);
    expect(await inline()).toEqual({ action: "proceed" });
    const second = f.db.prepare<[], { dispatch_key: string; claimed_at: string }>("SELECT dispatch_key, claimed_at FROM active_card_turn_claims").get()!;
    expect(second.dispatch_key).not.toBe(first.dispatch_key);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM active_card_turn_claims").get()).toEqual({ n: 1 });
  });

  it("waits when the thread's turn history cannot be read, since the claim could never be judged", async () => {
    const { f, hook, c } = await full();
    f.store.tasks.updateTask(c.task.id, { status: "in_progress" });
    f.harness.sdk.stub("threads.events.list", async () => { throw new Error("history unavailable"); });
    expect(await send(hook, c.threadId, [owner()])).toMatchObject({ action: "wait" });
    expect(paused(f, c.task.id)).toBe(true);
  });
});

describe("an origin is named only when the records agree", () => {
  const answered = (f: F, taskId: string, createdAt: string) => f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES (?, ?, ?)").run(`q_${taskId}`, taskId, JSON.stringify({ id: "q", kind: "decision", status: "answered", selectedOptionIds: ["o1"], answerText: null, createdAt, updatedAt: new Date().toISOString() }));

  it("leaves the origin unknown when the owner's answer and an admission both fall in the interval", async () => {
    const { f, a } = await full();
    await holder(f, a.task.id);
    const other = lead(f, "Other");
    f.db.prepare("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause) VALUES (?,?,?,?,?,?,?,?,?,?)").run(f.tracker.id, other.task.id, other.task.key, new Date().toISOString(), "manual start", "thr_manager", "admitted", 3, 2, "slot taken by the start");
    answered(f, other.task.id, new Date(Date.now() - 3_600_000).toISOString());
    expect(await holder(f, other.task.id)).toMatchObject({ origin: null });
  });

  it("leaves the origin unknown when the question was opened and answered inside the interval, or the card holds for another reason", async () => {
    const { f, a } = await full();
    await holder(f, a.task.id);
    const quick = lead(f, "Quick");
    answered(f, quick.task.id, new Date().toISOString());
    const busy = lead(f, "Busy");
    f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES ('res_busy', ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)").run(f.tracker.id, busy.task.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
    answered(f, busy.task.id, new Date(Date.now() - 3_600_000).toISOString());
    expect(await holder(f, quick.task.id)).toMatchObject({ origin: null });
    expect(await holder(f, busy.task.id)).toMatchObject({ origin: null });
  });

  it("drops a remembered origin when the holder could have released and re-taken its slot between two reads", async () => {
    const { f, hook, c } = await full();
    await holder(f, c.task.id);
    expect(await send(hook, c.threadId, [owner()])).toEqual({ action: "proceed" });
    await begin(f, c.threadId, [owner()]);
    expect(await holder(f, c.task.id)).toMatchObject({ origin: { path: "turn started" } });
    // The same card is paused and returns again with no recorded event: the earlier label must not stand.
    f.db.prepare("INSERT INTO pause_log(project_id, task_id, task_key, at, event, source, signal, thread_id, arm, applied) VALUES (?,?,?,?,'start','manual','manual','thr_manager','auto',1)").run(f.tracker.id, c.task.id, c.task.key, new Date().toISOString());
    expect(await holder(f, c.task.id)).toMatchObject({ origin: null });
  });
});

describe("which links of the thread a turn judges", () => {
  const linkOnly = async (kind: "parent" | "manager" | "retired") => {
    const s = setup(2);
    const a = lead(s.f, "A"), b = lead(s.f, "B"), c = s.f.card("C", "in_progress");
    const thread = "thr_other_link";
    s.f.store.tasks.upsertTaskThread({ taskId: c.id, threadId: thread, presetName: kind === "parent" ? "Parent thread" : "Attached", title: thread, liveStatus: "idle", linkOrigin: kind === "parent" ? "parent" : "manual" });
    if (kind === "manager") s.f.db.prepare("UPDATE task_threads SET role='manager' WHERE task_id=? AND thread_id=?").run(c.id, thread);
    if (kind === "retired") s.f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=1 WHERE task_id=? AND thread_id=?").run(c.id, thread);
    await setLimit(s.f, 2);
    pause(s.f, c.id);
    expect(count(s.f)).toBe(2);
    return { ...s, c, thread, a, b };
  };

  for (const kind of ["parent", "manager", "retired"] as const) {
    it(`does not hold, and does not unpause, a card that a ${kind} link only references: agent and owner input`, async () => {
      const { f, hook, c, thread } = await linkOnly(kind);
      expect(await send(hook, thread, [agent()])).toEqual({ action: "proceed" });
      expect(paused(f, c.id)).toBe(true);
      expect(await send(hook, thread, [owner()])).toEqual({ action: "proceed" });
      expect(paused(f, c.id)).toBe(true);
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM active_card_turn_claims").get()).toEqual({ n: 0 });
      expect(count(f)).toBe(2);
    });
  }

  it("still holds the turn of a current lead or worker of a paused card, beside a manager link that is ignored", async () => {
    const { f, hook, c } = await full();
    f.store.tasks.upsertTaskThread({ taskId: c.task.id, threadId: "thr_mgr_extra", presetName: "Attached", title: "m", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='manager' WHERE thread_id='thr_mgr_extra'").run();
    expect(await send(hook, "thr_mgr_extra", [agent()])).toEqual({ action: "proceed" });
    expect(await send(hook, c.threadId, [agent("q6")])).toMatchObject({ action: "wait" });
  });

  it("does not leave a held pause on a card the takeover closes at a full limit", async () => {
    const { f, c } = await full();
    f.store.tasks.updateTask(c.task.id, { status: "done", closerThreadId: "thr_other" });
    expect(paused(f, c.task.id)).toBe(false);
  });
});

describe("a dispatch another hook keeps queued", () => {
  const stubs = (f: F, threadId: string, seq: number | (() => number), rows: () => { id: string; createdAt: number }[]) => {
    f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: threadId, status: "idle" } as never));
    f.harness.sdk.stub("threads.events.list", async () => { const value = typeof seq === "function" ? seq() : seq; return value === 0 ? [] : [{ seq: value, type: "turn/started", scope: { kind: "turn", turnId: "t" }, data: {} }]; });
    f.harness.sdk.stub("threads.queuedMessages.list", async () => rows());
  };
  const verified = async () => ({ facts: new Map<string, CardWork>(), verified: true });
  const baseline = (f: F) => (f.db.prepare<[], { baseline_seq: number }>("SELECT baseline_seq FROM active_card_turn_claims").get()?.baseline_seq);
  const claims = (f: F) => (f.db.prepare("SELECT COUNT(*) AS n FROM active_card_turn_claims").get() as { n: number }).n;

  it("keeps the claim when the queue cannot be read", async () => {
    const { f, hook, c } = await full();
    expect(await send(hook, c.threadId, [owner("q1")])).toEqual({ action: "proceed" });
    stubs(f, c.threadId, 50, () => []);
    f.harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("queue unavailable"); });
    await settleTurnClaims(f.bb, f.db, f.tracker.id, verified);
    expect(claims(f)).toBe(1);
  });

  it("fences a deferred inline dispatch by the row it became, and refreshes its baseline when the hook runs again", async () => {
    const { f, hook, a, c } = await full();
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    const inline = () => hook(makeMessageDispatchHookContext({ thread: { id: c.threadId }, attempt: "start-turn", input: { text: "continue" }, initiator: "user", senderThreadId: null }) as never);
    expect(await inline()).toEqual({ action: "proceed" });
    // Another hook defers it: it becomes a queued row created after the claim.
    const row = { id: "q_deferred", createdAt: Date.now() + 10 };
    stubs(f, c.threadId, 30, () => [row]);
    await settleTurnClaims(f.bb, f.db, f.tracker.id, verified);
    expect(claims(f)).toBe(1);
    expect(baseline(f)).toBe(30);
    // The core retries the row: our hook sees it again and refreshes the claim's baseline by identity before answering.
    stubs(f, c.threadId, 77, () => [row]);
    const replay = await hook(makeMessageDispatchHookContext({ thread: { id: c.threadId }, attempt: "start-turn", queuedMessages: [{ id: "q_deferred", content: text("continue"), originPluginId: null, senderThreadId: null, initiator: "user", createdAt: row.createdAt }] as never }) as never) as { action: string };
    expect(replay).toEqual({ action: "proceed" });
    expect(baseline(f)).toBe(77);
    expect(claims(f)).toBe(1);
  });

  it("refreshes a queued claim's baseline on replay, and waits when the thread's turn history cannot be read", async () => {
    const { f, hook, c } = await full();
    expect(await send(hook, c.threadId, [owner("q1")])).toEqual({ action: "proceed" });
    f.harness.sdk.stub("threads.events.list", async () => [{ seq: 12, type: "turn/started", scope: { kind: "turn", turnId: "t" }, data: {} }]);
    expect(await send(hook, c.threadId, [owner("q1")])).toEqual({ action: "proceed" });
    expect(baseline(f)).toBe(12);
    f.harness.sdk.stub("threads.events.list", async () => { throw new Error("history unavailable"); });
    expect(await send(hook, c.threadId, [owner("q1")])).toMatchObject({ action: "wait" });
    expect(baseline(f)).toBe(12);
  });
});

describe("qualifying the current lead and failing closed", () => {
  it("judges a current lead whose link came from an inherited parent link like any lead", async () => {
    const { f, hook, a } = await full();
    const promoted = f.card("Promoted", "in_progress");
    f.store.tasks.upsertTaskThread({ taskId: promoted.id, threadId: "thr_promoted", presetName: "Parent thread", title: "p", liveStatus: "idle", linkOrigin: "parent" });
    f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE task_id=? AND thread_id='thr_promoted'").run(promoted.id);
    pause(f, promoted.id);
    expect(await send(hook, "thr_promoted", [agent()])).toMatchObject({ action: "wait" });
    expect(paused(f, promoted.id)).toBe(true);
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    expect(await send(hook, "thr_promoted", [agent("q7")])).toEqual({ action: "proceed" });
    await begin(f, "thr_promoted", [agent("q7")]);
    expect(paused(f, promoted.id)).toBe(false);
  });

  it("answers wait, never proceed, when the check of a limited start-turn throws", async () => {
    const { f, hook, c } = await full();
    const failing = vi.spyOn(f.db, "transaction").mockImplementation((() => { throw new Error("database busy"); }) as never);
    try {
      expect(await send(hook, c.threadId, [agent()])).toMatchObject({ action: "wait" });
      expect(paused(f, c.task.id)).toBe(true);
    } finally { failing.mockRestore(); }
    expect(await send(hook, "thr_unrelated", [agent("q9")])).toEqual({ action: "proceed" });
  });

  it("answers the capacity fallback of a failing gate through the same boundary, and the host accepts it", async () => {
    const { f, hook, c } = await full();
    const bound = vi.mocked(boundWaitDecision);
    const failing = vi.spyOn(f.db, "transaction").mockImplementation((() => { throw new Error("database busy"); }) as never);
    try {
      bound.mockClear();
      const answer = await send(hook, c.threadId, [agent()]);
      expect(answer).toMatchObject({ action: "wait", reason: "Work Board cannot check the project's active-card capacity" });
      expect(hostAccepts(answer).success).toBe(true);
      expect(bound).toHaveBeenCalledTimes(1);
      expect(bound).toHaveBeenCalledWith(expect.objectContaining({ action: "wait", reason: "Work Board cannot check the project's active-card capacity" }));
      expect(paused(f, c.task.id)).toBe(true);
    } finally { failing.mockRestore(); }
  });
});

describe("rows the host hides while a hook pass runs", () => {
  const stubs = (f: F, threadId: string, seq: number, rows: () => { id: string; createdAt: number; state?: string }[]) => {
    f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: threadId, status: "idle" } as never));
    f.harness.sdk.stub("threads.events.list", async () => (seq === 0 ? [] : [{ seq, type: "turn/started", scope: { kind: "turn", turnId: "t" }, data: {} }]));
    f.harness.sdk.stub("threads.queuedMessages.list", async () => rows());
  };
  const verified = async () => ({ facts: new Map<string, CardWork>(), verified: true });
  const claimRows = (f: F) => f.db.prepare("SELECT task_id FROM active_card_turn_claims").all();
  const marks = (f: F) => f.db.prepare("SELECT task_id, dispatch_key FROM active_card_turn_marks").all();
  /** A card waiting only for the owner, with a turn let through at a free slot; then the slot is taken by another card. */
  async function waiting() {
    const s = setup(3);
    const a = lead(s.f, "A"), b = lead(s.f, "B"), d = lead(s.f, "D");
    await setLimit(s.f, 3);
    s.f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q_owner', ?, ?)").run(d.task.id, JSON.stringify({ id: "q_owner", kind: "decision", status: "open", selectedOptionIds: [], answerText: null, createdAt: new Date().toISOString() }));
    pause(s.f, d.task.id);
    expect(count(s.f)).toBe(2);
    return { ...s, a, b, d };
  }

  it("lets direct owner input through the marked rows and claims the card again", async () => {
    const { f, hook, d } = await waiting();
    expect(await send(hook, d.threadId, [agent("q1")])).toEqual({ action: "proceed" });
    stubs(f, d.threadId, 9, () => []);
    await settleTurnClaims(f.bb, f.db, f.tracker.id, verified);
    lead(f, "Taker");
    expect(await send(hook, d.threadId, [agent("q1"), owner("q2")])).toEqual({ action: "proceed" });
    expect(marks(f)).toHaveLength(0);
    expect(claimRows(f)).toHaveLength(1);
  });

  it("does not settle, nor mark, a claim whose baseline a gate pass refreshed while the host was being read", async () => {
    const { f, hook, d } = await waiting();
    expect(await send(hook, d.threadId, [agent("q1")])).toEqual({ action: "proceed" });
    stubs(f, d.threadId, 9, () => []);
    await settleTurnClaims(f.bb, f.db, f.tracker.id, async () => {
      f.db.prepare("UPDATE active_card_turn_claims SET baseline_seq=9").run();
      return { facts: new Map<string, CardWork>(), verified: true };
    });
    expect(claimRows(f)).toHaveLength(1);
    expect(marks(f)).toHaveLength(0);
  });

});

describe("the five-minute hold of a turn claim", () => {
  const MIN = 60_000;
  const T0 = Date.parse("2030-01-01T00:00:00.000Z");
  const verified = async () => ({ facts: new Map<string, CardWork>(), verified: true });
  const unverified = async () => ({ facts: new Map<string, CardWork>(), verified: false });
  const claimRows = (f: F) => f.db.prepare("SELECT task_id FROM active_card_turn_claims").all();
  const marks = (f: F) => f.db.prepare("SELECT task_id, dispatch_key FROM active_card_turn_marks").all();
  const quiet = (f: F) => f.db.prepare<[], { quiet_since: string | null }>("SELECT quiet_since FROM active_card_turn_claims").get()?.quiet_since ?? null;
  /** The host the sweep reads: the thread's status, its newest turn event and the rows it still lists. */
  const host = (f: F, threadId: string, state: { status?: string; seq?: number; rows?: { id: string; createdAt: number; state?: string }[]; fail?: boolean }) => {
    f.harness.sdk.stub("threads.get", async () => { if (state.fail) throw new Error("host unavailable"); return makeThreadResponse({ id: threadId, status: state.status ?? "idle" } as never); });
    f.harness.sdk.stub("threads.events.list", async () => (state.seq ? [{ seq: state.seq, type: "turn/started", scope: { kind: "turn", turnId: "t" }, data: {} }] : []));
    f.harness.sdk.stub("threads.queuedMessages.list", async () => state.rows ?? []);
  };
  const tick = (f: F, minute: number, facts = verified) => settleTurnClaims(f.bb, f.db, f.tracker.id, facts, T0 + minute * MIN);
  /** A card that waits only for the owner, with a turn let through at a free slot (so it holds a slot through its claim). */
  async function waiting() {
    const s = setup(3);
    const a = lead(s.f, "A"), b = lead(s.f, "B"), d = lead(s.f, "D");
    await setLimit(s.f, 3);
    s.f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q_owner', ?, ?)").run(d.task.id, JSON.stringify({ id: "q_owner", kind: "decision", status: "open", selectedOptionIds: [], answerText: null, createdAt: new Date().toISOString() }));
    pause(s.f, d.task.id);
    expect(await send(s.hook, d.threadId, [agent("q1")])).toEqual({ action: "proceed" });
    expect(claimRows(s.f)).toHaveLength(1);
    void a; void b;
    return { ...s, d };
  }

  it("keeps the claim through a compaction while the original dispatch is hidden, counts one slot, and starts the clock from zero when the work ends", async () => {
    const { f, d } = await waiting();
    // The original row is hidden by the host (claimed) and a compaction turn runs: a new turn event, then work.
    host(f, d.threadId, { seq: 9, status: "active", rows: [] });
    await tick(f, 0);
    expect(claimRows(f)).toHaveLength(1);
    expect(quiet(f)).toBeNull();
    expect(computeOccupancy(f.db, f.tracker.id).count).toBe(3);
    // The turn ended; the next pass starts the clock (nothing yet), the one after sees the same quiet.
    host(f, d.threadId, { seq: 9, rows: [] });
    await tick(f, 1);
    expect(quiet(f)).toBe(new Date(T0 + MIN).toISOString());
    await tick(f, 5);
    expect(claimRows(f)).toHaveLength(1);
    // A second compaction (a short turn between two observations: only its event shows) resets the clock again.
    host(f, d.threadId, { seq: 10, rows: [] });
    await tick(f, 6);
    expect(quiet(f)).toBeNull();
    host(f, d.threadId, { seq: 10, rows: [] });
    await tick(f, 7);
    await tick(f, 11);
    expect(claimRows(f)).toHaveLength(1);
    expect(computeOccupancy(f.db, f.tracker.id).count).toBe(3);
  });

  it("gives the slot back once, after five continuous quiet minutes from the first quiet pass, and leaves a mark", async () => {
    const { f, d } = await waiting();
    host(f, d.threadId, { seq: 0, rows: [] });
    await tick(f, 0);
    for (const minute of [1, 2, 3, 4]) await tick(f, minute);
    expect(claimRows(f)).toHaveLength(1);
    await tick(f, 5);
    expect(claimRows(f)).toHaveLength(0);
    expect(marks(f)).toEqual([{ task_id: d.task.id, dispatch_key: "queued:q1" }]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM active_card_audit WHERE path='turn claim'").get()).toEqual({ n: 1 });
    await tick(f, 6);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM active_card_audit WHERE path='turn claim'").get()).toEqual({ n: 1 });
    expect(computeOccupancy(f.db, f.tracker.id).count).toBe(2);
  });

  it("is reset by returning original rows, by unknown or unverified reads, and by the gate seeing the rows again; other rows never count", async () => {
    const { f, hook, d } = await waiting();
    host(f, d.threadId, { rows: [] });
    await tick(f, 0);
    await tick(f, 1);
    expect(quiet(f)).not.toBeNull();
    // Someone else's row does not matter.
    host(f, d.threadId, { rows: [{ id: "q_other", createdAt: Date.now() }] });
    await tick(f, 2);
    expect(quiet(f)).not.toBeNull();
    // The original row returns: reset.
    host(f, d.threadId, { rows: [{ id: "q1", createdAt: Date.now(), state: "queued" }] });
    await tick(f, 3);
    expect(quiet(f)).toBeNull();
    // An unverified host read resets, and so does a failing read.
    host(f, d.threadId, { rows: [] });
    await tick(f, 4);
    await tick(f, 5);
    expect(quiet(f)).not.toBeNull();
    await tick(f, 6, unverified);
    expect(quiet(f)).toBeNull();
    await tick(f, 7);
    host(f, d.threadId, { rows: [], fail: true });
    await tick(f, 8);
    expect(quiet(f)).toBeNull();
    // The gate seeing the same rows again (a retry) resets the clock by claim identity.
    host(f, d.threadId, { rows: [] });
    await tick(f, 9);
    await tick(f, 10);
    expect(quiet(f)).not.toBeNull();
    expect(await send(hook, d.threadId, [agent("q1")])).toEqual({ action: "proceed" });
    expect(quiet(f)).toBeNull();
    expect(claimRows(f)).toHaveLength(1);
  });

  it("never releases on an accepted turn alone, even above the baseline", async () => {
    const { f, d } = await waiting();
    host(f, d.threadId, { seq: 50, rows: [] });
    for (const minute of [0, 1, 2]) await tick(f, minute);
    expect(claimRows(f)).toHaveLength(1);
  });

  it("does not release a claim whose identity or clock changed while the pass was running", async () => {
    const { f, d } = await waiting();
    host(f, d.threadId, { rows: [] });
    await tick(f, 0);
    await tick(f, 1);
    // A gate pass resets the clock while the pass is at its host read.
    await settleTurnClaims(f.bb, f.db, f.tracker.id, async () => { f.db.prepare("UPDATE active_card_turn_claims SET quiet_since=NULL").run(); return { facts: new Map<string, CardWork>(), verified: true }; }, T0 + 7 * MIN);
    expect(claimRows(f)).toHaveLength(1);
    // A newer claim of the same card replaces the one that was read.
    await tick(f, 8);
    await settleTurnClaims(f.bb, f.db, f.tracker.id, async () => { f.db.prepare("UPDATE active_card_turn_claims SET dispatch_key='queued:newer', quiet_since=NULL").run(); return { facts: new Map<string, CardWork>(), verified: true }; }, T0 + 20 * MIN);
    expect(f.db.prepare("SELECT dispatch_key FROM active_card_turn_claims").all()).toEqual([{ dispatch_key: "queued:newer" }]);
  });

  it("is bounded: rows of other dispatches in the queue never hold the claim past one quiet window", async () => {
    const { f, d } = await waiting();
    host(f, d.threadId, { rows: [{ id: "q9", createdAt: Date.now() }] });
    for (let minute = 0; minute <= 4; minute++) await tick(f, minute);
    expect(claimRows(f)).toHaveLength(1);
    expect(quiet(f)).not.toBeNull();
    await tick(f, 5);
    expect(claimRows(f)).toHaveLength(0);
  });

  it("re-admits the retry of the released rows at a full limit: wait, then one pass once a slot frees", async () => {
    const { f, hook, d } = await waiting();
    host(f, d.threadId, { rows: [] });
    for (const minute of [0, 1, 7]) await tick(f, minute);
    expect(claimRows(f)).toHaveLength(0);
    const taker = lead(f, "Taker");
    expect(count(f)).toBe(3);
    expect(await send(hook, d.threadId, [agent("q1")])).toMatchObject({ action: "wait" });
    f.store.tasks.updateTask(taker.task.id, { status: "done" });
    expect(await send(hook, d.threadId, [agent("q1")])).toEqual({ action: "proceed" });
    expect(marks(f)).toHaveLength(0);
    expect(claimRows(f)).toHaveLength(1);
    // Direct owner input passes the marked rows, and a deferred inline dispatch is covered by the claim's window and mark.
    expect(quiet(f)).toBeNull();
  });

  it("matches a deferred inline dispatch conservatively by the rows created inside its window, and ignores failed_exhausted rows", async () => {
    const s = setup(3);
    const a = lead(s.f, "A"), b = lead(s.f, "B"), d = lead(s.f, "D");
    await setLimit(s.f, 3);
    pause(s.f, d.task.id);
    const inline = () => s.hook(makeMessageDispatchHookContext({ thread: { id: d.threadId }, attempt: "start-turn", input: { text: "continue" }, initiator: "agent", senderThreadId: "thr_manager" }) as never);
    expect(await inline()).toEqual({ action: "proceed" });
    const claimedAt = Date.parse(s.f.db.prepare<[], { claimed_at: string }>("SELECT claimed_at FROM active_card_turn_claims").get()!.claimed_at);
    host(s.f, d.threadId, { rows: [{ id: "q_late", createdAt: claimedAt + 10, state: "queued" }] });
    for (const minute of [0, 1, 7]) await tick(s.f, minute);
    expect(claimRows(s.f)).toHaveLength(1);
    host(s.f, d.threadId, { rows: [{ id: "q_late", createdAt: claimedAt + 10, state: "failed_exhausted" }] });
    for (const minute of [8, 9, 14]) await tick(s.f, minute);
    expect(claimRows(s.f)).toHaveLength(0);
    expect(marks(s.f)).toHaveLength(1);
    void a; void b;
  });

  it("prunes a mark when its card closes", async () => {
    const { f, d } = await waiting();
    host(f, d.threadId, { rows: [] });
    for (const minute of [0, 1, 7]) await tick(f, minute);
    expect(marks(f)).toHaveLength(1);
    f.store.tasks.updateTask(d.task.id, { status: "done" });
    await tick(f, 8);
    expect(marks(f)).toHaveLength(0);
  });

  it("clears the clock when a new admission replaces the claim of the same card (pause, then a new dispatch through the gate)", async () => {
    const { f, hook, d } = await waiting();
    host(f, d.threadId, { rows: [] });
    await tick(f, 0);
    await tick(f, 1);
    expect(quiet(f)).toBe(new Date(T0).toISOString());
    // The card is paused again (the claim holds nothing while paused) and a new dispatch passes the gate at a free slot: the aged clock must not carry over.
    pause(f, d.task.id);
    expect(await send(hook, d.threadId, [agent("q2")])).toEqual({ action: "proceed" });
    expect(f.db.prepare("SELECT dispatch_key FROM active_card_turn_claims").all()).toEqual([{ dispatch_key: "queued:q2" }]);
    expect(quiet(f)).toBeNull();
    await tick(f, 6);
    expect(claimRows(f)).toHaveLength(1);
    expect(quiet(f)).not.toBeNull();
    await tick(f, 10);
    expect(claimRows(f)).toHaveLength(1);
    await tick(f, 11);
    expect(claimRows(f)).toHaveLength(0);
  });

  it("leaves the same mark when the owner releases a claim, atomically, so the replay after another card took the slot is checked", async () => {
    const { f, hook, d } = await waiting();
    const shown = (await holder(f, d.task.id)).turnClaim as { dispatchKey: string; claimedAt: string };
    expect(await f.call("releaseTurnClaim", { projectId: f.tracker.id, taskId: d.task.id, ...shown })).toEqual({ released: 1 });
    expect(marks(f)).toEqual([{ task_id: d.task.id, dispatch_key: "queued:q1" }]);
    expect(claimRows(f)).toHaveLength(0);
    // A wrong identity changes nothing and leaves no mark.
    expect(await f.call("releaseTurnClaim", { projectId: f.tracker.id, taskId: d.task.id, ...shown })).toEqual({ released: 0 });
    const taker = lead(f, "Taker");
    expect(count(f)).toBe(3);
    expect(await send(hook, d.threadId, [agent("q1")])).toMatchObject({ action: "wait" });
    f.store.tasks.updateTask(taker.task.id, { status: "done" });
    expect(await send(hook, d.threadId, [agent("q1")])).toEqual({ action: "proceed" });
    expect(marks(f)).toHaveLength(0);
    expect(claimRows(f)).toHaveLength(1);
  });

  it("counts starting, stopping and provisioning as running, so a thread starting for more than five minutes keeps its claim", async () => {
    const { f, d } = await waiting();
    host(f, d.threadId, { rows: [], status: "starting" });
    for (const minute of [0, 1, 6, 12]) await tick(f, minute);
    expect(claimRows(f)).toHaveLength(1);
    expect(quiet(f)).toBeNull();
    f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: d.threadId, status: "idle", runtime: { displayStatus: "stopping" } } as never));
    await tick(f, 13);
    expect(quiet(f)).toBeNull();
    f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: d.threadId, status: "idle", runtime: { displayStatus: "provisioning" } } as never));
    await tick(f, 14);
    expect(quiet(f)).toBeNull();
    host(f, d.threadId, { rows: [], status: "idle" });
    await tick(f, 15);
    await tick(f, 20);
    expect(claimRows(f)).toHaveLength(0);
  });

  it("hides turnClaim from getActiveCardLimit once the 5-minute quiet clock starts", async () => {
    const { f, d } = await waiting();
    expect((await holder(f, d.task.id)).turnClaim).toBeTruthy();
    host(f, d.threadId, { rows: [], status: "idle" });
    await tick(f, 0);
    await tick(f, 1);
    expect(quiet(f)).not.toBeNull();
    const afterQuiet = await holder(f, d.task.id);
    expect(afterQuiet.reasons).toContain("turn");
    expect(afterQuiet.turnClaim).toBeUndefined();
  });

  it("re-reads the marks inside the transaction: a sweep that releases the claim while the gate reads the events cannot let a replay through", async () => {
    const { f, hook, d } = await waiting();
    f.harness.sdk.stub("threads.events.list", async () => {
      // The sweep releases the claim (leaving its mark) and another card takes the freed slot while this pass is awaiting the thread's events.
      f.db.prepare("DELETE FROM active_card_turn_claims").run();
      f.db.prepare("INSERT OR REPLACE INTO active_card_turn_marks(task_id, project_id, thread_id, dispatch_key, claimed_at, settled_at) SELECT ?, ?, ?, 'queued:q1', ?, ?").run(d.task.id, f.tracker.id, d.threadId, new Date().toISOString(), new Date().toISOString());
      lead(f, "Taker");
      return [];
    });
    expect(await send(hook, d.threadId, [agent("q1")])).toMatchObject({ action: "wait" });
    expect(marks(f)).toHaveLength(1);
  });
});

describe("a pause ends only when a turn really starts", () => {
  const inline = (hook: (ctx: never) => unknown, threadId: string, sender: string | null = "thr_manager", originPluginId: string | null = null) =>
    hook(makeMessageDispatchHookContext({ thread: { id: threadId }, input: { text: "continue" }, initiator: sender ? "agent" : "user", senderThreadId: sender, originPluginId }) as never) as Promise<{ action: string }>;
  const HELD = { kind: "plugin" as const, pluginId: "concurrency-limit", reason: "waiting for a free place on the machine" };
  /** A hook pass or a core wait queued this message. */
  const queued = (f: F, threadId: string, id: string, waitingOn: NonNullable<Parameters<typeof makeQueueEntry>[0]>["waitingOn"] = HELD, sender: string | null = "thr_manager", body = "continue") =>
    f.harness.emitThreadEvent("message.queued", { entry: makeQueueEntry({ id, threadId, content: text(body), originPluginId: null, senderThreadId: sender, waitingOn }) });
  /** The thread is active with no turn request behind it, as during a compaction. */
  const active = (f: F, threadId: string) => f.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: threadId, status: "active" }) });
  /** A full project with one slot freed, so another session's message passes. */
  async function oneFree() {
    const s = await full();
    s.f.store.tasks.updateTask(s.a.task.id, { status: "done" });
    return s;
  }

  it.each(["queued", "inline"] as const)("keeps the pause while a %s message waits for a free place on the machine", async (kind) => {
    const { f, hook, c } = await oneFree();
    // An identical request recorded before this answer is not this message's start.
    f.threads.requestOnly("[bb message from thread:thr_manager]\n\ncontinue", { threadId: c.threadId, extra: { senderThreadId: "thr_manager" } });
    expect(await (kind === "queued" ? send(hook, c.threadId, [agent()]) : inline(hook, c.threadId))).toEqual({ action: "proceed" });
    await active(f, c.threadId);
    expect(paused(f, c.task.id)).toBe(true);
    expect(count(f)).toBe(2);
    await queued(f, c.threadId, "q1");
    expect(paused(f, c.task.id)).toBe(true);
    expect(count(f)).toBe(1);
    await active(f, c.threadId);
    expect(paused(f, c.task.id)).toBe(true);
    expect(f.threads.deletes).toBe(0);
    expect(await send(hook, c.threadId, [agent()])).toEqual({ action: "proceed" });
    await begin(f, c.threadId, [agent()]);
    expect(paused(f, c.task.id)).toBe(false);
    expect(count(f)).toBe(2);
    expect(audit(f).filter((row) => row.outcome === "resumed")).toMatchObject([{ path: "turn started", cause: expect.stringContaining("input from another session") }]);
  });

  it("holds the slot until the attempt's own plugin wait, not an identical message's or a core wait", async () => {
    const { f, hook, c } = await oneFree();
    const fresh = f.card("Fresh", "todo");
    const free = () => inspectAdmission(f.db, fresh.id).kind;
    expect(await inline(hook, c.threadId)).toEqual({ action: "proceed" });
    expect(free()).toBe("full");
    expect(await inline(hook, c.threadId)).toEqual({ action: "proceed" });
    await queued(f, c.threadId, "q_second");
    await queued(f, c.threadId, "q_third", { kind: "thread-busy" });
    expect(free()).toBe("full");
    await queued(f, c.threadId, "q_first");
    expect(free()).toBe("admitted");
  });

  it("does not take a message Work Board sent for the owner's input", async () => {
    const { f, hook, a, c } = await full();
    const own: Row = { id: "q_board", initiator: "user", senderThreadId: null, originPluginId: "work-board" };
    expect(await send(hook, c.threadId, [own])).toMatchObject({ action: "wait" });
    expect(await inline(hook, c.threadId, null, "work-board")).toMatchObject({ action: "wait" });
    expect(paused(f, c.task.id)).toBe(true);
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    expect(await send(hook, c.threadId, [own])).toEqual({ action: "proceed" });
    await begin(f, c.threadId, [own]);
    expect(paused(f, c.task.id)).toBe(false);
    expect(audit(f).filter((row) => row.outcome === "resumed")).toMatchObject([{ cause: expect.stringContaining("a Work Board message") }]);
  });

  it("ends the pause on the owner's turn whatever else gets queued before it starts", async () => {
    const { f, hook, c } = await full();
    expect(await inline(hook, c.threadId, null)).toEqual({ action: "proceed" });
    await queued(f, c.threadId, "q_other", HELD, "thr_manager", "another message");
    expect(await inline(hook, c.threadId, null)).toEqual({ action: "proceed" });
    await queued(f, c.threadId, "q_second", HELD, null);
    expect(paused(f, c.task.id)).toBe(true);
    expect(count(f)).toBe(3);
    await startTurn(f, makeMessageDispatchHookContext({ thread: { id: c.threadId }, input: { text: "continue" } }));
    expect(paused(f, c.task.id)).toBe(false);
    expect(audit(f).filter((row) => row.outcome === "resumed")).toMatchObject([{ cause: expect.stringContaining("the owner's own input") }]);
    // A later pause is not ended by the attempts left from before.
    pause(f, c.task.id);
    await startTurn(f, makeMessageDispatchHookContext({ thread: { id: c.threadId }, input: { text: "continue" } }));
    expect(paused(f, c.task.id)).toBe(true);
  });
});
