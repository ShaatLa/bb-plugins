import { afterEach, describe, expect, it, vi } from "vitest";
import { writeOracleBinding, writeOracleCardSetting, writeOracleMode } from "../attention/oracle-settings";
import { closureFixture, gate } from "../closure/fixture";
import { onThreadGone } from "./oracle";
import { registerOracleAnswerTool } from "./oracle-tool";

const ORACLE_PROJECT = "proj_oracle";
const OTHER_PROJECT = "proj_other";
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map((dispose) => dispose())); });

type StartInput = { projectId: string; tierProjectId: string; tier: string; title: string; brief: string; reasoningLevel: string; permissionMode: string };

async function setup(options: { mode?: "test" | "autonomous"; project?: string | null; archive?: "off" } = {}) {
  const f = await closureFixture(options.archive ? { projectSettings: { archiveThreadsOnClose: options.archive } } : {});
  disposers.push(() => f.harness.dispose());
  const db = f.bb.storage.database();
  const starts: StartInput[] = [];
  /** How each start ends: held back by `hold`, refused or thrown; `status` is what the host then says of the new thread. */
  const start = { hold: null as Promise<void> | null, outcome: "success" as "success" | "refused" | "thrown", status: "idle" as "idle" | "active" };
  f.world.spawnGate = async (method, input) => {
    expect(method).toBe("tiers.start.v1");
    starts.push(input as StartInput);
    const threadId = `thr_oracle_${starts.length}`;
    const { hold, outcome, status } = start;
    if (hold) await hold;
    if (outcome === "thrown") throw new Error("connection lost");
    if (outcome === "refused") return { outcome: "refused", tier: "top", reasonCode: "tier_unavailable", message: "No model", retryable: false, skipped: [] };
    f.world.threads.set(threadId, { projectId: (input as StartInput).projectId, status, runtime: { displayStatus: status } });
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
  return { ...f, db, starts, start, structured, ask, route, sent, delivered, sessions, answer, answeredBy, logged, archived };
}

describe("one Oracle session per card", () => {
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
      brief: "You are the Oracle of card EXA-1. Its decision questions will come to you as Work Board messages; wait for them." }]);
    expect(f.sent("thr_oracle_1").join("\n")).toContain("First question?");
    expect(f.sent("thr_oracle_1").join("\n")).toContain("Second question?");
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

describe("the per-card Oracle's modes and archive", () => {
  it("only copies in test mode: the tool refuses, and closing the card archives nothing", async () => {
    const f = await setup({ mode: "test" });
    const card = f.card();
    const question = await f.ask(card);
    await vi.waitFor(() => expect(f.sent("thr_oracle_1")).toHaveLength(1));
    expect(f.route(question.id)).toBeUndefined();
    expect(await f.answer("thr_oracle_1", card, question)).toMatchObject({ isError: true });
    expect(f.answeredBy(card, question.id)).toBeNull();
    await f.close(card);
    expect(f.world.archived).not.toContain("thr_oracle_1");
    expect(f.sessions()).toEqual(["thr_oracle_1"]);
  });

  it.each(["done", "canceled"])("answers on the card and archives an idle session when the card becomes %s", async (status) => {
    const f = await setup({ archive: "off" });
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

  it("archives a busy session at its idle, also after the card was reopened and got a new one", async () => {
    const f = await setup({ archive: "off" });
    const card = f.card();
    await f.delivered((await f.ask(card)).id);
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "active", runtime: { displayStatus: "active" } });
    const { id } = await f.close(card);
    expect(f.row(id, "thr_oracle_1")).toMatchObject({ action: "on_idle" });
    expect(f.world.archived).toEqual([]);

    f.store.tasks.updateTask(card.id, { status: "in_progress" });
    await f.delivered((await f.ask(card, "After reopening?")).id);
    expect(f.starts).toHaveLength(2);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);

    await f.emit("thread.active", "thr_oracle_1");
    f.world.threads.set("thr_oracle_1", { projectId: ORACLE_PROJECT, status: "idle" });
    await f.emit("thread.idle", "thr_oracle_1");
    await f.archived("thr_oracle_1");
    expect(f.world.archived).toEqual(["thr_oracle_1"]);
  });

  it("archives a session whose start ended after the close, once its waiting turn is over", async () => {
    const f = await setup();
    const held = gate();
    f.start.hold = held.promise;
    f.start.status = "active";
    const card = f.card();
    const question = await f.ask(card);
    await f.close(card, undefined, "canceled");
    held.open();
    await vi.waitFor(() => expect(f.row(f.store.tasks.closures.currentId(card.id)!, "thr_oracle_1")).toMatchObject({ action: "on_idle" }));
    expect(f.sent("thr_oracle_1")).toEqual([]);
    expect(f.route(question.id)).toMatchObject({ state: "released" });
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

  it("gives a reopened card its own session even while the first start is still running", async () => {
    const f = await setup();
    const held = gate();
    f.start.hold = held.promise;
    const card = f.card();
    const first = await f.ask(card, "Before the close?");
    await f.close(card, undefined, "canceled");
    f.store.tasks.updateTask(card.id, { status: "in_progress" });
    f.start.hold = null;
    const second = await f.ask(card, "After reopening?");
    await f.delivered(second.id);
    expect(f.starts).toHaveLength(2);
    expect(f.sessions()).toEqual(["thr_oracle_2"]);
    held.open();
    await f.archived("thr_oracle_1");
    expect(f.sent("thr_oracle_1")).toEqual([]);
    expect(f.route(first.id)).toMatchObject({ state: "released" });
    expect(f.sent("thr_oracle_2").join("\n")).toContain("After reopening?");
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
    const f = await setup({ archive: "off" });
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
    await f.ask(card);
    await vi.waitFor(() => expect(f.sent("thr_oracle_1")).toHaveLength(1));
    goneUnseen(f);
    const second = await f.ask(card, "Second question?");
    await vi.waitFor(() => expect(f.sessions()).toEqual([]));
    if (mode === "autonomous") expect(f.route(second.id)).toMatchObject({ state: "released", reason: "thread_archived" });
    await f.ask(card, "Third question?");
    await vi.waitFor(() => expect(f.sent("thr_oracle_2")).toHaveLength(1));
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

  it("returns a question to the owner when a restart interrupted its start", async () => {
    const f = await setup();
    f.start.hold = gate().promise;
    const card = f.card();
    const question = await f.ask(card);
    await f.structured.recoverOracleRoutes();
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "start_interrupted" });
    expect(f.starts).toHaveLength(1);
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
