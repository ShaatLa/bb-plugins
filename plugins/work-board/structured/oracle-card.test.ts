import { afterEach, describe, expect, it, vi } from "vitest";
import { writeOracleBinding, writeOracleCardSetting, writeOracleMode } from "../attention/oracle-settings";
import { closureFixture, gate } from "../closure/fixture";
import { getTaskCostSpans } from "../costs";
import { deliveryHistory } from "../delivery";
import { onThreadGone, rebuildSnapshot, recoverOracle } from "./oracle";
import { registerOracleAnswerTool } from "./oracle-tool";

const ORACLE_PROJECT = "proj_oracle";
const OTHER_PROJECT = "proj_other";
/** What the host says about the Oracle session: when it was created and archived. */
const STARTED = "2026-01-02T10:00:00.000Z";
const ARCHIVED = "2026-01-02T11:00:00.000Z";
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map((dispose) => dispose())); });

type StartInput = { projectId: string; tierProjectId: string; tier: string; title: string; brief: string; reasoningLevel: string; permissionMode: string };

async function setup(options: { mode?: "test" | "autonomous"; project?: string | null } = {}) {
  const f = await closureFixture();
  disposers.push(() => f.harness.dispose());
  const db = f.bb.storage.database();
  const starts: StartInput[] = [];
  /** How each start ends: held back by `hold`, refused or thrown; `status` is what the host then says of the new thread. */
  const start = { hold: null as Promise<void> | null, outcome: "success" as "success" | "refused" | "thrown", status: "idle" as "idle" | "active" | "error" };
  f.world.spawnGate = async (method, input) => {
    expect(method).toBe("tiers.start.v1");
    starts.push(input as StartInput);
    const threadId = `thr_oracle_${starts.length}`;
    const { hold, outcome, status } = start;
    if (hold) await hold;
    if (outcome === "thrown") throw new Error("connection lost");
    if (outcome === "refused") return { outcome: "refused", tier: "top", reasonCode: "tier_unavailable", message: "No model", retryable: false, skipped: [] };
    f.world.threads.set(threadId, { projectId: (input as StartInput).projectId, status, runtime: { displayStatus: status }, createdAt: Date.parse(STARTED) });
    return { outcome: "success", threadId, hostId: "host_example", providerId: "codex", model: "model-example" };
  };
  const structured = registerOracleAnswerTool(f.bb, f.store);
  const tool = f.harness.inspection.registrations.agentTools.find(({ name }) => name === "work_board_answer_oracle_question")!;
  writeOracleCardSetting(f.bb, f.project.id, "sessionType", "card");
  const project = options.project === undefined ? ORACLE_PROJECT : options.project;
  if (project) writeOracleCardSetting(f.bb, f.project.id, "cardProject", project);
  writeOracleMode(f.bb, f.project.id, options.mode ?? "autonomous");

  const ask = async (task: { id: string }, prompt = "Which layout?") => (await structured.handlers.createQuestion({ taskId: task.id, kind: "decision", askedByThread: null, prompt, mode: "single", options: ["Compact", "Spacious"] } as never)).question;
  const route = (questionId: string) => db.prepare<[string], { state: string; delivery: string; thread_id: string; reason: string | null }>("SELECT state, delivery, thread_id, reason FROM oracle_routes WHERE question_id=?").get(questionId);
  const sent = (threadId: string) => f.world.sent.filter((message) => message.threadId === threadId).map((message) => message.text);
  const delivered = (questionId: string) => vi.waitFor(() => expect(route(questionId)?.delivery).toBe("accepted"));
  const sessions = () => db.prepare<[], { thread_id: string }>("SELECT thread_id FROM oracle_sessions ORDER BY thread_id").all().map((row) => row.thread_id);
  const answer = (threadId: string, task: { id: string }, question: { id: string; revision: number; options: { id: string }[] }, extra: Record<string, unknown> = {}) =>
    tool.execute({ cardId: task.id, questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0]!.id], ...extra } as never,
      { threadId, projectId: ORACLE_PROJECT, signal: new AbortController().signal } as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const answeredBy = (task: { id: string }, questionId: string) => structured.listQuestions(task.id).find((question) => question.id === questionId)!.answeredBy;
  const logged = (text: string) => f.harness.logEntries.filter((entry) => entry.message.includes(text));
  /** Waits until a closed card's Oracle reached its end: archived, or kept with a reason. */
  const archived = (threadId: string) => vi.waitFor(() => expect(f.world.archived).toContain(threadId));
  const history = (threadId: string) => db.prepare<[string], { started_at: string; ended_at: string | null }>("SELECT started_at, ended_at FROM card_oracle_history WHERE thread_id=?").get(threadId);
  const times = (threadId: string, startedAt: string, endedAt: string | null) => vi.waitFor(() => expect(history(threadId)).toEqual({ started_at: startedAt, ended_at: endedAt }));
  /** The archive as the server's event handler gets it, with the thread as the host has it. */
  const archiveEvent = (threadId: string) => {
    f.world.threads.set(threadId, { ...f.world.threads.get(threadId), createdAt: Date.parse(STARTED), archivedAt: Date.parse(ARCHIVED) });
    onThreadGone(f.bb, f.thread(threadId), "archived");
  };
  const listed = (task: { id: string }, role?: string) => f.harness.callRpc("listTaskThreads", { taskId: task.id, reconcile: false, ...(role ? { role } : {}) }) as Promise<{ taskThreads: unknown[]; oracleSessions?: unknown[] }>;
  const cost = (task: { id: string }) => getTaskCostSpans(db, task.id).spans;
  /** The card as delivery reports read it: its sessions, and the gap codes that concern them. */
  const reported = (task: { id: string }) => {
    const card = deliveryHistory(db, f.store.tasks, { projectId: "proj_example", from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" })
      .cards.find((entry) => entry.key === f.store.tasks.getTask(task.id)!.key)!;
    return { sessions: card.sessions, gaps: card.gaps.filter((gap) => gap === "session_times_incomplete" || gap === "role_unknown") };
  };
  /** The question's block, wherever a session got it: the brief it was started with, or a message. */
  const block = (questionId: string, revision = 1) => `"questionId":"${questionId}","revision":${revision},`;
  const given = (questionId: string, revision = 1) => [...starts.map((entry) => entry.brief), ...f.world.sent.map((message) => message.text)].filter((text) => text.includes(block(questionId, revision))).length;
  /** The session holds the question in its brief and no message carries it. */
  const briefed = (session: number, questionId: string) => vi.waitFor(() => {
    expect(starts[session - 1]!.brief).toContain(block(questionId));
    expect(sessions()).toContain(`thr_oracle_${session}`);
  });
  return { ...f, db, starts, start, structured, block, given, briefed, ask, route, sent, delivered, sessions, answer, answeredBy, logged, archived, history, times, archiveEvent, listed, cost, reported };
}

describe("one Oracle session per card", () => {
  it("returns the brief's question when the first turn ended before the session was bound", async () => {
    const f = await setup();
    f.harness.sdk.stub("threads.list", async () => [{ ...f.thread("thr_oracle_1"), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeWorkflowCount: 0 } }]);
    f.harness.sdk.stub("threads.events.list", async () => [
      { seq: 3, type: "turn/completed", data: {}, scope: { kind: "turn", turnId: "turn_1" } },
      { seq: 2, type: "turn/input/accepted", data: { clientRequestId: "req_1" }, scope: { kind: "turn", turnId: "turn_1" } },
      { seq: 1, type: "client/turn/requested", data: { requestId: "req_1", input: [{ type: "text", text: f.starts[0]!.brief }] }, scope: { kind: "thread" } },
    ]);
    const question = await f.ask(f.card());
    await vi.waitFor(() => expect(f.route(question.id)).toMatchObject({ state: "released", reason: "turn_ended_unanswered" }));
  });

  it("starts one session for the questions asked before it returns, and another for another card", async () => {
    const f = await setup();
    const held = gate();
    f.start.hold = held.promise;
    const card = f.card("First");
    const first = await f.ask(card, "First question?");
    const second = await f.ask(card, "Second question?");
    expect(f.starts).toHaveLength(1);
    expect(f.route(first.id)).toMatchObject({ state: "pending", thread_id: "" });
    held.open();
    await f.delivered(first.id);
    await f.delivered(second.id);
    expect(f.starts).toEqual([{ projectId: ORACLE_PROJECT, tierProjectId: "proj_example", tier: "top", reasoningLevel: "high", permissionMode: "auto", title: "Oracle · EXA-1",
      brief: expect.stringMatching(/^You are the Oracle of card EXA-1\. The first decision question of this card is below: answer it now\. .*make the same call again in a few seconds.*\n\n\[bb message from plugin:work-board\]\n\n\[work-board:oracle-question:v1\]\n\{.*"prompt":"First question\?".*\}$/) }]);
    expect(f.sent("thr_oracle_1")).toEqual([expect.stringContaining("Second question?")]);
    f.start.hold = null;
    const third = await f.ask(card, "Third question?");
    await f.delivered(third.id);
    expect(f.starts).toHaveLength(1);
    expect((await f.structured.handlers.listQuestions({ taskId: card.id })).oracleThreadId).toBe("thr_oracle_1");

    const other = f.card("Second");
    await f.delivered((await f.ask(other)).id);
    expect(f.starts.map((entry) => entry.title)).toEqual(["Oracle · EXA-1", "Oracle · EXA-2"]);
    // The session is nobody's link: it takes no slot and is neither lead nor executor.
    expect(f.store.tasks.listTaskThreadsByThreadId("thr_oracle_1")).toEqual([]);
  });

  it("leaves a late session unbound when the card moved or the Oracle project changed, and starts one where the settings say", async () => {
    const f = await setup();
    const elsewhere = f.store.tasks.createProject({ name: "Elsewhere", prefix: "ELS", color: "green", linkedBbProjectId: "proj_elsewhere" });
    writeOracleCardSetting(f.bb, elsewhere.id, "sessionType", "card");
    writeOracleCardSetting(f.bb, elsewhere.id, "cardProject", OTHER_PROJECT);
    writeOracleMode(f.bb, elsewhere.id, "autonomous");

    const held = gate();
    f.start.hold = held.promise;
    const moved = f.card("Moved");
    const early = await f.ask(moved, "Before the move?");
    f.store.tasks.moveTaskToProject(moved.id, elsewhere.id);
    held.open();
    await vi.waitFor(() => expect(f.logged("oracle_start_unbound")).toHaveLength(1));
    f.start.hold = null;
    expect(f.sessions()).toEqual([]);
    expect(f.sent("thr_oracle_1")).toEqual([]);
    expect(f.route(early.id)).toMatchObject({ state: "released" });
    // It really started, so its time is the card's even though it was never bound.
    expect(f.history("thr_oracle_1")).toBeDefined();
    await f.delivered((await f.ask(moved, "After the move?")).id);
    expect(f.starts.at(-1)).toMatchObject({ projectId: OTHER_PROJECT, tierProjectId: "proj_elsewhere" });

    const again = gate();
    f.start.hold = again.promise;
    const changed = f.card("Changed");
    await f.ask(changed, "Before the change?");
    writeOracleCardSetting(f.bb, f.project.id, "cardProject", OTHER_PROJECT);
    again.open();
    await vi.waitFor(() => expect(f.logged("oracle_start_unbound")).toHaveLength(2));
    f.start.hold = null;
    expect(f.sent("thr_oracle_3")).toEqual([]);
    await f.delivered((await f.ask(changed, "After the change?")).id);
    expect(f.starts.at(-1)).toMatchObject({ projectId: OTHER_PROJECT });
  });

  it("starts another session after the bound one was archived by hand", async () => {
    const f = await setup();
    const card = f.card();
    const first = await f.ask(card);
    await f.delivered(first.id);
    onThreadGone(f.bb, { id: "thr_oracle_1", projectId: ORACLE_PROJECT }, "archived");
    expect(f.route(first.id)).toMatchObject({ state: "released", reason: "thread_archived" });
    expect(f.sessions()).toEqual([]);
    await f.delivered((await f.ask(card, "Next?")).id);
    expect(f.starts).toHaveLength(2);
  });
});

describe("the per-card Oracle's listing, cost and time", () => {
  it("lists, prices and reports the session with the role oracle, while the card is open and after it closes", async () => {
    const f = await setup();
    const slots = async () => ((await f.harness.callRpc("getActiveCardLimit", { projectId: f.project.id })) as { count: number }).count;
    const card = f.card();
    const before = await slots();
    const held = gate();
    f.start.hold = held.promise;
    const question = await f.ask(card);
    expect(f.cost(card)).toEqual([]);
    held.open();
    await f.delivered(question.id);
    await f.times("thr_oracle_1", STARTED, null);

    const session = { threadId: "thr_oracle_1", role: "oracle", startedAt: STARTED, endedAt: null as string | null };
    expect(await f.listed(card)).toMatchObject({ taskThreads: [], oracleSessions: [session] });
    expect((await f.listed(card, "oracle")).oracleSessions).toEqual([session]);
    expect((await f.listed(card, "lead")).oracleSessions).toBeUndefined();
    expect(f.cost(card)).toEqual([{ threadId: "thr_oracle_1", from: Date.parse(STARTED), to: null }]);
    expect(f.reported(card)).toEqual({ sessions: [{ threadId: "thr_oracle_1", role: "oracle", spans: [{ from: STARTED, to: null }] }], gaps: [] });
    // Not a worker: no link, no lead, no slot.
    expect(f.store.tasks.listTaskThreads(card.id)).toEqual([]);
    expect(await slots()).toBe(before);

    await f.answer("thr_oracle_1", card, question);
    await f.close(card);
    await f.archived("thr_oracle_1");
    f.archiveEvent("thr_oracle_1");
    // The close writes "Thread archived" for this session; the record alone bounds its time.
    expect(f.comments(card).join("\n")).toContain("Thread archived (automatic): @thread:thr_oracle_1");
    expect((await f.listed(card)).oracleSessions).toEqual([{ ...session, endedAt: ARCHIVED }]);
    expect(f.cost(card)).toEqual([{ threadId: "thr_oracle_1", from: Date.parse(STARTED), to: Date.parse(ARCHIVED) }]);
    expect(f.reported(card)).toEqual({ sessions: [{ threadId: "thr_oracle_1", role: "oracle", spans: [{ from: STARTED, to: ARCHIVED }] }], gaps: [] });
  });

  it("ends once: an archive corrects a provisional end, and archiving the restored chat adds no time", async () => {
    const f = await setup();
    const card = f.card();
    await f.delivered((await f.ask(card)).id);
    await f.times("thr_oracle_1", STARTED, null);
    onThreadGone(f.bb, { id: "thr_oracle_1" }, "not_found");
    expect(f.history("thr_oracle_1")!.ended_at).toEqual(expect.any(String));
    f.archiveEvent("thr_oracle_1");
    expect(f.history("thr_oracle_1")).toEqual({ started_at: STARTED, ended_at: ARCHIVED });
    onThreadGone(f.bb, { id: "thr_oracle_1", createdAt: Date.parse(STARTED), archivedAt: Date.parse("2026-01-02T14:00:00.000Z") }, "archived");
    expect(f.history("thr_oracle_1")).toEqual({ started_at: STARTED, ended_at: ARCHIVED });
  });

  it("cannot be attached, assigned or sent to its own card or another", async () => {
    const f = await setup();
    const card = f.card("Own");
    const other = f.card("Other");
    await f.delivered((await f.ask(card)).id);
    const sent = f.sent("thr_oracle_1").length;
    const refused = /is a card's own Oracle/;
    for (const task of [card, other]) {
      const input = { taskId: task.id, threadId: "thr_oracle_1" };
      await expect(f.harness.callRpc("taskThreadsAttach", input)).rejects.toThrow(refused);
      await expect(f.harness.callRpc("delegateToThread", input)).rejects.toThrow(refused);
      expect(f.store.tasks.listTaskThreads(task.id)).toEqual([]);
    }
    expect(f.sent("thr_oracle_1")).toHaveLength(sent);
  });

  it.each(["archived by hand", "started after the close"] as const)("reports the whole time of a session %s", async (how) => {
    const f = await setup();
    const card = f.card();
    if (how === "archived by hand") {
      await f.delivered((await f.ask(card)).id);
    } else {
      const held = gate();
      f.start.hold = held.promise;
      await f.ask(card);
      await f.close(card, undefined, "canceled");
      held.open();
      await f.archived("thr_oracle_1");
    }
    await f.times("thr_oracle_1", STARTED, null);
    f.archiveEvent("thr_oracle_1");
    expect(f.reported(card)).toEqual({ sessions: [{ threadId: "thr_oracle_1", role: "oracle", spans: [{ from: STARTED, to: ARCHIVED }] }], gaps: [] });
  });

  it("takes the host's times on activation, also for a session archived while the plugin was down or unknown to the host", async () => {
    const f = await setup();
    const card = f.card();
    const question = await f.ask(card);
    await f.delivered(question.id);
    await f.answer("thr_oracle_1", card, question);
    await f.times("thr_oracle_1", STARTED, null);
    // As the update backfills a bound session: from the card's creation.
    const provisional = f.store.tasks.getTask(card.id)!.createdAt;
    const backfill = () => f.db.prepare("UPDATE card_oracle_history SET started_at=?, ended_at=NULL").run(provisional);
    backfill();
    await f.structured.recoverOracleRoutes();
    expect(f.history("thr_oracle_1")).toEqual({ started_at: STARTED, ended_at: null });

    backfill();
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle", createdAt: Date.parse(STARTED), archivedAt: Date.parse(ARCHIVED) });
    await f.structured.recoverOracleRoutes();
    expect(f.history("thr_oracle_1")).toEqual({ started_at: STARTED, ended_at: ARCHIVED });

    backfill();
    f.harness.sdk.stub("threads.get", async () => { throw Object.assign(new Error("gone"), { code: "thread_not_found" }); });
    await f.structured.recoverOracleRoutes();
    expect(f.history("thr_oracle_1")).toEqual({ started_at: provisional, ended_at: expect.any(String) });
  });

  it("keeps a provisional start when the read after the start fails, until the archive event corrects it", async () => {
    const f = await setup();
    const held = gate();
    f.start.hold = held.promise;
    f.world.failGet = true;
    const card = f.card();
    await f.ask(card);
    // Sent after the binding, so its failed read is logged.
    await f.ask(card, "Second question?");
    const asked = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 5));
    held.open();
    await vi.waitFor(() => expect(f.logged("oracle_lookup_inconclusive")).toHaveLength(1));
    // The start is taken before the start call, during which the first turn begins.
    expect(f.history("thr_oracle_1")!.started_at <= asked).toBe(true);
    expect(f.history("thr_oracle_1")!.ended_at).toBeNull();
    f.world.failGet = false;
    f.archiveEvent("thr_oracle_1");
    expect(f.history("thr_oracle_1")).toEqual({ started_at: STARTED, ended_at: ARCHIVED });
  });

  it.each(["delivery", "recovery"] as const)("saves the host's times when %s finds the session archived before the event", async (finder) => {
    const f = await setup();
    const card = f.card();
    const question = await f.ask(card);
    await f.delivered(question.id);
    await f.times("thr_oracle_1", STARTED, null);
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle", createdAt: Date.parse(STARTED), archivedAt: Date.parse(ARCHIVED) });
    if (finder === "delivery") await f.ask(card, "Second question?");
    else await f.structured.recoverOracleRoutes();
    await f.times("thr_oracle_1", STARTED, ARCHIVED);
  });
});

describe("the per-card Oracle's modes and archive", () => {
  it.each(["done", "canceled"] as const)("only copies in test mode: the tool refuses, closing as %s archives the session, and reopening starts a new one", async (status) => {
    const f = await setup({ mode: "test" });
    const card = f.card();
    const question = await f.ask(card);
    await f.briefed(1, question.id);
    expect(f.sent("thr_oracle_1")).toEqual([]);
    expect(f.route(question.id)).toBeUndefined();
    expect(await f.answer("thr_oracle_1", card, question)).toMatchObject({ isError: true });
    expect(f.answeredBy(card, question.id)).toBeNull();
    await f.close(card, undefined, status);
    await f.archived("thr_oracle_1");
    expect(f.sessions()).toEqual([]);
    expect(f.comments(card).join("\n")).toContain("Thread archived (automatic): @thread:thr_oracle_1");

    f.store.tasks.updateTask(card.id, { status: "in_progress" });
    const reopened = await f.ask(card, "After reopening?");
    await f.briefed(2, reopened.id);
    expect(f.starts).toHaveLength(2);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);
  });

  it("does not start a session on an already-closed card in test mode, and keeps open cards' and permanent sessions", async () => {
    const f = await setup({ mode: "test" });
    const closed = f.card("Closed");
    const open = f.card("Open");
    await f.briefed(1, (await f.ask(closed, "First?")).id);
    await f.briefed(2, (await f.ask(open, "Open?")).id);
    await f.close(closed);
    await f.archived("thr_oracle_1");
    expect(f.world.archived).toEqual(["thr_oracle_1"]);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);

    await f.ask(closed, "While closed?");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.starts).toHaveLength(2);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);

    writeOracleCardSetting(f.bb, f.project.id, "sessionType", "permanent");
    f.world.threads.set("thr_permanent", { projectId: "proj_example", status: "idle" });
    await writeOracleBinding(f.bb, f.project.id, { threadId: "thr_permanent" });
    await f.ask(open, "Permanent?");
    await f.close(open);
    await f.archived("thr_oracle_2");
    expect(f.world.archived).not.toContain("thr_permanent");
  });

  it.each(["done", "canceled"])("answers on the card and archives an idle session when the card becomes %s", async (status) => {
    const f = await setup();
    const card = f.card();
    const question = await f.ask(card);
    await f.delivered(question.id);
    const result = await f.answer("thr_oracle_1", card, question);
    expect(result.isError).toBeUndefined();
    expect(f.answeredBy(card, question.id)).toBe("Oracle");
    await f.close(card, undefined, status);
    await f.archived("thr_oracle_1");
    expect(f.sessions()).toEqual([]);
    expect(f.comments(card).join("\n")).toContain("Thread archived (automatic): @thread:thr_oracle_1");
  });

  it.each(["autonomous", "test"] as const)("archives a busy session at its idle in %s mode, also after the card was reopened and got a new one", async (mode) => {
    const f = await setup({ mode });
    const card = f.card();
    await f.briefed(1, (await f.ask(card)).id);
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "active", runtime: { displayStatus: "active" } });
    const { id } = await f.close(card);
    expect(f.row(id, "thr_oracle_1")).toMatchObject({ action: "on_idle" });
    expect(f.world.archived).toEqual([]);

    f.store.tasks.updateTask(card.id, { status: "in_progress" });
    await f.briefed(2, (await f.ask(card, "After reopening?")).id);
    expect(f.starts).toHaveLength(2);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);

    await f.emit("thread.active", "thr_oracle_1");
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle" });
    await f.emit("thread.idle", "thr_oracle_1");
    await f.archived("thr_oracle_1");
    expect(f.world.archived).toEqual(["thr_oracle_1"]);
  });

  it.each(["autonomous", "test"] as const)("archives a session whose start ended after the close in %s mode, once its waiting turn is over", async (mode) => {
    const f = await setup({ mode });
    const held = gate();
    f.start.hold = held.promise;
    f.start.status = "active";
    const card = f.card();
    const question = await f.ask(card);
    await f.close(card, undefined, "canceled");
    held.open();
    await vi.waitFor(() => expect(f.row(f.store.tasks.closures.currentId(card.id)!, "thr_oracle_1")).toMatchObject({ action: "on_idle" }));
    expect(f.sent("thr_oracle_1")).toEqual([]);
    if (mode === "autonomous") expect(f.route(question.id)).toMatchObject({ state: "released" });
    await f.emit("thread.active", "thr_oracle_1");
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle" });
    await f.emit("thread.idle", "thr_oracle_1");
    await f.archived("thr_oracle_1");
  });

  it.each([false, true])("says why on the card when a session whose start ended after the close is kept, reopened: %s", async (reopened) => {
    const f = await setup();
    const held = gate();
    f.start.hold = held.promise;
    const start = f.world.spawnGate!;
    f.world.spawnGate = async (method, input) => {
      const result = await start(method, input);
      f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle", pinnedAt: 1 });
      return result;
    };
    const card = f.card();
    await f.ask(card);
    await f.close(card);
    if (reopened) f.store.tasks.updateTask(card.id, { status: "in_progress" });
    expect(f.comments(card).join("\n")).not.toContain("thr_oracle_1");
    held.open();
    await vi.waitFor(() => expect(f.comments(card).join("\n")).toContain("Not archived after EXA-1 was closed:\n- @thread:thr_oracle_1 — pinned"));
    expect(f.world.archived).toEqual([]);
  });

  it.each(["autonomous", "test"] as const)("gives a reopened card its own session in %s mode even while the first start is still running", async (mode) => {
    const f = await setup({ mode });
    const held = gate();
    f.start.hold = held.promise;
    const card = f.card();
    const first = await f.ask(card, "Before the close?");
    await f.close(card, undefined, "canceled");
    f.store.tasks.updateTask(card.id, { status: "in_progress" });
    f.start.hold = null;
    const second = await f.ask(card, "After reopening?");
    await f.briefed(2, second.id);
    expect(f.starts).toHaveLength(2);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);
    held.open();
    await f.archived("thr_oracle_1");
    expect(f.sent("thr_oracle_1")).toEqual([]);
    if (mode === "autonomous") expect(f.route(first.id)).toMatchObject({ state: "released" });
    expect(f.starts[1]!.brief).toContain("After reopening?");
    expect(f.sessions()).toEqual(["thr_oracle_2"]);
  });

  it("keeps a session that starts a turn while its worktree is being read", async () => {
    const f = await setup();
    const card = f.card();
    await f.delivered((await f.ask(card)).id);
    f.world.worktrees.add("env_thr_oracle_1");
    const reading = gate();
    f.world.gitGate = reading.promise;
    const closing = f.close(card);
    await vi.waitFor(() => expect(f.world.gitCalls.length).toBeGreaterThan(0));
    // The turn starts while the read is held; its own sample waits on the same gate.
    const turn = f.emit("thread.active", "thr_oracle_1");
    reading.open();
    await turn;
    const { id } = await closing;
    await vi.waitFor(() => expect(f.row(id, "thr_oracle_1")).toMatchObject({ action: "kept", reason: "new turn after close" }));
    expect(f.world.archived).toEqual([]);
  });

  it("says why on the card when a busy session is kept at its idle", async () => {
    const f = await setup();
    const card = f.card();
    await f.delivered((await f.ask(card)).id);
    f.world.worktrees.add("env_thr_oracle_1");
    f.edit("thr_oracle_1");
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "active", runtime: { displayStatus: "active" } });
    await f.close(card);
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle" });
    await f.emit("thread.idle", "thr_oracle_1");
    expect(f.world.archived).toEqual([]);
    expect(f.comments(card).join("\n")).toContain("Thread kept (automatic): @thread:thr_oracle_1 finished its turn after EXA-1 was closed; not archived: uncommitted files in its worktree");
  });

  it("keeps a pinned session and says why on the card", async () => {
    const f = await setup();
    const card = f.card();
    await f.delivered((await f.ask(card)).id);
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle", pinnedAt: 1 });
    await f.close(card);
    expect(f.world.archived).toEqual([]);
    expect(f.comments(card).join("\n")).toContain("@thread:thr_oracle_1 — pinned");
  });
});

describe("the per-card Oracle's authority and failures", () => {
  const goneUnseen = (f: Awaited<ReturnType<typeof setup>>) => f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle", archivedAt: 1 });

  it.each(["autonomous", "test"] as const)("forgets a session that delivery finds archived, in %s mode, and starts another for the next question", async (mode) => {
    const f = await setup({ mode });
    const card = f.card();
    await f.briefed(1, (await f.ask(card)).id);
    goneUnseen(f);
    const second = await f.ask(card, "Second question?");
    await vi.waitFor(() => expect(f.sessions()).toEqual([]));
    if (mode === "autonomous") expect(f.route(second.id)).toMatchObject({ state: "released", reason: "thread_archived" });
    await f.briefed(2, (await f.ask(card, "Third question?")).id);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);
  });

  it("forgets a session that recovery finds archived", async () => {
    const f = await setup();
    const card = f.card();
    const question = await f.ask(card);
    await f.delivered(question.id);
    goneUnseen(f);
    await f.structured.recoverOracleRoutes();
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "thread_archived" });
    expect(f.sessions()).toEqual([]);
  });

  it("cannot answer or decline another card's question, and can answer before its send is acknowledged", async () => {
    const f = await setup();
    const first = f.card("First");
    const second = f.card("Second");
    await f.delivered((await f.ask(first, "Start A?")).id);
    await f.delivered((await f.ask(second, "Start B?")).id);
    const sending = gate();
    f.harness.sdk.stub("threads.send", async () => { await sending.promise; return { delivery: "sent" }; });
    const a = await f.ask(first, "Card A?");
    const b = await f.ask(second, "Card B?");
    await vi.waitFor(() => expect(f.route(b.id)).toMatchObject({ delivery: "in_flight" }));
    await vi.waitFor(() => expect(f.route(a.id)).toMatchObject({ delivery: "in_flight" }));
    const [oracleA, oracleB] = [f.route(a.id)!.thread_id, f.route(b.id)!.thread_id];
    expect(oracleA).not.toBe(oracleB);
    expect(await f.answer(oracleA, second, b)).toMatchObject({ isError: true });
    expect(await f.answer(oracleA, second, b, { selectedOptionIds: undefined, cannotDecide: true })).toMatchObject({ isError: true });
    expect(f.answeredBy(second, b.id)).toBeNull();
    expect((await f.answer(oracleA, first, a)).isError).toBeUndefined();
    sending.open();
  });

  it.each([["refused", "tier_unavailable"], ["thrown", "start_error"]] as const)("returns the questions to the owner when the start is %s", async (outcome, reason) => {
    const f = await setup();
    const held = gate();
    f.start.hold = held.promise;
    f.start.outcome = outcome;
    const card = f.card();
    const first = await f.ask(card, "First?");
    const second = await f.ask(card, "Second?");
    held.open();
    await vi.waitFor(() => expect(f.logged(`reason=${reason}`)).toHaveLength(2));
    for (const question of [first, second]) expect(f.route(question.id)).toMatchObject({ state: "released", reason: "start_failed" });
    expect(f.starts).toHaveLength(1);
    f.start.hold = null;
    f.start.outcome = "success";
    await f.delivered((await f.ask(card, "Third?")).id);
  });

  it.each(["refused", "no project"] as const)("only logs a failure in test mode: %s", async (failure) => {
    const f = await setup({ mode: "test", ...(failure === "no project" ? { project: null } : {}) });
    f.start.outcome = "refused";
    const card = f.card();
    const question = await f.ask(card);
    await vi.waitFor(() => expect(f.logged(`oracle_start_failed tracker=${f.project.id} question=${question.id} reason=${failure === "no project" ? "no_project" : "tier_unavailable"}`)).toHaveLength(1));
    expect(f.route(question.id)).toBeUndefined();
    expect(f.world.sent).toEqual([]);
    expect(f.starts).toHaveLength(failure === "no project" ? 0 : 1);
  });

  it("returns the brief's question to the owner when the first turn failed before the binding", async () => {
    const f = await setup();
    f.start.status = "error";
    const question = await f.ask(f.card());
    await vi.waitFor(() => expect(f.route(question.id)).toMatchObject({ state: "released", reason: "thread_failed" }));
  });

  it("starts another session after a restart interrupted a start, and takes one answer", async () => {
    const f = await setup();
    // Never opened: the plugin that waits for it is gone.
    f.start.hold = gate().promise;
    const card = f.card();
    const first = await f.ask(card, "First?");
    const second = await f.ask(card, "Second?");
    f.start.hold = null;
    // A restart: the records stay, the start in memory does not.
    await recoverOracle(Object.create(f.bb) as typeof f.bb, (id) => rebuildSnapshot(f.db, f.structured.listQuestions(card.id).find((question) => question.id === id)!));
    await f.delivered(first.id);
    await f.delivered(second.id);
    expect(f.starts).toHaveLength(2);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);
    // The interrupted brief held one of the two; the new session gets each of them once.
    expect(f.given(first.id) + f.given(second.id)).toBe(3);
    expect(f.sent("thr_oracle_1")).toEqual([]);
    expect(await f.answer("thr_oracle_1", card, first)).toMatchObject({ isError: true });
    expect(f.answeredBy(card, first.id)).toBeNull();
    expect((await f.answer("thr_oracle_2", card, first)).isError).toBeUndefined();
    expect(f.answeredBy(card, first.id)).toBe("Oracle");
  });

  it("refuses the linked project and keeps a permanent Oracle's question through a per-card project change", async () => {
    const f = await setup();
    expect(() => writeOracleCardSetting(f.bb, f.project.id, "cardProject", "proj_example")).toThrow(/linked bb project/);
    writeOracleCardSetting(f.bb, f.project.id, "sessionType", "permanent");
    f.world.threads.set("thr_permanent", { projectId: "proj_example", status: "idle" });
    await writeOracleBinding(f.bb, f.project.id, { threadId: "thr_permanent" });
    const question = await f.ask(f.card());
    await f.delivered(question.id);
    writeOracleCardSetting(f.bb, f.project.id, "cardProject", OTHER_PROJECT);
    expect(f.route(question.id)).toMatchObject({ state: "assigned", thread_id: "thr_permanent" });
    expect(f.starts).toEqual([]);
  });
});

describe("the question a card's Oracle is started for", () => {
  const RETRY = "Work Board has not registered this session yet. Nothing changed: make the same call again in a few seconds.";
  const said = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;
  const held = async (mode: "autonomous" | "test" = "autonomous") => {
    const f = await setup({ mode });
    const hold = gate();
    f.start.hold = hold.promise;
    const card = f.card();
    const question = await f.ask(card, "First?");
    const reissue = async () => (await f.structured.handlers.updateQuestion({ questionId: question.id, revision: question.revision, prompt: "First, reworded?", steps: [], mode: "single", options: question.options, authorName: "You" } as never)).question;
    return { ...f, hold, card, question, reissue };
  };

  it("is in the brief and no message, and the session answers it", async () => {
    const f = await setup();
    const card = f.card();
    const question = await f.ask(card);
    await f.delivered(question.id);
    expect(f.starts[0]!.brief).toContain(f.block(question.id));
    expect(f.world.sent).toEqual([]);
    expect((await f.answer("thr_oracle_1", card, question)).isError).toBeUndefined();
    expect(f.answeredBy(card, question.id)).toBe("Oracle");
  });

  it.each(["autonomous", "test"] as const)("is not sent again with the questions that came during the start, in %s mode", async (mode) => {
    const f = await held(mode);
    const second = await f.ask(f.card, "Second?");
    const reworded = await f.reissue();
    f.hold.open();
    await vi.waitFor(() => expect(f.sent("thr_oracle_1")).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.sent("thr_oracle_1")).toHaveLength(2);
    expect([f.given(f.question.id), f.given(second.id), f.given(f.question.id, reworded.revision)]).toEqual([1, 1, 1]);
  });

  it("is answered only once the session is registered: until then the answer says to call again", async () => {
    const f = await held();
    for (const extra of [{}, { selectedOptionIds: undefined, cannotDecide: true }]) {
      const early = await f.answer("thr_oracle_1", f.card, f.question, extra);
      expect(early).toMatchObject({ isError: true });
      expect(said(early)).toBe(RETRY);
    }
    expect(f.route(f.question.id)).toMatchObject({ state: "pending", delivery: "in_flight", thread_id: "" });
    f.hold.open();
    await f.delivered(f.question.id);
    expect((await f.answer("thr_oracle_1", f.card, f.question)).isError).toBeUndefined();
    expect(f.answeredBy(f.card, f.question.id)).toBe("Oracle");
  });

  it.each(["reissued", "withdrawn", "answered by the owner"] as const)("is refused for good once it was %s during the start", async (how) => {
    const f = await held();
    const { question } = f;
    const current = how === "reissued" ? await f.reissue() : question;
    if (how === "withdrawn") await f.structured.handlers.withdrawQuestion({ taskId: f.card.id, questionId: question.id, revision: 1, reason: "No longer needed", authorName: "You" } as never);
    if (how === "answered by the owner") await f.structured.handlers.answerQuestion({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[1]!.id], authorName: "You" } as never);
    const early = await f.answer("thr_oracle_1", f.card, question);
    expect(early).toMatchObject({ isError: true });
    expect(said(early)).not.toBe(RETRY);
    f.hold.open();
    if (how !== "reissued") return;
    await f.delivered(question.id);
    expect(f.sent("thr_oracle_1")).toEqual([expect.stringContaining(f.block(question.id, current.revision))]);
    expect(await f.answer("thr_oracle_1", f.card, question)).toMatchObject({ isError: true });
    expect(f.answeredBy(f.card, question.id)).toBeNull();
    expect((await f.answer("thr_oracle_1", f.card, current)).isError).toBeUndefined();
  });
});
