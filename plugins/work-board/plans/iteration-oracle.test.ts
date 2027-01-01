import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { decisionContext } from "../decision/context";
import { ORACLE_ANSWER_TOOL } from "../structured/oracle";
import { registerOracleAnswerTool } from "../structured/oracle-tool";
import type { PlanAuthor } from "../shared/contract";
import { drainIterationNotices } from "./iteration-limit";

const PROJECT = "proj_example";
const ORACLE = "thr_oracle";
const owner: PlanAuthor = { kind: "person", name: "You", threadId: null };
const agent: PlanAuthor = { kind: "agent", name: "Planner", threadId: "thr_example" };
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map(dispose => dispose())); });

type Hold = { id: string; question_id: string; cut_option_id: string; split_option_id: string; reduce_option_id: string | null; cancel_option_id: string | null; choice: string | null; terminal_outcome: string | null };

async function limited() {
  const sent: Array<{ threadId: string; text: string }> = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: {
    get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, status: "idle" }),
    send: async ({ threadId, input }) => { sent.push({ threadId, text: input[0]?.type === "text" ? input[0].text : "" }); return { delivery: "queued", queuedMessage: { id: "queued_example" } }; },
  } } });
  disposers.push(() => harness.dispose());
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const db = bb.storage.database();
  const project = store.tasks.createProject({ prefix: "EXA", name: "Example", color: "blue", linkedBbProjectId: PROJECT });
  store.tasks.updateProject(project.id, { planning: "optional" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Work" });
  db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id, mode) VALUES (?, ?, ?, 'autonomous')").run(project.id, PROJECT, ORACLE);
  registerOracleAnswerTool(bb, store);
  const tool = harness.inspection.registrations.agentTools.find(({ name }) => name === ORACLE_ANSWER_TOOL)!;
  const call = (method: string, input: unknown) => harness.callRpc(method, input) as Promise<any>;
  const write = (baseVersion: number, body: string) => call("saveTaskPlan", { taskId: task.id, op: "replace", baseVersion, author: agent, summary: "Plan", body, ...(baseVersion > 0 ? { editKind: "defect" } : {}) });
  await write(0, "Draft one");
  await write(1, "Draft two");
  await call("setTaskPlanState", { taskId: task.id, state: "approved", author: owner });
  await write(2, "Edit 2");
  expect(await write(3, "Refused")).toMatchObject({ ok: false, error: { code: "plan_iteration_limit" } });
  const hold = () => db.prepare<[string], Hold>("SELECT * FROM plan_iteration_holds WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(task.id)!;
  const route = () => db.prepare<[string], { state: string; delivery: string; revision: number }>("SELECT state, delivery, revision FROM oracle_routes WHERE question_id=?").get(hold().question_id);
  await vi.waitFor(() => expect(route()?.delivery).toBe("accepted"));
  const answer = (selectedOptionIds: string[], revision: number, context: { threadId?: string; projectId?: string } = { threadId: ORACLE, projectId: PROJECT }) =>
    tool.execute({ cardId: task.id, questionId: hold().question_id, revision, selectedOptionIds } as never, { ...context, signal: new AbortController().signal } as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const question = () => db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE id=?").get(hold().question_id)!.payload;
  const comments = () => db.prepare<[string], { author_name: string; body: string }>("SELECT author_name, body FROM comments WHERE task_id=? AND kind='system' ORDER BY id").all(task.id);
  const notices = () => db.prepare<[], { decision: string | null; decider: string }>("SELECT decision, decider FROM plan_iteration_notices ORDER BY rowid").all();
  return { bb, harness, store, db, project, task, tool, call, write, hold, route, answer, question, comments, notices, sent };
}

it("holds the plan for Oracle and applies an Allow exactly as the owner's Allow does", async () => {
  const f = await limited();
  // Pending: still a plan hold, but off the owner's list.
  expect(await f.call("questionCounts", { taskIds: [f.task.id] })).toMatchObject({ counts: [{ unanswered: 0, waitingOnOwner: false }] });
  expect(await f.write(3, "Still refused")).toMatchObject({ ok: false, error: { code: "plan_iteration_limit" } });
  const result = await f.answer([f.hold().cut_option_id], 1);
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.content[0]!.text)).toEqual({ questionId: f.hold().question_id, revision: 2 });
  expect(JSON.parse(f.question())).toMatchObject({ answeredBy: "Oracle", selectedOptionIds: [f.hold().cut_option_id] });
  expect(f.hold().choice).toBe("cut");
  const record = f.comments().at(-1)!;
  expect(record.author_name).toBe("Oracle");
  expect(record.body.endsWith(`\nAnswer source: oracle\nQuestion ID: ${f.hold().question_id}; revision: 2`)).toBe(true);
  expect(f.notices().at(-1)).toMatchObject({ decision: "cut", decider: "oracle" });
  expect(f.route()).toMatchObject({ state: "answered", revision: 2 });
  // The refused save can now be retried.
  expect(await f.write(3, "Allowed")).toMatchObject({ ok: true });
});

it("lets Oracle change its own non-terminal answer once, refuses a replay, and treats Reduce as terminal", async () => {
  const f = await limited();
  await f.answer([f.hold().cut_option_id], 1);
  expect((await f.answer([f.hold().cut_option_id], 2)).isError).toBe(true);
  const changed = await f.answer([f.hold().split_option_id], 2);
  expect(changed.isError).toBeUndefined();
  expect(f.hold().choice).toBe("split");
  expect(f.notices().at(-1)).toMatchObject({ decision: "split", decider: "oracle", });
  const reduced = await f.answer([f.hold().reduce_option_id!], 3);
  expect(reduced.isError).toBeUndefined();
  expect(f.hold().terminal_outcome).toBe("reduce");
  // The record of the terminal answer names Oracle; the card was already in its planning status, so no status move is written.
  expect(f.comments().some(entry => entry.author_name === "Oracle" && /cut the plan to the minimum/.test(entry.body))).toBe(true);
  // A terminal outcome is final: Oracle cannot change it.
  expect((await f.answer([f.hold().cut_option_id], 4)).isError).toBe(true);
  expect(f.hold().terminal_outcome).toBe("reduce");
});

it("requires one listed option and refuses another session, and the owner's identical choice is a takeover with no new effect", async () => {
  const f = await limited();
  expect((await f.answer([], 1)).isError).toBe(true);
  expect((await f.answer([f.hold().cut_option_id, f.hold().split_option_id], 1)).isError).toBe(true);
  expect((await f.answer(["unknown"], 1)).isError).toBe(true);
  expect((await f.answer([f.hold().cut_option_id], 1, { threadId: "thr_other", projectId: PROJECT })).isError).toBe(true);
  expect(f.hold().choice).toBeNull();
  await f.answer([f.hold().cut_option_id], 1);
  const noticesBefore = f.notices().length;
  await f.call("answerQuestion", { questionId: f.hold().question_id, revision: 2, selectedOptionIds: [f.hold().cut_option_id], authorName: "You" });
  expect(JSON.parse(f.question())).toMatchObject({ answeredBy: "Owner app", revision: 3 });
  expect(f.notices()).toHaveLength(noticesBefore);
  expect(f.hold().choice).toBe("cut");
  expect(f.route()).toMatchObject({ state: "released" });
  expect((await f.answer([f.hold().split_option_id], 3)).isError).toBe(true);
  // The takeover carries the question and revision marker, and the list resolves the exact saved revision to it, not to Oracle's comment.
  const listed = ((await f.call("listQuestions", { taskId: f.task.id })) as { questions: Array<{ id: string; revision: number; answerCommentId: string | null }> }).questions.find(entry => entry.id === f.hold().question_id)!;
  const takeover = f.db.prepare<[string], { id: string; author_name: string; body: string }>("SELECT id, author_name, body FROM comments WHERE id=?").get(listed.answerCommentId!)!;
  expect(listed.revision).toBe(3);
  expect(takeover.author_name).toBe("Owner app");
  expect(takeover.body.endsWith(`\nQuestion ID: ${f.hold().question_id}; revision: 3`)).toBe(true);
  expect(takeover.body).not.toMatch(/Answer source: oracle/);
  expect(decisionContext(f.bb, f.store, f.task.id).latestOwnerAnswer).toMatchObject({ questionId: f.hold().question_id, author: "Owner app", revision: 3 });
});

it("applies Oracle's Close answer through the native tool: cancellation, attribution and the closure notice survive the route's retirement", async () => {
  const f = await limited();
  const cancel = f.hold().cancel_option_id;
  expect(cancel).toBeTruthy();
  const result = await f.answer([cancel!], 1);
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.content[0]!.text)).toEqual({ questionId: f.hold().question_id, revision: 2 });
  expect(f.hold()).toMatchObject({ terminal_outcome: "cancel" });
  expect(f.store.tasks.getTask(f.task.id)!.status).toBe("canceled");
  expect(JSON.parse(f.question())).toMatchObject({ answeredBy: "Oracle", selectedOptionIds: [cancel], revision: 2 });
  // The closing move retired the route, but the answer's provenance was recorded first.
  expect(f.db.prepare("SELECT state, reason, answered_revision FROM oracle_routes WHERE question_id=?").get(f.hold().question_id)).toEqual({ state: "released", reason: "card_closed", answered_revision: 2 });
  expect(f.comments().some(entry => entry.author_name === "Oracle" && /Status changed to Canceled by Oracle \(do not do the card\)/.test(entry.body))).toBe(true);
  expect(f.comments().some(entry => entry.author_name === "Oracle" && /canceled\./.test(entry.body) && /Answer source: oracle/.test(entry.body))).toBe(true);
  expect(f.notices().at(-1)).toMatchObject({ decision: "cancel", decider: "oracle" });
  await drainIterationNotices(f.bb);
  expect(f.comments().some(entry => /Oracle canceled the card without execution|Oracle decided not to do the card/.test(entry.body))).toBe(true);
  // Terminal and closed: Oracle cannot undo it.
  expect((await f.answer([f.hold().cut_option_id], 2)).isError).toBe(true);
  expect(f.store.tasks.getTask(f.task.id)!.status).toBe("canceled");
});

it("writes the shared revision marker on a changed owner choice that replaces Oracle's answer", async () => {
  const f = await limited();
  expect((await f.answer([f.hold().split_option_id], 1)).isError).toBeUndefined();
  expect(f.hold().choice).toBe("split");
  // The owner changes Split to Allow: a different choice, no longer Oracle's.
  await f.call("answerQuestion", { questionId: f.hold().question_id, revision: 2, selectedOptionIds: [f.hold().cut_option_id], authorName: "You" });
  expect(f.hold().choice).toBe("cut");
  const listed = ((await f.call("listQuestions", { taskId: f.task.id })) as { questions: Array<{ id: string; revision: number; answeredBy: string; answerCommentId: string | null }> }).questions.find(entry => entry.id === f.hold().question_id)!;
  expect(listed).toMatchObject({ revision: 3, answeredBy: "Owner app" });
  const record = f.db.prepare<[string], { author_name: string; body: string }>("SELECT author_name, body FROM comments WHERE id=?").get(listed.answerCommentId!)!;
  expect(record.author_name).toBe("Owner app");
  expect(record.body.endsWith(`\nQuestion ID: ${f.hold().question_id}; revision: 3`)).toBe(true);
  expect(record.body).not.toMatch(/Answer source: oracle/);
  expect(decisionContext(f.bb, f.store, f.task.id).latestOwnerAnswer).toMatchObject({ questionId: f.hold().question_id, author: "Owner app", revision: 3 });
});

it("returns the limit question to the owner on cannot decide", async () => {
  const f = await limited();
  const result = await f.answer([], 1);
  expect(result.isError).toBe(true);
  const declined = await f.tool.execute({ cardId: f.task.id, questionId: f.hold().question_id, revision: 1, cannotDecide: true, answerText: "Need more context" } as never, { threadId: ORACLE, projectId: PROJECT, signal: new AbortController().signal } as never) as { content: Array<{ text: string }> };
  expect(JSON.parse(declined.content[0]!.text)).toMatchObject({ routing: "owner", revision: 1 });
  expect(await f.call("questionCounts", { taskIds: [f.task.id] })).toMatchObject({ counts: [{ unanswered: 1, waitingOnOwner: true }] });
});

it("preserves and delivers the explanation of an Oracle limit decision", async () => {
  const f = await limited();
  const choice = f.hold().cut_option_id;
  const result = await f.tool.execute({ cardId: f.task.id, questionId: f.hold().question_id, revision: 1, selectedOptionIds: [choice], answerText: "Keep the scope narrow." } as never, { threadId: ORACLE, projectId: PROJECT, signal: new AbortController().signal } as never) as { isError?: boolean };
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(f.question())).toMatchObject({ selectedOptionIds: [choice], answeredBy: "Oracle" });
  const listed = await f.call("listQuestions", { taskId: f.task.id });
  expect(listed.questions[0].opinion).toMatchObject({ selectedOptionIds: [choice], answerText: "Keep the scope narrow." });
  await drainIterationNotices(f.bb);
  await vi.waitFor(() => expect(f.sent.some(item => item.threadId === "thr_example" && item.text.includes("Keep the scope narrow."))).toBe(true));
});
