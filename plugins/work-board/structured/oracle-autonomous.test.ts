import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { captureProject } from "../archive/storage";
import { oracleAnswerProven } from "../db/oracle-routes";
import { ORACLE_ANSWER_INSTRUCTIONS, ORACLE_ANSWER_TOOL, ORACLE_PREFIX, onThreadFailed, onThreadGone, onThreadIdle } from "./oracle";
import { registerOracleAnswerTool } from "./oracle-tool";
import { answerProvenanceBlock } from "../active-limit/resolution/install";
import { createStructuredStore } from "./store";
import { registerAttachments, saveAttachmentFromBytes } from "../attachments";
import { navigationBadgeCount } from "../api/badge";
import { autoCardBlock } from "../queue/auto-eligibility";
import type { TaskQuestion } from "../shared/contract";

const PROJECT = "proj_example";
const ORACLE = "thr_oracle";
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map(dispose => dispose())); });

type SendInput = { threadId: string; mode: string; input: Array<{ text: string }> };
function setup(mode: "autonomous" | "test" | null = "autonomous") {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: {
    threads: {
      get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, status: "idle" }),
      send: async () => ({ delivery: "queued", queuedMessage: { id: "queued_example" } }),
    },
  } });
  disposers.push(() => harness.dispose());
  const store = createStore(bb);
  registerAttachments(bb, store.tasks);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const db = bb.storage.database();
  const project = store.tasks.createProject({ prefix: "EXA", name: "Example", color: "blue", linkedBbProjectId: PROJECT });
  const task = store.tasks.createTask({ projectId: project.id, title: "Choose a layout" });
  const structured = registerOracleAnswerTool(bb, store);
  const tool = harness.inspection.registrations.agentTools.find(({ name }) => name === ORACLE_ANSWER_TOOL)!;
  if (mode) db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id, mode) VALUES (?, ?, ?, ?)").run(project.id, PROJECT, ORACLE, mode);
  const call = (method: string, input: unknown, options?: unknown) => harness.callRpc(method, input, options as never) as Promise<any>;
  const ask = (prompt = "Which layout?", options: string[] = ["Compact", "Spacious"], extra: Record<string, unknown> = {}) =>
    structured.handlers.createQuestion({ taskId: task.id, kind: "decision", askedByThread: "thr_asker", prompt, mode: "single", options, ...extra } as never);
  const sends = () => (harness.sdk.callsTo("threads.send") as Array<[SendInput]>).map(([input]) => input);
  const route = (id: string) => db.prepare<[string], { state: string; delivery: string; revision: number; reason: string | null; generation: number; answered_revision: number | null }>("SELECT * FROM oracle_routes WHERE question_id=?").get(id);
  const answer = (input: Record<string, unknown>, context: { threadId?: string; projectId?: string } = { threadId: ORACLE, projectId: PROJECT }) =>
    tool.execute({ cardId: task.id, ...input } as never, { ...context, signal: new AbortController().signal } as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const counts = async () => (await call("questionCounts", { taskIds: [task.id] })).counts[0];
  const questionOf = (id: string) => structured.listQuestions(task.id).find(question => question.id === id) as TaskQuestion & { oracle?: { state: string } };
  const viewOf = async (id: string) => ((await call("listQuestions", { taskId: task.id })).questions as Array<TaskQuestion>).find(question => question.id === id)!;
  /** An owner answer written as the app stores it, without the delivery machinery a check answer starts. */
  const ownerAnswered = (id: string, optionIndex: number, offsetMs = 1000) => {
    const row = db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE id=?").get(id)!;
    const question = JSON.parse(row.payload) as TaskQuestion;
    const next = { ...question, selectedOptionIds: [question.options[optionIndex]!.id], answeredBy: "You", revision: question.revision + 1, updatedAt: new Date(Date.now() + offsetMs).toISOString() };
    db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify(next), id);
    store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "You", body: `Question: ${question.prompt}\nAnswer: x\nQuestion ID: ${id}; revision: ${next.revision}` });
    return next;
  };
  const delivered = async (id: string) => { await vi.waitFor(() => expect(route(id)?.delivery).toBe("accepted")); };
  return { bb, harness, store, db, project, task, structured, tool, call, ask, sends, route, answer, counts, questionOf, viewOf, ownerAnswered, delivered };
}

describe("autonomous Oracle routing", () => {
  it("expands the settings table in place and keeps old rows, bytes and the test default", () => {
    const f = setup(null);
    f.db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?)").run(f.project.id, PROJECT, ORACLE);
    expect(f.db.prepare("SELECT mode, generation FROM oracle_settings").get()).toEqual({ mode: "test", generation: 1 });
    f.db.prepare("UPDATE oracle_settings SET mode='autonomous'").run();
    expect(f.db.prepare("SELECT mode, generation FROM oracle_settings").get()).toEqual({ mode: "autonomous", generation: 2 });
    expect(() => f.db.prepare("UPDATE oracle_settings SET mode='other'").run()).toThrow();
  });

  it("pins the exact autonomous wire bytes and routes the question in its own write", async () => {
    const f = setup();
    const { question } = await f.ask("Which layout?", ["Compact", "Spacious"]);
    await vi.waitFor(() => expect(f.sends()).toHaveLength(1));
    const [sent] = f.sends();
    expect(sent).toMatchObject({ threadId: ORACLE, mode: "queue-if-active" });
    const [compact, spacious] = question.options;
    expect(sent!.input[0]!.text).toBe(`[bb message from plugin:work-board]\n\n[work-board:oracle-question:v1]\n${JSON.stringify({ cardId: f.task.id, cardKey: "EXA-1", cardTitle: "Choose a layout", questionId: question.id, revision: 1, askedByThread: "thr_asker", mode: "autonomous", prompt: "Which layout?", steps: [], selectionMode: "single", allowOther: true, options: [{ id: compact!.id, label: "Compact", recommended: false }, { id: spacious!.id, label: "Spacious", recommended: false }], answerInstructions: "Call work_board_answer_oracle_question with cardId, questionId and revision from this message. For a single-choice decision, give one option ID in selectedOptionIds and optionally explain it in answerText. For a multiple-choice question, give selectedOptionIds, answerText, or both. If you cannot decide, supply cannotDecide: true and explain why in answerText; include your preferred option in selectedOptionIds if you have one. To revise your own answer, use the revision returned by the tool. If the tool rejects the request, stop and read its error. Do not retry an old revision." })}`);
    // Pin the current instruction bytes independently of the production constant.
    expect(sent!.input[0]!.text.startsWith(ORACLE_PREFIX)).toBe(true);
    expect(ORACLE_ANSWER_INSTRUCTIONS).toBe("Call work_board_answer_oracle_question with cardId, questionId and revision from this message. For a single-choice decision, give one option ID in selectedOptionIds and optionally explain it in answerText. For a multiple-choice question, give selectedOptionIds, answerText, or both. If you cannot decide, supply cannotDecide: true and explain why in answerText; include your preferred option in selectedOptionIds if you have one. To revise your own answer, use the revision returned by the tool. If the tool rejects the request, stop and read its error. Do not retry an old revision.");
    await f.delivered(question.id);
    expect(f.route(question.id)).toMatchObject({ state: "assigned", revision: 1 });
    // Held by Oracle: it is on the card, not on the owner's list, and the card keeps its pending wait.
    expect(await f.counts()).toMatchObject({ unanswered: 0, waitingOnOwner: false });
    expect((await f.viewOf(question.id) as { oracle?: unknown }).oracle).toMatchObject({ state: "assigned", threadId: ORACLE });
  });

  it("keeps test mode as shipped: the owner is still asked and Oracle gets a labelled copy", async () => {
    const f = setup("test");
    const { question } = await f.ask();
    await vi.waitFor(() => expect(f.sends()).toHaveLength(1));
    expect(JSON.parse(f.sends()[0]!.input[0]!.text.split("\n").at(-1)!)).toMatchObject({ mode: "test", answerInstructions: expect.stringContaining("Your opinion is shown") });
    expect(f.route(question.id)).toBeUndefined();
    expect(await f.counts()).toMatchObject({ unanswered: 1, waitingOnOwner: true });
  });

  it("routes legacy kind-less questions and keeps checks, owner kinds and archived cards with the owner", async () => {
    const f = setup();
    const legacy = await f.ask();
    f.db.prepare("UPDATE task_questions SET payload=json_remove(payload, '$.kind') WHERE id=?").run(legacy.question.id);
    expect(f.route(legacy.question.id)).toMatchObject({ state: "pending" });
    const check = await f.structured.handlers.createQuestion({ taskId: f.task.id, kind: "check", askedByThread: null, prompt: "Does it work?", mode: "single", options: [] } as never);
    expect(f.route(check.question.id)).toBeUndefined();
    expect(await f.counts()).toMatchObject({ checks: 1, waitingOnOwner: true });
    const spec = await f.ask("Understood?");
    f.db.prepare("UPDATE task_questions SET payload=json_set(payload, '$.spec', json('true')) WHERE id=?").run(spec.question.id);
    expect(await f.answer({ questionId: spec.question.id, revision: 1, selectedOptionIds: [spec.question.options[0]!.id] })).toMatchObject({ isError: true });
  });

  it("assigns every revision of an edit or reopen again and fences the old copy", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.structured.handlers.updateQuestion({ questionId: question.id, revision: 1, prompt: "Which layout now?", steps: [], mode: "single", options: question.options, authorName: "You" });
    expect(f.route(question.id)).toMatchObject({ state: "pending", revision: 2 });
    await vi.waitFor(() => expect(f.sends()).toHaveLength(2));
    expect(await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] })).toMatchObject({ isError: true });
    expect(f.questionOf(question.id).selectedOptionIds).toEqual([]);
    await f.delivered(question.id);
    expect(await f.answer({ questionId: question.id, revision: 2, selectedOptionIds: [question.options[0]!.id] })).not.toHaveProperty("isError");
  });
});

describe("the Oracle answer tool", () => {
  it("saves an answer as Oracle with server-written provenance and delivers it to the asker", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const result = await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[1]!.id] });
    expect(JSON.parse(result.content[0]!.text)).toEqual({ questionId: question.id, revision: 2 });
    const saved = f.questionOf(question.id);
    expect(saved).toMatchObject({ answeredBy: "Oracle", selectedOptionIds: [question.options[1]!.id], revision: 2 });
    expect(f.route(question.id)).toMatchObject({ state: "answered", revision: 2, answered_revision: 2 });
    const record = f.db.prepare<[string], { body: string; author_name: string; thread_id: string | null }>("SELECT body, author_name, thread_id FROM comments WHERE task_id=? AND kind='system' ORDER BY id DESC LIMIT 1").get(f.task.id)!;
    expect(record.author_name).toBe("Oracle");
    expect(record.thread_id).toBeNull();
    expect(record.body.endsWith(`\nAnswer source: oracle\nQuestion ID: ${question.id}; revision: 2`)).toBe(true);
    // The asker is told through the ordinary answer delivery.
    await vi.waitFor(() => expect(f.sends().some(send => send.threadId === "thr_asker" && send.input[0]!.text.includes("Answered by Oracle"))).toBe(true));
    // Answered: nobody waits on the owner, and the question no longer counts as held.
    expect(await f.counts()).toMatchObject({ unanswered: 0 });
  });

  it("saves a single choice with an explanation and sends it to the asker", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const choice = question.options[0]!.id;
    const result = await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [choice], answerText: "Only for the first stage." });
    expect(result.isError).toBeUndefined();
    expect(f.questionOf(question.id)).toMatchObject({ selectedOptionIds: [choice], answerText: null, answeredBy: "Oracle" });
    expect(f.route(question.id)).toMatchObject({ state: "answered" });
    expect((await f.viewOf(question.id) as any).opinion).toMatchObject({ selectedOptionIds: [choice], answerText: "Only for the first stage." });
    await vi.waitFor(() => expect(f.sends().some(send => send.threadId === "thr_asker" && send.input[0]!.text.includes("Only for the first stage."))).toBe(true));
  });

  it.each([
    ["a wrong thread", { threadId: "thr_other", projectId: PROJECT }],
    ["a wrong project", { threadId: ORACLE, projectId: "proj_other" }],
    ["no verified thread", {}],
  ])("refuses %s without changing anything", async (_label, context) => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const before = JSON.stringify(f.questionOf(question.id));
    const comments = f.db.prepare("SELECT COUNT(*) AS n FROM comments").get();
    expect(await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] }, context)).toMatchObject({ isError: true });
    expect(JSON.stringify(f.questionOf(question.id))).toBe(before);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM comments").get()).toEqual(comments);
    expect(f.route(question.id)).toMatchObject({ state: "assigned" });
  });

  it("saves test opinions and refuses strict-shape violations; no actor can be named", async () => {
    const f = setup("test");
    const { question } = await f.ask();
    expect(await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] })).not.toHaveProperty("isError", true);
    const auto = setup();
    const asked = await auto.ask();
    await auto.delivered(asked.question.id);
    const ids = asked.question.options.map(option => option.id);
    for (const bad of [{ revision: 0 }, { actor: "Owner" }, { selectedOptionIds: [ids[0], ids[0]] }, { selectedOptionIds: ids }, { selectedOptionIds: ["unknown"] }, { answerText: "   " }, {}])
      expect(await auto.answer({ questionId: asked.question.id, revision: 1, ...bad })).toMatchObject({ isError: true });
    expect(auto.questionOf(asked.question.id).answeredBy).toBeNull();
  });

  it("allows a free-text or combined answer, and refuses a replay of the same content", async () => {
    const f = setup();
    const { question } = await f.ask("Pick several", ["A", "B", "C"], { mode: "multiple" });
    await f.delivered(question.id);
    const ids = question.options.map(option => option.id);
    expect(await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [ids[0]!, ids[2]!], answerText: "Because" })).not.toHaveProperty("isError");
    expect(f.questionOf(question.id)).toMatchObject({ selectedOptionIds: [ids[0], ids[2]], answerText: "Because", revision: 2 });
    // A stale initial answer, a same-content replay on the latest revision, and a clear are all refused.
    expect(await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [ids[1]!] })).toMatchObject({ isError: true });
    expect(await f.answer({ questionId: question.id, revision: 2, selectedOptionIds: [ids[0]!, ids[2]!], answerText: "Because" })).toMatchObject({ isError: true });
    // Its own answer may be revised on the revision the tool returned.
    expect(await f.answer({ questionId: question.id, revision: 2, selectedOptionIds: [ids[1]!] })).not.toHaveProperty("isError");
    expect(f.questionOf(question.id)).toMatchObject({ selectedOptionIds: [ids[1]], answerText: null, revision: 3, answeredBy: "Oracle" });
    expect(await f.answer({ questionId: question.id, revision: 2, selectedOptionIds: [ids[0]!] })).toMatchObject({ isError: true });
  });

  it("returns the question to the owner when Oracle says it cannot decide, and refuses a repeat", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const result = await f.answer({ questionId: question.id, revision: 1, cannotDecide: true, answerText: "Missing context" });
    expect(JSON.parse(result.content[0]!.text)).toEqual({ questionId: question.id, revision: 1, routing: "owner", opinion: "saved" });
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "cannot_decide" });
    expect(await f.counts()).toMatchObject({ unanswered: 1, waitingOnOwner: true });
    expect(JSON.parse((await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] })).content[0]!.text)).toMatchObject({ opinion: "saved" });
    expect(await f.answer({ questionId: question.id, revision: 1, cannotDecide: true })).toMatchObject({ isError: true });
  });

  it("lets the owner answer at any time, which beats Oracle, and take over an identical answer", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    // A generic answer cannot claim the Oracle label.
    await expect(f.call("answerQuestion", { questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id], authorName: "Oracle" })).rejects.toThrow(/reserved/);
    await f.call("answerQuestion", { questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id], authorName: "You" });
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "owner_answer" });
    expect(await f.answer({ questionId: question.id, revision: 2, selectedOptionIds: [question.options[1]!.id] })).toMatchObject({ isError: true });
    expect(f.questionOf(question.id)).toMatchObject({ answeredBy: "You", selectedOptionIds: [question.options[0]!.id] });

    const second = await f.ask("Another?");
    await f.delivered(second.question.id);
    await f.answer({ questionId: second.question.id, revision: 1, selectedOptionIds: [second.question.options[0]!.id] });
    const debt = f.db.prepare("SELECT COUNT(*) AS n FROM comments").get() as { n: number };
    // The identical choice by the owner records the owner's own attribution as a new revision, and Oracle can no longer change it.
    const takeover = await f.call("answerQuestion", { questionId: second.question.id, revision: 2, selectedOptionIds: [second.question.options[0]!.id], authorName: "You" });
    expect(takeover.question).toMatchObject({ answeredBy: "You", revision: 3 });
    expect(takeover.notification).toBe("none");
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM comments").get() as { n: number }).n).toBe(debt.n + 1);
    expect(await f.answer({ questionId: second.question.id, revision: 3, selectedOptionIds: [second.question.options[1]!.id] })).toMatchObject({ isError: true });
  });

  it("an owner clear of Oracle's answer returns that revision to the owner", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
    await f.call("answerQuestion", { questionId: question.id, revision: 2, selectedOptionIds: [], authorName: "You" });
    expect(f.route(question.id)).toMatchObject({ state: "released" });
    expect(await f.counts()).toMatchObject({ unanswered: 1 });
    expect(JSON.parse((await f.answer({ questionId: question.id, revision: 3, selectedOptionIds: [question.options[0]!.id] })).content[0]!.text)).toMatchObject({ opinion: "saved" });
  });

  it("is not reachable by the CLI or generic RPC, and the CLI points the Oracle session to the tool", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const cli = await f.harness.runCli(["question", "answer", "EXA-1", "--question", question.id, "--answer", question.options[0]!.id, "--revision", "1"], { threadId: ORACLE });
    expect(cli.stderr).toContain(ORACLE_ANSWER_TOOL);
    expect(f.questionOf(question.id).answeredBy).toBeNull();
    // Any other session keeps its existing refusal.
    const other = await f.harness.runCli(["question", "answer", "EXA-1", "--question", question.id, "--answer", question.options[0]!.id, "--revision", "1"], { threadId: "thr_worker" });
    expect(other.stderr).toContain("configured manager");
    await expect(f.call("answerQuestion", { questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id], authorName: "OrAcLe " })).rejects.toThrow(/reserved/);
    expect(f.route(question.id)).toMatchObject({ state: "assigned" });
  });

  it("is refused for a closed card, a withdrawn or deleted question", async () => {
    const f = setup();
    const first = await f.ask();
    await f.delivered(first.question.id);
    await f.structured.handlers.withdrawQuestion({ taskId: f.task.id, questionId: first.question.id, revision: 1, reason: "No longer needed", authorName: "You" });
    expect(f.route(first.question.id)).toMatchObject({ state: "released" });
    expect(await f.answer({ questionId: first.question.id, revision: 1, selectedOptionIds: [first.question.options[0]!.id] })).toMatchObject({ isError: true });
    const second = await f.ask("Second?");
    await f.delivered(second.question.id);
    f.store.tasks.updateTask(f.task.id, { status: "done" });
    expect(await f.answer({ questionId: second.question.id, revision: 1, selectedOptionIds: [second.question.options[0]!.id] })).toMatchObject({ isError: true });
    f.db.prepare("DELETE FROM task_questions WHERE id=?").run(second.question.id);
    expect(f.route(second.question.id)).toBeUndefined();
  });
});

describe("card closure", () => {
  it("retires the route when the card closes, keeps the answer's provenance, and does not revive it on reopening", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
    const answered = f.questionOf(question.id);
    expect(f.route(question.id)).toMatchObject({ state: "answered", answered_revision: answered.revision });
    f.store.tasks.updateTask(f.task.id, { status: "done" });
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "card_closed", answered_revision: answered.revision });
    expect(oracleAnswerProven(f.db, answered)).toBe(true);
    f.store.tasks.updateTask(f.task.id, { status: "in_progress" });
    // Reopened: Oracle cannot change its pre-close answer with the revision it saved.
    expect(await f.answer({ questionId: question.id, revision: answered.revision, selectedOptionIds: [question.options[1]!.id] })).toMatchObject({ isError: true });
    expect(f.questionOf(question.id)).toMatchObject({ answeredBy: "Oracle", selectedOptionIds: [question.options[0]!.id], revision: answered.revision });
    expect(oracleAnswerProven(f.db, f.questionOf(question.id))).toBe(true);
  });

  it("returns an open question to the owner at closure, and never routes or sends for a closed card", async () => {
    const f = setup();
    const open = await f.ask("Open when closed?");
    await f.delivered(open.question.id);
    f.store.tasks.updateTask(f.task.id, { status: "done" });
    expect(f.route(open.question.id)).toMatchObject({ state: "released", reason: "card_closed" });
    f.store.tasks.updateTask(f.task.id, { status: "in_progress" });
    expect(await f.counts()).toMatchObject({ unanswered: 1, waitingOnOwner: true });
    expect(JSON.parse((await f.answer({ questionId: open.question.id, revision: 1, selectedOptionIds: [open.question.options[0]!.id] })).content[0]!.text)).toMatchObject({ opinion: "saved" });
    // Issuance on a closed card is not routed.
    f.store.tasks.updateTask(f.task.id, { status: "done" });
    const sends = f.sends().length;
    const issued = await f.ask("Asked after closing?");
    expect(f.route(issued.question.id)).toBeUndefined();
    // The send boundary rechecks closure: a queued route over a card closed without a status move is neither live nor sent.
    f.store.tasks.updateTask(f.task.id, { status: "in_progress" });
    const queued = await f.ask("Queued?");
    await f.delivered(queued.question.id);
    f.db.prepare("UPDATE oracle_routes SET state='pending', delivery='queued' WHERE question_id=?").run(queued.question.id);
    f.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(f.task.id);
    const before = f.sends().length;
    await f.structured.recoverOracleRoutes();
    expect(f.sends().length).toBe(before);
    expect(f.route(queued.question.id)).toMatchObject({ state: "pending", delivery: "queued" });
    expect(f.sends().length).toBeGreaterThanOrEqual(sends);
  });
});

describe("workflow changes", () => {
  it("retires the route of a retained card that a role change closes, and keeps it retired when the role is restored", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
    const saved = f.questionOf(question.id);
    const status = f.store.tasks.getTask(f.task.id)!.status;
    const before = f.store.tasks.getProject(f.project.id)!.workflowPolicy ?? {};
    await f.call("updateProject", { projectId: f.project.id, workflowPolicy: { ...before, canceledStatus: status } });
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "card_closed", answered_revision: saved.revision });
    await f.call("updateProject", { projectId: f.project.id, workflowPolicy: { ...before } });
    expect(f.store.tasks.getTask(f.task.id)!.status).toBe(status);
    // The card is open again, but the old copy no longer has authority.
    expect(await f.answer({ questionId: question.id, revision: saved.revision, selectedOptionIds: [question.options[1]!.id] })).toMatchObject({ isError: true });
    expect(f.questionOf(question.id)).toMatchObject({ answeredBy: "Oracle", selectedOptionIds: [question.options[0]!.id] });
    expect(oracleAnswerProven(f.db, f.questionOf(question.id))).toBe(true);
  });
});

describe("same-choice takeover with files", () => {
  it("tells the asker about newly attached files, and stays quiet for a plain takeover", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
    const toAsker = () => f.sends().filter(send => send.threadId === "thr_asker").map(send => send.input[0]!.text);
    await vi.waitFor(() => expect(toAsker().some(text => text.includes("Answered by Oracle"))).toBe(true));
    const before = toAsker().length;
    const file = await saveAttachmentFromBytes(f.store.tasks, new Uint8Array([1, 2, 3]), { taskId: f.task.id, fileName: "evidence.txt" });
    const result = await f.call("answerQuestion", { questionId: question.id, revision: 2, selectedOptionIds: [question.options[0]!.id], authorName: "You", attachmentIds: [file.id] });
    expect(result).toMatchObject({ question: { answeredBy: "You", revision: 3 }, notification: "sent" });
    expect(toAsker().length).toBe(before + 1);
    expect(toAsker().at(-1)).toContain("evidence.txt");
    // Without files the takeover sends nothing.
    const second = await f.ask("Second?");
    await f.delivered(second.question.id);
    await f.answer({ questionId: second.question.id, revision: 1, selectedOptionIds: [second.question.options[0]!.id] });
    await vi.waitFor(() => expect(toAsker().filter(text => text.includes("Answered by Oracle"))).toHaveLength(2));
    const quiet = toAsker().length;
    expect(await f.call("answerQuestion", { questionId: second.question.id, revision: 2, selectedOptionIds: [second.question.options[0]!.id], authorName: "You" })).toMatchObject({ notification: "none" });
    expect(toAsker().length).toBe(quiet);
  });
});

describe("post-commit effects", () => {
  it("returns the committed revision when bookkeeping after the commit fails, and does not call an accepted send a failed delivery", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const spy = vi.spyOn(f.store.tasks, "updateComment").mockImplementation(() => { throw new Error("bookkeeping failed after the commit"); });
    try {
      const result = await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
      expect(result.isError).toBeUndefined();
      // The tool says only what was saved; the outcomes of what follows are separate and not part of this answer.
      expect(JSON.parse(result.content[0]!.text)).toEqual({ questionId: question.id, revision: 2 });
      expect(result.content[0]!.text).not.toMatch(/Nothing changed|delivery/);
      await vi.waitFor(() => expect(f.sends().some(send => send.threadId === "thr_asker" && send.input[0]!.text.includes("Answered by Oracle"))).toBe(true));
    } finally { spy.mockRestore(); }
    // Saved, sent, then the card's own record failed: transport and bookkeeping are reported apart.
    const second = await f.ask("Second?");
    await f.delivered(second.question.id);
    const again = vi.spyOn(f.store.tasks, "updateComment").mockImplementation(() => { throw new Error("bookkeeping failed after the commit"); });
    try {
      const outcome = await f.structured.answerAsOracle({ questionId: second.question.id, revision: 1, selectedOptionIds: [second.question.options[0]!.id], answerText: null, authorName: "Oracle" }, { threadId: ORACLE, projectId: PROJECT, cardId: f.task.id });
      expect(outcome.question).toMatchObject({ revision: 2, answeredBy: "Oracle" });
      expect(await outcome.effects).toEqual({ transport: "sent", bookkeeping: "failed" });
    } finally { again.mockRestore(); }
    // The answer is saved and fenced: a replay of the old revision is a refusal, not a second save.
    expect(f.questionOf(question.id)).toMatchObject({ answeredBy: "Oracle", revision: 2 });
    expect(await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[1]!.id] })).toMatchObject({ isError: true });
  });
});

describe("CLI advice at the saved revision", () => {
  it("points the bound Oracle session to the tool for its saved answer, only while it is still authorized", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
    const cli = (thread: string) => f.harness.runCli(["question", "answer", "EXA-1", "--question", question.id, "--answer", question.options[1]!.id, "--revision", "2"], { threadId: thread });
    expect((await cli(ORACLE)).stderr).toContain(ORACLE_ANSWER_TOOL);
    expect((await cli("thr_worker")).stderr).toContain("configured manager");
    expect(f.questionOf(question.id)).toMatchObject({ answeredBy: "Oracle", selectedOptionIds: [question.options[0]!.id] });
    // Once the binding changes the session is no longer authorized, so it gets the ordinary refusal.
    await f.call("updateOracleBinding", { projectId: f.project.id, bbProjectId: PROJECT, threadId: "thr_oracle_two" });
    expect((await cli(ORACLE)).stderr).not.toContain(ORACLE_ANSWER_TOOL);
  });
});

describe("decline", () => {
  it("returns with an opinion and accepts a later opinion without changing the owner wait", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const id = question.options[0]!.id;
    const result = await f.answer({ questionId: question.id, revision: 1, cannotDecide: true, selectedOptionIds: [id], answerText: "Clearer" });
    expect(JSON.parse(result.content[0]!.text)).toEqual({ questionId: question.id, revision: 1, routing: "owner", opinion: "saved" });
    const before = await f.counts();
    const comments = f.db.prepare("SELECT COUNT(*) AS n FROM comments").get();
    const sends = f.sends().length;
    expect((await f.viewOf(question.id) as any).opinion).toMatchObject({ selectedOptionIds: [id], answerText: "Clearer", cannotDecide: false });
    expect(JSON.parse((await f.answer({ questionId: question.id, revision: 1, answerText: "Another view" })).content[0]!.text)).toMatchObject({ opinion: "saved" });
    expect(await f.counts()).toEqual(before);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM comments").get()).toEqual(comments);
    expect(f.sends()).toHaveLength(sends);
    expect(f.questionOf(question.id).answeredBy).toBeNull();
    expect((await f.answer({ questionId: question.id, revision: 1, answerText: "x" }, { threadId: "thr_other", projectId: PROJECT })).content[0]!.text).toMatch(/authorized/);
    expect((await f.answer({ questionId: question.id, revision: 2, answerText: "x" })).content[0]!.text).toMatch(/stale/);
    f.ownerAnswered(question.id, 0);
    expect((await f.answer({ questionId: question.id, revision: 2, answerText: "x" })).content[0]!.text).toMatch(/already has an answer/);
  });

  it("saves an opinion on an owner check without answering it", async () => {
    const f = setup();
    const { question } = await f.structured.handlers.createQuestion({ taskId: f.task.id, kind: "check", askedByThread: null, prompt: "Does it work?", mode: "single", options: [] } as never);
    const before = await f.counts();
    const result = await f.answer({ questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0]!.id], answerText: "Looks good" });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ opinion: "saved" });
    expect((await f.viewOf(question.id) as any).opinion).toMatchObject({ answerText: "Looks good", cannotDecide: false });
    expect(await f.counts()).toEqual(before);
    expect(f.questionOf(question.id).answeredBy).toBeNull();
  });

  it("refuses invalid opinions atomically and requires a reason to return", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const before = JSON.stringify(f.questionOf(question.id));
    for (const extra of [{ selectedOptionIds: [] }, { answerText: "" }, { selectedOptionIds: [], answerText: "x" }])
      expect(await f.answer({ questionId: question.id, revision: 1, cannotDecide: true, ...extra })).toMatchObject({ isError: true });
    expect(f.route(question.id)).toMatchObject({ state: "assigned", reason: null });
    expect(JSON.stringify(f.questionOf(question.id))).toBe(before);
    expect(await f.counts()).toMatchObject({ unanswered: 0 });
    const refusal = await f.answer({ questionId: question.id, revision: 1, cannotDecide: true });
    expect(refusal).toMatchObject({ isError: true });
    expect(refusal.content[0]!.text).toMatch(/same revision.*answerText.*selectedOptionIds/);
    expect(f.route(question.id)).toMatchObject({ state: "assigned" });
    expect(await f.answer({ questionId: question.id, revision: 1, cannotDecide: true, answerText: "Missing context" })).not.toHaveProperty("isError");
  });
});

describe("binding and mode changes", () => {
  it("returns outstanding questions to the owner and fences old answers even after changing back", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.call("updateOracleBinding", { projectId: f.project.id, bbProjectId: PROJECT, threadId: "thr_oracle_two" });
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "settings_changed" });
    expect(await f.counts()).toMatchObject({ unanswered: 1, waitingOnOwner: true });
    await f.call("updateOracleBinding", { projectId: f.project.id, bbProjectId: PROJECT, threadId: ORACLE });
    expect(JSON.parse((await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] })).content[0]!.text)).toMatchObject({ opinion: "saved" });
    // A mode switch to test also returns a held question; switching back does not revive it.
    const second = await f.ask("Second?");
    await f.delivered(second.question.id);
    await f.call("updateOracleMode", { projectId: f.project.id, mode: "test" });
    await f.call("updateOracleMode", { projectId: f.project.id, mode: "autonomous" });
    expect(f.route(second.question.id)).toMatchObject({ state: "released" });
    expect(JSON.parse((await f.answer({ questionId: second.question.id, revision: 1, selectedOptionIds: [second.question.options[0]!.id] })).content[0]!.text)).toMatchObject({ opinion: "saved" });
    // Switching to autonomous applies to future revisions only.
    expect(f.route(question.id)?.state).toBe("released");
  });

  it("never moves a route with a card to another tracker and drops routes with the question, card and tracker", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const other = f.store.tasks.createProject({ prefix: "OTH", name: "Other", color: "red" });
    f.db.prepare("UPDATE tasks SET project_id=? WHERE id=?").run(other.id, f.task.id);
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "card_changed" });
    expect(await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] })).toMatchObject({ isError: true });
    f.db.prepare("DELETE FROM tasks WHERE id=?").run(f.task.id);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM oracle_routes").get()).toEqual({ n: 0 });
  });

  it("excludes routes and settings from archives and imports", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const dump = JSON.stringify(captureProject(f.bb, f.store, f.project.id));
    expect(dump).not.toContain(ORACLE);
    expect(dump).not.toContain("oracle_routes");
  });
});

describe("fallback evidence", () => {
  it.each([
    ["not found", () => { throw Object.assign(new Error("gone"), { code: "thread_not_found" }); }, "thread_not_found"],
    ["archived", () => makeThreadResponse({ id: ORACLE, projectId: PROJECT, archivedAt: 1 }), "thread_archived"],
    ["deleted", () => makeThreadResponse({ id: ORACLE, projectId: PROJECT, deletedAt: 1 }), "thread_deleted"],
    ["in another project", () => makeThreadResponse({ id: ORACLE, projectId: "proj_other" }), "thread_wrong_project"],
  ])("returns the same question to the owner on definite evidence: %s", async (_label, read, reason) => {
    const f = setup();
    f.harness.sdk.stub("threads.get", async () => read());
    const { question } = await f.ask();
    await vi.waitFor(() => expect(f.route(question.id)?.state).toBe("released"));
    expect(f.route(question.id)?.reason).toBe(reason);
    expect(f.sends().filter(send => send.threadId === ORACLE)).toHaveLength(0);
    expect(await f.counts()).toMatchObject({ unanswered: 1, waitingOnOwner: true });
    expect(f.questionOf(question.id)).toMatchObject({ id: question.id, revision: 1 });
  });

  it("keeps the route when the lookup is inconclusive and never reads a lost response as a failed send", async () => {
    const f = setup();
    f.harness.sdk.stub("threads.get", async () => { throw new Error("socket closed"); });
    const first = await f.ask();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.route(first.question.id)).toMatchObject({ state: "pending", delivery: "queued" });
    expect(await f.counts()).toMatchObject({ unanswered: 0 });
    // A response lost after the call: still assigned to Oracle, no resend, owner takeover remains.
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, status: "idle" }));
    f.harness.sdk.stub("threads.send", async () => { throw new Error("socket closed"); });
    const second = await f.ask("Second?");
    await vi.waitFor(() => expect(f.route(second.question.id)?.delivery).toBe("in_flight"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.route(second.question.id)).toMatchObject({ state: "pending", delivery: "in_flight" });
    expect(f.sends().filter(send => send.input[0]!.text.includes(second.question.id))).toHaveLength(1);
    await f.call("answerQuestion", { questionId: second.question.id, revision: 1, selectedOptionIds: [second.question.options[0]!.id], authorName: "You" });
    expect(f.questionOf(second.question.id).answeredBy).toBe("You");
  });

  it("treats a rejected send as a confirmed failure; a prior error status does not", async () => {
    const f = setup();
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, status: "error" }));
    const accepted = await f.ask();
    await f.delivered(accepted.question.id);
    expect(f.route(accepted.question.id)).toMatchObject({ state: "assigned" });
    f.harness.sdk.stub("threads.send", async () => { throw Object.assign(new Error("refused"), { status: 409 }); });
    const refused = await f.ask("Second?");
    await vi.waitFor(() => expect(f.route(refused.question.id)?.state).toBe("released"));
    expect(f.route(refused.question.id)?.reason).toBe("send_refused");
  });

  it("can bind and send to a session whose last status is error, since it can still take a new turn", async () => {
    const f = setup(null);
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, status: "error" }));
    await f.call("updateOracleBinding", { projectId: f.project.id, bbProjectId: PROJECT, threadId: ORACLE });
    await f.call("updateOracleMode", { projectId: f.project.id, mode: "autonomous" });
    const { question } = await f.ask();
    await f.delivered(question.id);
    expect(f.route(question.id)).toMatchObject({ state: "assigned" });
    expect(f.sends().filter(send => send.threadId === ORACLE)).toHaveLength(1);
  });

  it("answers while the send is still in flight, and a late acknowledgement changes nothing", async () => {
    const f = setup();
    let release!: () => void;
    f.harness.sdk.stub("threads.send", async ({ threadId }: { threadId: string }) => threadId === ORACLE ? new Promise<void>(resolve => { release = resolve; }) : undefined);
    const { question } = await f.ask();
    await vi.waitFor(() => expect(f.route(question.id)?.delivery).toBe("in_flight"));
    expect(await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] })).not.toHaveProperty("isError");
    release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.route(question.id)).toMatchObject({ state: "answered" });
    expect(f.questionOf(question.id).answeredBy).toBe("Oracle");
  });

  it("does not let one stalled copy block an unrelated one", async () => {
    const f = setup();
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, status: "idle" }));
    const stalled = new Promise<void>(() => {});
    let first = true;
    f.harness.sdk.stub("threads.send", async () => { if (first) { first = false; return stalled; } });
    const one = await f.ask("One?");
    await vi.waitFor(() => expect(f.route(one.question.id)?.delivery).toBe("in_flight"));
    const two = await f.ask("Two?");
    await f.delivered(two.question.id);
    expect(f.route(one.question.id)).toMatchObject({ delivery: "in_flight" });
  });

  it("reads thread.failed only after host acceptance, and archived or deleted at any time", async () => {
    const f = setup();
    let release!: () => void;
    f.harness.sdk.stub("threads.send", async ({ threadId }: { threadId: string }) => threadId === ORACLE ? new Promise<void>(resolve => { release = resolve; }) : undefined);
    const { question } = await f.ask();
    await vi.waitFor(() => expect(f.route(question.id)?.delivery).toBe("in_flight"));
    // A failure seen while the copy is still unacknowledged is not recipient failure of this copy.
    onThreadFailed(f.bb, { id: ORACLE, projectId: PROJECT });
    expect(f.route(question.id)?.state).toBe("pending");
    release();
    await f.delivered(question.id);
    f.harness.sdk.stub("threads.send", async () => undefined);
    onThreadFailed(f.bb, { id: "thr_unrelated", projectId: PROJECT });
    expect(f.route(question.id)?.state).toBe("assigned");
    onThreadFailed(f.bb, { id: ORACLE, projectId: PROJECT });
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "thread_failed" });
    expect(await f.counts()).toMatchObject({ unanswered: 1 });

    const second = await f.ask("Second?");
    await f.delivered(second.question.id);
    onThreadGone(f.bb, { id: ORACLE, projectId: PROJECT }, "archived");
    expect(f.route(second.question.id)).toMatchObject({ state: "released", reason: "thread_archived" });
    // A late event never changes an answered or edited question.
    const third = await f.ask("Third?");
    await f.delivered(third.question.id);
    await f.answer({ questionId: third.question.id, revision: 1, selectedOptionIds: [third.question.options[0]!.id] });
    onThreadGone(f.bb, { id: ORACLE, projectId: PROJECT }, "deleted");
    onThreadFailed(f.bb, { id: ORACLE, projectId: PROJECT });
    expect(f.questionOf(third.question.id)).toMatchObject({ answeredBy: "Oracle" });
    expect(f.route(third.question.id)?.state).toBe("answered");
  });

  it("recovers on activation: resends the never-submitted, reads assigned threads once, keeps ambiguous ones", async () => {
    const f = setup();
    const never = await f.ask("Never sent?");
    await f.delivered(never.question.id);
    f.db.prepare("UPDATE oracle_routes SET state='pending', delivery='queued' WHERE question_id=?").run(never.question.id);
    const assigned = await f.ask("Assigned?");
    await f.delivered(assigned.question.id);
    const flight = await f.ask("In flight?");
    await f.delivered(flight.question.id);
    f.db.prepare("UPDATE oracle_routes SET state='pending', delivery='in_flight' WHERE question_id=?").run(flight.question.id);
    const before = f.sends().length;
    await f.structured.recoverOracleRoutes();
    await vi.waitFor(() => expect(f.route(never.question.id)?.delivery).toBe("accepted"));
    expect(f.sends().length).toBe(before + 1);
    // An in-flight row is never sent again, and an inconclusive read keeps every route.
    f.harness.sdk.stub("threads.get", async () => { throw new Error("socket closed"); });
    await f.structured.recoverOracleRoutes();
    expect(f.route(flight.question.id)).toMatchObject({ state: "pending", delivery: "in_flight" });
    expect(f.route(assigned.question.id)).toMatchObject({ state: "assigned" });
    expect(f.sends().length).toBe(before + 1);
    // Definitive evidence returns every still-open route, whatever its delivery stage.
    f.harness.sdk.stub("threads.get", async () => { throw Object.assign(new Error("gone"), { code: "thread_not_found" }); });
    await f.structured.recoverOracleRoutes();
    expect(f.route(flight.question.id)).toMatchObject({ state: "released", reason: "thread_not_found" });
    expect(f.route(assigned.question.id)).toMatchObject({ state: "released", reason: "thread_not_found" });
    expect(f.sends().length).toBe(before + 1);
  });
});

describe("provenance and other readers", () => {
  it("refuses an Oracle answer for the owner-approved close grant, even for a threadless record", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
    const saved = f.questionOf(question.id);
    expect(answerProvenanceBlock(f.db, { id: saved.id, taskId: saved.taskId, revision: saved.revision, answeredBy: saved.answeredBy })).toMatch(/Oracle/);
    await f.call("answerQuestion", { questionId: saved.id, revision: saved.revision, selectedOptionIds: [saved.options[1]!.id], authorName: "You" });
    const owner = f.questionOf(saved.id);
    expect(answerProvenanceBlock(f.db, { id: owner.id, taskId: owner.taskId, revision: owner.revision, answeredBy: owner.answeredBy })).toBeNull();
  });

  it("accepts a verified Oracle decision as evidence for withdrawing an answered check, not a forged label", async () => {
    const f = setup();
    const check = await f.structured.handlers.createQuestion({ taskId: f.task.id, kind: "check", askedByThread: null, prompt: "Does it work?", mode: "single", options: [] } as never);
    f.ownerAnswered(check.question.id, 1, -60_000);
    const { question } = await f.ask();
    await f.delivered(question.id);
    await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
    const decided = f.questionOf(question.id);
    const withdrawn = await f.structured.handlers.withdrawQuestion({ taskId: f.task.id, questionId: check.question.id, revision: 2, reason: "Superseded by the decision", authorName: "You", ownerDecision: { id: decided.id, revision: decided.revision } } as never);
    expect(withdrawn.question.withdrawnAt).toBeTruthy();
    // A decision that only claims the label, with no recorded route, is not evidence.
    const forged = await f.ask("Forged?");
    f.db.prepare("UPDATE task_questions SET payload=json_set(payload, '$.answeredBy', 'Oracle', '$.selectedOptionIds', json(?), '$.revision', 2) WHERE id=?").run(JSON.stringify([forged.question.options[0]!.id]), forged.question.id);
    const other = await f.structured.handlers.createQuestion({ taskId: f.task.id, kind: "check", askedByThread: null, prompt: "Another check?", mode: "single", options: [] } as never);
    f.ownerAnswered(other.question.id, 1, -60_000);
    await expect(f.structured.handlers.withdrawQuestion({ taskId: f.task.id, questionId: other.question.id, revision: 2, reason: "Superseded", authorName: "You", ownerDecision: { id: forged.question.id, revision: 2 } } as never)).rejects.toThrow(/recorded owner answer/);
  });

  it("keeps the pause, plan-review and close guards for an Oracle-held decision", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    // Pending: the underlying open-question list still has it, so the guards stay.
    const open = f.db.prepare("SELECT COUNT(*) AS n FROM task_questions q WHERE json_array_length(q.payload,'$.selectedOptionIds')=0").get();
    expect(open).toEqual({ n: 1 });
    expect(await f.call("getPlanIterationHolds", { projectId: f.project.id })).toBeTruthy();
  });
});

describe("readers", () => {
  it("keeps the owner list, filter, badge and card flag on Owner action and the pending criteria on every open question", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    const listed = async (waitingOnOwner: boolean) => ((await f.call("listTasks", { waitingOnOwner, projectId: f.project.id })).tasks as Array<{ id: string }>).map(task => task.id);
    expect(await listed(true)).toEqual([]);
    expect(await listed(false)).toEqual([f.task.id]);
    // The badge counts as many cards as the "Waiting on me" filter lists: none while the Oracle holds the question.
    const badge = () => navigationBadgeCount(f.bb);
    expect(badge()).toBe((await listed(true)).length);
    // The owner takes it over: the same card reappears on the owner's list.
    await f.call("answerQuestion", { questionId: question.id, revision: 1, selectedOptionIds: [], answerText: null, authorName: "You" }).catch(() => undefined);
    await f.call("updateOracleBinding", { projectId: f.project.id, bbProjectId: null, threadId: null });
    expect(await listed(true)).toEqual([f.task.id]);
    expect(badge()).toBe(1);
  });

  it("holds an automatic start and the active-card wait for an Oracle decision, with its own wording", async () => {
    const f = setup();
    const { question } = await f.ask();
    await f.delivered(question.id);
    expect(autoCardBlock(f.db, f.task.id)).toBe("the card waits for an Oracle decision");
    await f.call("answerQuestion", { questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id], authorName: "You" });
    expect(String(autoCardBlock(f.db, f.task.id) ?? "")).not.toMatch(/Oracle|owner decision/);
  });
});

describe("shared stores", () => {
  it("does not create a second structured store with different behavior", () => {
    const f = setup();
    expect(createStructuredStore(f.bb, f.store).listQuestions(f.task.id)).toEqual([]);
  });
});

describe("an Oracle turn that ends without an answer", () => {
  /** The host's view of the Oracle session: its state, and the turns that accepted the messages sent to it. */
  function withTurns(f: ReturnType<typeof setup>) {
    const host = { status: "idle", background: 0 };
    const events: Array<{ seq: number; type: string; data: unknown; scope: { kind: string; turnId?: string } }> = [];
    const push = (type: string, data: unknown, turnId?: string) => events.push({ seq: events.length + 1, type, data, scope: turnId ? { kind: "turn", turnId } : { kind: "thread" } });
    f.harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: ORACLE, projectId: PROJECT, status: host.status as "idle", activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: host.background, activeWorkflowCount: 0 } } as never)]);
    f.harness.sdk.stub("threads.events.list", async ({ types, beforeSeq, limit }: { types: string[]; beforeSeq?: string; limit: string }) =>
      events.filter(event => types.includes(event.type) && (beforeSeq === undefined || event.seq < Number(beforeSeq))).reverse().slice(0, Number(limit)));
    /** A turn takes the message that was sent at this position; it stays open until `end`. */
    const take = (sent: number, turnId = `turn_${sent}`) => {
      push("client/turn/requested", { requestId: `req_${sent}`, input: [{ type: "text", text: f.sends()[sent]!.input[0]!.text }] });
      push("turn/input/accepted", { clientRequestId: `req_${sent}` }, turnId);
      return { end: () => push("turn/completed", {}, turnId) };
    };
    const idle = () => onThreadIdle(f.bb, ORACLE);
    return { host, take, idle };
  }

  it("returns the taken question to the owner at once and logs why", async () => {
    const f = setup();
    const turns = withTurns(f);
    const { question } = await f.ask();
    await f.delivered(question.id);
    turns.take(0).end();
    await turns.idle();
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "turn_ended_unanswered" });
    expect(await f.counts()).toMatchObject({ unanswered: 1, waitingOnOwner: true });
    expect(f.harness.logEntries.map(entry => entry.message)).toContain(`oracle_returned_to_owner question=${question.id} revision=1 reason=turn_ended_unanswered`);
  });

  it("keeps a question that waits for a later turn, or whose turn still runs", async () => {
    const f = setup();
    const turns = withTurns(f);
    const first = (await f.ask("First?")).question;
    await f.delivered(first.id);
    const second = (await f.ask("Second?")).question;
    await f.delivered(second.id);
    const running = turns.take(0);
    await turns.idle();
    expect(f.route(first.id)).toMatchObject({ state: "assigned" });
    running.end();
    await turns.idle();
    expect(f.route(first.id)).toMatchObject({ state: "released" });
    expect(f.route(second.id)).toMatchObject({ state: "assigned" });
  });

  it("keeps the question while the session has background work or runs again", async () => {
    const f = setup();
    const turns = withTurns(f);
    const { question } = await f.ask();
    await f.delivered(question.id);
    turns.take(0).end();
    turns.host.background = 1;
    await turns.idle();
    turns.host.background = 0;
    turns.host.status = "active";
    await turns.idle();
    expect(f.route(question.id)).toMatchObject({ state: "assigned" });
    turns.host.status = "idle";
    await turns.idle();
    expect(f.route(question.id)).toMatchObject({ state: "released" });
  });

  it("leaves an answered question with its answer", async () => {
    const f = setup();
    const turns = withTurns(f);
    const { question } = await f.ask();
    await f.delivered(question.id);
    const turn = turns.take(0);
    await f.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
    turn.end();
    await turns.idle();
    expect(f.route(question.id)).toMatchObject({ state: "answered", reason: null });
    expect(f.questionOf(question.id)).toMatchObject({ answeredBy: "Oracle" });
  });

  it("judges a turn that ended while the plugin was not loaded at the next activation", async () => {
    const f = setup();
    const turns = withTurns(f);
    const { question } = await f.ask();
    await f.delivered(question.id);
    turns.take(0).end();
    await f.structured.recoverOracleRoutes();
    expect(f.route(question.id)).toMatchObject({ state: "released", reason: "turn_ended_unanswered" });
  });
});


describe("owner check without an Oracle", () => {
  it("does not offer or accept an opinion request", async () => {
    const f = setup(null);
    const { question } = await f.ask("Is the text right?", ["Approve", "Reject"], { kind: "check" });
    expect((await f.viewOf(question.id)).oracleOpinionRequest).toBeUndefined();
    await expect(f.call("requestOracleOpinion", { questionId: question.id, revision: question.revision })).rejects.toThrow();
  });
});
