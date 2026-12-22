import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { captureProject, restoreProject } from "../archive/storage";
import { archiveTaskSchema } from "../archive/contract";
import { initializeTasksSchema } from "../db/schema";
import { iterationDecisionCopy, iterationQuestionCopy, refreshIterationQuestionCopy } from "./iteration-question-copy";
import { assertNotPlanApproval } from "../shared/questions";
import { drainIterationNotices } from "./iteration-limit";
import { decisionContext } from "../decision/context";
import type { PlanAuthor, TaskQuestion } from "../shared/contract";

const owner: PlanAuthor = { kind: "person", name: "You", threadId: null };
const agent: PlanAuthor = { kind: "agent", name: "Planner", threadId: "thr_example" };
const stripHydrated = ({ answerCommentId: _c, answerAttachments: _a, ...rest }: TaskQuestion & { answerCommentId?: unknown; answerAttachments?: unknown }) => rest;
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map(dispose => dispose())); });

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: {
    threads: {
      get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "idle" }),
      send: async () => ({ delivery: "queued", queuedMessage: { id: "queued_example" } }),
    },
  } });
  disposers.push(() => harness.dispose());
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const db = bb.storage.database();
  const project = store.tasks.createProject({ prefix: "EXA", name: "Example", color: "blue" });
  store.tasks.updateProject(project.id, { planning: "optional", planFreeze: "on" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Work" });
  const call = (method: string, input: unknown) => harness.callRpc(method, input) as Promise<any>;
  const write = (baseVersion: number, body: string, author = agent) =>
    call("saveTaskPlan", { taskId: task.id, op: "replace", baseVersion, author, summary: "Plan", body, ...(baseVersion > 0 ? { editKind: "defect" } : {}) });
  const approve = () => call("setTaskPlanState", { taskId: task.id, state: "approved", author: owner });
  const holds = () => call("getPlanIterationHolds", { projectId: project.id });
  const questions = async () => ((await call("listQuestions", { taskId: task.id })) as { questions: TaskQuestion[] }).questions;
  const noticeRows = () => db.prepare<[], { decision: string | null; state: string }>("SELECT decision,state FROM plan_iteration_notices ORDER BY rowid").all();
  const deliveryRows = () => db.prepare<[], { decision: string | null; destination: string; state: string }>(
    "SELECT n.decision,d.destination,d.state FROM plan_iteration_deliveries d JOIN plan_iteration_notices n ON n.notice_id=d.notice_id ORDER BY d.rowid").all();
  return { bb, harness, store, db, project, task, call, write, approve, holds, questions, noticeRows, deliveryRows };
}

async function exhaust(f: ReturnType<typeof setup>) {
  expect(await f.write(0, "Draft one")).toMatchObject({ ok: true });
  expect(await f.write(1, "Draft two")).toMatchObject({ ok: true });
  expect(await f.approve()).toMatchObject({ plan: { firstApprovedVersion: 2 } });
  for (const version of [2]) expect(await f.write(version, `Edit ${version}`)).toMatchObject({ ok: true, plan: { version: version + 1 } });
  const result = await f.write(3, "Refused");
  expect(result).toMatchObject({ ok: false, error: { code: "plan_iteration_limit" } });
  expect(result.error.message).toMatch(/3\/3.*wait for the owner/i);
}

it("keeps a legacy iteration answer without a revision audit in history only", async () => {
  const f = setup();
  await exhaust(f);
  const question = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0]!.id] });
  const answered = (await f.questions())[0]!;
  const audit = f.store.tasks.listComments(f.task.id).find(c => c.body.includes(`Question ID: ${answered.id}; revision: ${answered.revision}`))!;
  f.db.prepare("UPDATE comments SET body=? WHERE id=?").run(audit.body.split("\nQuestion ID:")[0], audit.id);
  expect(f.db.prepare("SELECT 1 FROM plan_iteration_notices WHERE question_revision=? AND decider='owner'").get(answered.revision)).toBeTruthy();
  expect(decisionContext(f.bb, f.store, f.task.id).latestOwnerAnswer).toBeNull();
  expect((await f.questions())[0]).toMatchObject({ id: answered.id, selectedOptionIds: answered.selectedOptionIds, answeredBy: answered.answeredBy });
});

it("sends the committed limit decision and each API and config refresh once to Oracle", async () => {
  const f = setup();
  f.db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?)").run(f.project.id, "proj_example", "thr_oracle");
  f.harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: "proj_example", status: "idle" }));
  const calls = () => (f.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>).filter(([input]) => input.threadId === "thr_oracle");
  await exhaust(f);
  await vi.waitFor(() => expect(calls()).toHaveLength(1));
  await f.call("updateProject", { projectId: f.project.id, ownerLanguage: "ru" });
  await f.call("config.set", { projectId: f.project.id, key: "ownerLanguage", value: "en" });
  await f.call("config.set", { projectId: f.project.id, key: "ownerLanguage", value: "en" });
  await vi.waitFor(() => expect(calls()).toHaveLength(3));
  expect(calls().map(([input]) => JSON.parse(input.input[0]!.text.split("\n").at(-1)!).revision)).toEqual([1, 2, 3]);
});

it("sends the owner state hold and plan-save refresh, but not a migration-only refresh", async () => {
  const f = setup();
  f.store.tasks.updateProject(f.project.id, { maxPlanIterations: 1 });
  f.db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?)").run(f.project.id, "proj_example", "thr_oracle");
  f.harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: "proj_example", status: "idle" }));
  const sent = () => (f.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>).filter(([input]) => input.threadId === "thr_oracle");
  await f.write(0, "First version");
  await f.call("setTaskPlanState", { taskId: f.task.id, state: "changes_requested", author: owner });
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  expect(await f.write(1, "Owner revision", owner)).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent().map(([input]) => JSON.parse(input.input[0]!.text.split("\n").at(-1)!).revision)).toEqual([1, 2]);
  f.store.tasks.updateProject(f.project.id, { ownerLanguage: "ru" });
  expect(refreshIterationQuestionCopy(f.db)).toContain(f.task.id);
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(sent()).toHaveLength(2);
});

it("holds an agent save with one durable decision and grants three more versions on Allow", async () => {
  const f = setup();
  await f.call("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
  await exhaust(f);
  expect(await f.holds()).toEqual({ holds: [{ taskId: f.task.id, used: 3, limit: 3 }] });
  await f.write(3, "Still refused");
  expect(await f.questions()).toHaveLength(1);
  const question = (await f.questions())[0]!;
  const input = { questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] };
  await expect(f.call("answerQuestion", { ...input, agentAnswer: true })).rejects.toThrow(/only the owner/i);
  vi.stubEnv("BB_THREAD_ID", "");
  try {
    expect(await f.harness.runCli(["question", "answer", f.task.key, "--question", question.id, "--revision", "1", "--answer", question.options[0]!.id]))
      .toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Only the owner app") });
  } finally { vi.unstubAllEnvs(); }
  await expect(f.harness.callRpc("answerQuestion", input, { experimental_caller: { kind: "plugin", pluginId: "example" } })).rejects.toThrow(/only the owner/i);
  expect(f.noticeRows()).toEqual([{ decision: null, state: "pending" }]);
  await drainIterationNotices(f.bb);
  expect(f.noticeRows()).toEqual([{ decision: null, state: "pending" }]);
  await f.call("answerQuestion", input);
  await f.call("answerQuestion", input);
  expect(await f.holds()).toEqual({ holds: [] });
  expect(f.store.tasks.listComments(f.task.id).filter(comment => comment.body.includes("allowed 3 more"))).toHaveLength(1);
  expect(f.noticeRows()).toHaveLength(1);
  expect(f.noticeRows()[0]!.decision).toBe("cut");
  // No lead is attached, so the lead's instruction goes to the manager; the planner whose save was refused hears about the retry apart from it.
  await vi.waitFor(() => expect(f.deliveryRows()).toEqual([
    { decision: "cut", destination: "thr_manager", state: "sent" }, { decision: "cut", destination: "thr_example", state: "sent" },
  ]));
  await drainIterationNotices(f.bb);
  const sends = f.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>;
  expect(sends.filter(([request]) => request.input.some(block => block.text.includes("work-board-plan-iteration:"))))
    .toMatchObject([[{ threadId: "thr_manager" }], [{ threadId: "thr_example" }]]);
  for (const version of [3, 4, 5]) expect(await f.write(version, `Narrowed edit ${version}`)).toMatchObject({ ok: true });
  expect(await f.write(6, "Beyond the grant")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(await f.questions()).toHaveLength(2);
  expect(captureProject(f.bb, f.store, f.project.id).records[0]!.questions).toEqual([]);
});

it("commits just one of two different choices against the same revision", async () => {
  const f = setup();
  await exhaust(f);
  const question = (await f.questions())[0]!;
  const results = await Promise.allSettled(question.options.map(option => f.call("answerQuestion", {
    questionId: question.id, revision: question.revision, selectedOptionIds: [option.id],
  })));
  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect((await f.questions())[0]!.revision).toBe(question.revision + 1);
  expect(f.noticeRows()).toHaveLength(1);
});

it("preserves the sweep-facing CLI fields and sends each change to the current manager", async () => {
  const f = setup();
  await f.call("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
  await exhaust(f);
  const original = (await f.questions())[0]!;
  const cut = original.options[0]!.id, split = original.options[1]!.id;
  const answer = (option: string, revision: number) => f.call("answerQuestion", {
    questionId: original.id, revision, selectedOptionIds: [option],
  });
  const list = async () => {
    const result = await f.harness.runCli(["question", "list", f.task.key, "--json"]);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout).questions[0] as TaskQuestion;
  };
  expect(await list()).toMatchObject({ revision: 1, selectedOptionIds: [], answeredBy: null, answerText: null, options: original.options });
  // Exercise several answers in the same millisecond.
  const instant = Date.parse(original.updatedAt);
  const clock = vi.spyOn(Date, "now").mockReturnValue(instant);
  const first = (await answer(cut, 1)).question as TaskQuestion;
  await drainIterationNotices(f.bb);
  expect(await f.write(3, "Use one granted version")).toMatchObject({ ok: true });
  const second = (await answer(split, 2)).question as TaskQuestion;
  await drainIterationNotices(f.bb);
  expect(await f.holds()).toEqual({ holds: [{ taskId: f.task.id, used: 4, limit: 3 }] });
  expect(await f.write(4, "Refused while splitting")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  await expect(answer(cut, 2)).rejects.toThrow(/changed; reload/);
  expect((await answer(split, 2)).commentId).toBeNull();
  clock.mockRestore();
  expect(f.deliveryRows()).toEqual([
    { decision: "cut", destination: "thr_manager", state: "sent" }, { decision: "cut", destination: "thr_example", state: "sent" },
    { decision: "split", destination: "thr_manager", state: "sent" }, { decision: "split", destination: "thr_example", state: "sent" },
  ]);
  await f.call("updateAttentionManager", { projectId: f.project.id, manager: "thr_successor" });
  const third = (await answer(cut, 3)).question as TaskQuestion;
  expect((await answer(cut, 3)).commentId).toBeNull();
  expect(await f.holds()).toEqual({ holds: [] });
  expect(await f.call("getPlanIterationDecision", { taskId: f.task.id })).toMatchObject({
    decision: { questionId: original.id, choice: "cut", used: 4, limit: 7, allowance: 7 },
  });
  for (const [prior, next] of [[original, first], [first, second], [second, third]] as const) {
    expect(next.answeredBy).toBe("Owner app");
    expect(Date.parse(next.updatedAt)).toBeGreaterThan(Date.parse(prior.updatedAt));
    expect(next.options).toEqual(original.options);
    expect(next.revision).toBe(prior.revision + 1);
  }
  expect(await list()).toMatchObject({
    id: original.id, options: original.options, selectedOptionIds: [cut], answerText: null,
    answeredBy: "Owner app", revision: 4, updatedAt: third.updatedAt,
  });
  expect(await list()).not.toHaveProperty("supersededBy");
  expect(await list()).not.toHaveProperty("withdrawnAt");
  expect(third.history.map(({ selectedOptionIds }) => selectedOptionIds)).toEqual([[], [cut], [split]]);
  await drainIterationNotices(f.bb);
  expect(f.noticeRows()).toEqual([{ decision: "cut", state: "superseded" }, { decision: "split", state: "superseded" }, { decision: "cut", state: "planned" }]);
  // The new manager and the planner hear the grant; the previous manager, which was told to split, hears that this was withdrawn.
  expect(f.deliveryRows().slice(4)).toEqual([
    { decision: "cut", destination: "thr_successor", state: "sent" }, { decision: "cut", destination: "thr_example", state: "sent" },
    { decision: "cut", destination: "thr_manager", state: "sent" },
  ]);
  await drainIterationNotices(f.bb);
  const sends = f.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>;
  const notices = sends.flatMap(([request]) => request.input.filter(block => block.text.includes("work-board-plan-iteration:"))
    .map(block => [request.threadId, block.text.match(/work-board-plan-iteration:([^ ]+)/)?.[1]]));
  expect(notices.map(([recipient]) => recipient)).toEqual([
    "thr_manager", "thr_example", "thr_manager", "thr_example", "thr_successor", "thr_example", "thr_manager"]);
  expect(new Set(notices.map(([, marker]) => marker)).size).toBe(7);
  const decisions = sends.filter(([request]) => request.input.some(block => block.text.includes("work-board-plan-iteration:")));
  const text = (index: number) => decisions[index]![0].input.map(block => block.text).join("\n");
  expect(text(2)).toMatch(/permission to add plan versions no longer applies/);
  expect(text(3)).toMatch(/permission to add plan versions no longer applies/);
  expect(text(3)).not.toMatch(/Split the card/);
  expect(text(4)).not.toMatch(/no longer applies/);
  expect(text(6)).toMatch(/instruction to split the card no longer applies/);
  expect(f.store.tasks.listComments(f.task.id).filter(comment => comment.authorName === "Owner app")).toHaveLength(3);
  for (const version of [4, 5, 6]) expect(await f.write(version, `Edit ${version}`)).toMatchObject({ ok: true });
  expect(await f.write(7, "Beyond the renewed grant")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(await f.questions()).toHaveLength(2);
  await expect(answer(split, third.revision)).rejects.toThrow(/changed; reload/);
});

it("retires an earlier decision that was never written and sends only the changed one, without a withdrawal", async () => {
  const f = setup();
  await f.call("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
  await exhaust(f);
  const old = (await f.questions())[0]!;
  let unreadable = true;
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if ((threadId === "thr_manager" || threadId === "thr_example") && unreadable) throw new Error("Temporary lookup failure");
    return makeThreadResponse({ id: threadId, status: "idle" });
  });
  const reply = (revision: number, option: number) => f.call("answerQuestion", {
    questionId: old.id, revision, selectedOptionIds: [old.options[option]!.id],
  });
  await reply(1, 0);
  await drainIterationNotices(f.bb);
  // The sessions could not be read, which proves nothing: the decision waits and no row exists yet.
  expect(f.noticeRows()).toEqual([{ decision: "cut", state: "routed" }]);
  expect(f.deliveryRows()).toEqual([]);
  unreadable = false;
  await reply(2, 1);
  await drainIterationNotices(f.bb);
  expect(f.noticeRows()).toEqual([{ decision: "cut", state: "superseded" }, { decision: "split", state: "planned" }]);
  const sendTexts = () => (f.harness.sdk.callsTo("threads.send") as Array<[{ input: Array<{ text: string }> }]>)
    .flatMap(([request]) => request.input.map(item => item.text)).filter(text => text.includes("work-board-plan-iteration:"));
  expect(sendTexts()).toEqual([expect.stringContaining("Split the card and close the original after linking the smaller cards.")]);
  expect(sendTexts().join("\n")).not.toMatch(/no longer applies|cut the scope|allowed/i);
});

it("grants the current project limit after Split while keeping the published option labels", async () => {
  const f = setup();
  await exhaust(f);
  const old = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: old.id, revision: 1, selectedOptionIds: [old.options[1]!.id] });
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: 4 });
  expect(await f.call("getPlanIterationDecision", { taskId: f.task.id })).toMatchObject({
    decision: { additionalVersions: 4, choice: "split", held: false },
  });
  const result = await f.call("answerQuestion", { questionId: old.id, revision: 2, selectedOptionIds: [old.options[0]!.id] });
  expect(result.question.options).toEqual(old.options);
  expect(await f.call("getPlanIterationDecision", { taskId: f.task.id })).toMatchObject({
    decision: { used: 3, allowance: 7 },
  });
});

it("keeps a legacy direct grant and its withdrawn question in CLI history", async () => {
  const f = setup();
  await exhaust(f);
  const old = (await f.questions())[0]!;
  const withdrawnAt = new Date().toISOString();
  f.db.prepare("UPDATE plan_iteration_holds SET choice='grant',allowance=5 WHERE question_id=?").run(old.id);
  f.db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify({
    ...stripHydrated(old), revision: 2, withdrawnAt, withdrawnBy: "Owner app", withdrawReason: "Direct grant before upgrade.",
  }), old.id);
  expect(await f.call("getPlanIterationDecision", { taskId: f.task.id })).toMatchObject({ decision: { choice: "grant", allowance: 5 } });
  expect(await f.write(3, "Use the old grant")).toMatchObject({ ok: true });
  await expect(f.call("answerQuestion", { questionId: old.id, revision: 2, selectedOptionIds: [old.options[0]!.id] })).rejects.toThrow(/changed; reload/);
  const result = await f.harness.runCli(["question", "list", f.task.key, "--json"]);
  expect(JSON.parse(result.stdout).questions[0]).toMatchObject({ id: old.id, withdrawnAt, revision: 2, answeredBy: null, answerText: null, selectedOptionIds: [] });
  await expect(f.call("allowPlanVersions", {})).rejects.toThrow();
});

it("opens a new decision when a raised limit is used after Split and does not obstruct cancellation", async () => {
  const f = setup();
  await exhaust(f);
  const old = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: old.id, revision: 1, selectedOptionIds: [old.options[1]!.id] });
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: 4 });
  expect(await f.write(3, "Use the higher limit")).toMatchObject({ ok: true });
  expect(await f.write(4, "Held at the new limit")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(await f.questions()).toHaveLength(2);
  expect(f.noticeRows()).toHaveLength(2);
  await f.call("updateTask", { taskId: f.task.id, status: "canceled", agentThreadId: agent.threadId });
  expect(f.store.tasks.getTask(f.task.id)?.status).toBe("canceled");
  expect(await f.holds()).toEqual({ holds: [] });
});

it.each(["close", "archive", "move", "disable limit"] as const)("keeps past decisions read-only after %s", async (action) => {
  const f = setup();
  await exhaust(f);
  const old = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: old.id, revision: 1, selectedOptionIds: [old.options[0]!.id] });
  const taskId = f.task.id;
  if (action === "close" || action === "archive") await f.call("updateTask", { taskId, status: "canceled" });
  if (action === "archive") await f.call("archiveTask", { taskId, archived: true });
  if (action === "move") {
    const target = f.store.tasks.createProject({ prefix: "DST", name: "Destination", color: "blue" });
    f.store.tasks.updateProject(target.id, { planning: "optional", planFreeze: "on" });
    await f.call("moveTaskToProject", { taskId, projectId: target.id });
  }
  if (action === "disable limit") await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: null });
  expect(await f.call("getPlanIterationDecision", { taskId })).toMatchObject({ decision: null });
  await expect(f.call("answerQuestion", { questionId: old.id, revision: 2, selectedOptionIds: [old.options[1]!.id] }))
    .rejects.toThrow(/changed; reload/);
});

it("settles a decision answered before the routed delivery on its legacy route, then withdraws it from the thread it reached", async () => {
  const f = setup();
  await f.call("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
  await exhaust(f);
  const question = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
  await vi.waitFor(() => expect(f.deliveryRows().map(row => row.state)).toEqual(["sent", "sent"]));
  // What an upgraded database holds: a decided row of the old table whose outcome is still unknown and went to another manager.
  f.db.exec("DELETE FROM plan_iteration_deliveries");
  f.db.prepare(`UPDATE plan_iteration_notices SET state='unknown', attempts=1, recipient='thr_previous',
    attempted_at=?, next_at='9999-12-31T00:00:00.000Z', cursor='{}', last_error='unconfirmed'`).run(new Date().toISOString());
  const legacy = f.db.prepare("SELECT * FROM plan_iteration_notices").all();
  const sent = () => (f.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>)
    .flatMap(([request]) => request.input.filter(block => block.text.includes("work-board-plan-iteration:")).map(block => [request.threadId, block.text] as const));
  const before = sent().length;
  await f.call("answerQuestion", { questionId: question.id, revision: 2, selectedOptionIds: [question.options[1]!.id] });
  await drainIterationNotices(f.bb);
  // The new answer waits for the old row to settle: it keeps its identity, state and recipient.
  expect(f.db.prepare<[], { state: string; recipient: string }>("SELECT state,recipient FROM plan_iteration_notices ORDER BY rowid").all()[0]).toEqual({ state: "unknown", recipient: "thr_previous" });
  expect(legacy).toHaveLength(1);
  expect(f.noticeRows().map(({ state }) => state)).toEqual(["unknown", "routed"]);
  expect(sent()).toHaveLength(before);
  f.db.prepare("UPDATE plan_iteration_notices SET state='sent' WHERE decision='cut'").run();
  await drainIterationNotices(f.bb);
  expect(f.deliveryRows()).toEqual([
    { decision: "split", destination: "thr_manager", state: "sent" }, { decision: "split", destination: "thr_previous", state: "sent" },
  ]);
  const texts = Object.fromEntries(sent().slice(before));
  expect(texts.thr_manager).toMatch(/Split the card and close the original/);
  expect(texts.thr_previous).toMatch(/permission to add plan versions no longer applies/);
  expect(texts.thr_previous).not.toMatch(/Split the card/);
});

it("migrates freeze-on projects without a cap and freeze-off projects with a stored three", () => {
  const f = setup();
  const off = f.store.tasks.createProject({ prefix: "OFF", name: "Other", color: "blue" });
  f.db.exec("DROP TABLE plan_iteration_notices; DROP TABLE plan_iteration_holds; ALTER TABLE projects DROP COLUMN overview; ALTER TABLE projects DROP COLUMN max_plan_iterations;");
  f.db.prepare("DELETE FROM schema_version WHERE version IN (?,?)").run(115, 118);
  initializeTasksSchema(f.db);
  expect(f.store.tasks.getProject(f.project.id)).toMatchObject({ planFreeze: "on", overview: "on", maxPlanIterations: null });
  expect(f.store.tasks.getProject(off.id)).toMatchObject({ planFreeze: "off", overview: "off", maxPlanIterations: 3 });
});

it.each(["en", "ru"] as const)("shows real used and limit counts, explains both choices and passes the approval guard in %s", async (language) => {
  const f = setup();
  const projectId = f.project.id;
  await f.call("config.set", { projectId, key: "ownerLanguage", value: language });
  await f.call("updateProject", { projectId, maxPlanIterations: 7 });
  expect(await f.write(0, "Draft one")).toMatchObject({ ok: true });
  expect(await f.write(1, "Draft two")).toMatchObject({ ok: true });
  expect(await f.approve()).toMatchObject({ plan: { firstApprovedVersion: 2 } });
  for (const version of [2, 3, 4, 5, 6]) expect(await f.write(version, `Edit ${version}`)).toMatchObject({ ok: true });
  await f.call("updateProject", { projectId, maxPlanIterations: 3 });
  expect(await f.write(7, "Over the lowered limit")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  const question = (await f.questions())[0]!;
  expect(question.prompt).toContain(language === "ru" ? "использовано 7 из 3" : "7 of 3 revisions used");
  expect(question.options[0]?.label).toMatch(language === "ru" ? /^Разрешить ещё 3 правки плана: пауза снимется$/ : /^Allow 3 more plan revisions: lift the hold$/);
  expect(question.prompt).toContain(language === "ru" ? "Разрешить дополнительные правки плана или разбить карточку?" : "Allow additional plan revisions or split the card?");
  expect(question.prompt).not.toMatch(/крупно|too large|Сократить|Cut the scope/);
  expect(question.options[1]?.label).toMatch(language === "ru" ? /при исчерпанном пределе.*на паузе.*менеджер/ : /if the revision limit has been reached.*manager/);
  expect(() => assertNotPlanApproval(question.prompt, question.options.map(({ label }) => label), f.task.key, true)).not.toThrow();
  await f.call("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0]!.id] });
  expect(await f.holds()).toEqual({ holds: [] });
  expect(f.store.tasks.listComments(f.task.id).some(({ body }) =>
    body.includes(language === "ru" ? "разрешено внести ещё 3 правки" : "allowed 3 more plan versions"))).toBe(true);
});

it("refreshes the same pending question on language, limit and plan changes and keeps the recorded answer stable", async () => {
  const f = setup();
  await exhaust(f);
  const old = (await f.questions())[0]!;
  const holdState = async () => ({
    holds: await f.holds(),
    decision: await f.call("getPlanIterationDecision", { taskId: f.task.id }),
  });
  const oldHolds = await holdState();
  const oldNotices = f.noticeRows();
  const projectId = f.project.id;
  expect(await f.call("config.get", { projectId, key: "ownerLanguage" })).toEqual({ projectId, values: { ownerLanguage: "en" } });
  await expect(f.call("config.set", { projectId, key: "ownerLanguage", value: "uk" })).rejects.toThrow();
  expect(await f.call("config.set", { projectId, key: "ownerLanguage", value: "ru" })).toEqual({ projectId, key: "ownerLanguage", value: "ru" });
  const translated = (await f.questions())[0]!;
  expect(translated).toMatchObject({ id: old.id, revision: old.revision + 1, prompt: expect.stringContaining("3 из 3") });
  expect(translated.options.map(({ id }) => id)).toEqual(old.options.map(({ id }) => id));
  expect(await holdState()).toEqual(oldHolds);
  expect(f.noticeRows()).toEqual(oldNotices);
  expect(f.harness.realtimeSignals).toContainEqual(expect.objectContaining({ channel: "tasks:changed", payload: { projectId, taskId: f.task.id } }));
  await f.call("config.set", { projectId, key: "ownerLanguage", value: "ru" });
  expect(await f.questions()).toEqual([translated]);
  await expect(f.call("updateQuestion", { questionId: translated.id, revision: translated.revision, prompt: "Change the system question?", mode: "single", options: translated.options }))
    .rejects.toThrow(/cannot be edited/);
  const answer = { questionId: old.id, revision: old.revision, selectedOptionIds: [old.options[1]!.id] };
  await expect(f.call("answerQuestion", answer)).rejects.toThrow(/changed; reload/);
  await f.call("updateProject", { projectId, maxPlanIterations: 2 });
  expect((await f.questions())[0]!.prompt).toContain("3 из 2");
  await f.write(3, "Owner edit", owner);
  const current = (await f.questions())[0]!;
  expect(current.prompt).toContain("4 из 2");
  await f.call("answerQuestion", { ...answer, revision: current.revision });
  expect(await f.holds()).toEqual({ holds: [{ taskId: f.task.id, used: 4, limit: 2 }] });
  expect(f.store.tasks.listComments(f.task.id).some(({ body }) => body.startsWith("Предел правок: разбить карточку.\nQuestion ID: "))).toBe(true);
  const answered = await f.questions();
  await f.call("config.set", { projectId, key: "ownerLanguage", value: "en" });
  expect(await f.questions()).toEqual(answered);
});

it("upgrades the pending question in a pre-language database once", async () => {
  const f = setup();
  await exhaust(f);
  const original = (await f.questions())[0]!;
  const legacy = { ...stripHydrated(original), prompt: "The plan iteration limit was reached. Cut the scope or split the card?",
    options: original.options.slice(0, 2).map(({ id }, index) => ({ id, label: index === 0 ? "Cut scope" : "Split card" })) };
  f.db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify(legacy), legacy.id);
  f.db.prepare("UPDATE plan_iteration_holds SET reduce_option_id=NULL,cancel_option_id=NULL WHERE question_id=?").run(legacy.id);
  f.db.exec("ALTER TABLE projects DROP COLUMN owner_language");
  f.db.prepare("DELETE FROM schema_version WHERE version=?").run(117);
  const holds = f.db.prepare("SELECT * FROM plan_iteration_holds").all();
  initializeTasksSchema(f.db);
  const upgraded = (await f.questions())[0]!;
  expect(upgraded).toMatchObject({ id: legacy.id, revision: legacy.revision + 1, prompt: expect.stringContaining("3 of 3") });
  expect(upgraded.options.map(({ id }) => id)).toEqual(legacy.options.map(({ id }) => id));
  expect(f.db.prepare("SELECT * FROM plan_iteration_holds").all()).toEqual(holds);
  initializeTasksSchema(f.db);
  expect(await f.questions()).toEqual([upgraded]);
});

it("reads and writes ownerLanguage via the CLI and keeps the local preference out of archive restore", async () => {
  const f = setup();
  const before = captureProject(f.bb, f.store, f.project.id);
  expect(await f.harness.runCli(["config", "get", "ownerLanguage", "--project", "EXA"]))
    .toMatchObject({ exitCode: 0, stdout: expect.stringContaining("ownerLanguage=en") });
  expect(await f.harness.runCli(["config", "set", "ownerLanguage", "ru", "--project", "EXA"]))
    .toMatchObject({ exitCode: 0 });
  expect(f.store.tasks.getProject(f.project.id)?.ownerLanguage).toBe("ru");
  expect(captureProject(f.bb, f.store, f.project.id)).toEqual(before);
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  disposers.push(() => harness.dispose());
  const target = createStore(bb);
  const archive = { manifest: before.manifest, records: before.records.map((record) => archiveTaskSchema.parse(record)) };
  restoreProject(bb, target, archive, new Map(), false);
  expect(target.tasks.getProject(f.project.id)?.ownerLanguage).toBe("en");
  target.tasks.updateProject(f.project.id, { ownerLanguage: "ru" });
  restoreProject(bb, target, archive, new Map(), true);
  expect(target.tasks.getProject(f.project.id)?.ownerLanguage).toBe("ru");
});

it.each([[1, "правку", "revision"], [2, "правки", "revisions"], [5, "правок", "revisions"], [21, "правку", "revisions"]] as const)(
  "inflects the option label for %i additional revisions", (ceiling, russian, english) => {
    const input = { key: "EXA-1", used: ceiling, ceiling, limit: ceiling, cutId: "cut", splitId: "split" };
    expect(iterationQuestionCopy({ ...input, language: "ru" }).options[0]!.label).toContain(`ещё ${ceiling} ${russian}`);
    expect(iterationQuestionCopy({ ...input, language: "en" }).options[0]!.label).toContain(`Allow ${ceiling} more plan ${english}`);
  },
);

it.each(["ru", "en"] as const)("describes the grant, keeps the option ids and passes the approval guard in %s with and without a card limit", (language) => {
  for (const [ceiling, limit] of [[3, 3], [1, 4], [5, 5], [21, 24]] as const) {
    const copy = iterationQuestionCopy({ language, key: "EXA-1", used: limit, ceiling, limit, cutId: "cut-id", splitId: "split-id" });
    expect(copy.options.map(({ id }) => id)).toEqual(["cut-id", "split-id"]);
    if (limit !== ceiling) expect(copy.prompt).toContain(language === "ru" ? `Текущий предел карточки — ${limit}.` : `current limit is ${limit}.`);
    expect(copy.options[0]!.label).toMatch(language === "ru" ? /^Разрешить ещё \d+ (правку|правки|правок) плана: пауза снимется$/ : /^Allow \d+ more plan revisions?: lift the hold$/);
    expect(`${copy.prompt}\n${copy.options.map(({ label }) => label).join("\n")}`).not.toMatch(/крупно|too large|Сократить|сузить|Cut the scope|narrow/i);
    expect(copy.options[1]!.label).toMatch(language === "ru" ? /^Разбить карточку/ : /^Split the card/);
  }
  const comment = iterationDecisionCopy(language, "cut", 3, 6);
  expect(comment).toBe(language === "ru" ? "Предел правок: разрешено внести ещё 3 правки (до 6 с первой версии)."
    : "Plan iteration limit: allowed 3 more plan versions (up to 6 since the first version).");
  expect(iterationDecisionCopy(language, "split", 3, null)).toBe(language === "ru" ? "Предел правок: разбить карточку." : "Plan iteration limit: split the card.");
});

it.each([false, true])("counts from v1 with approval=%s and leaves human writes unrestricted", async approved => {
  const f = setup();
  expect(await f.write(0, "One")).toMatchObject({ ok: true });
  if (approved) await f.approve();
  expect(await f.write(1, "Two")).toMatchObject({ ok: true });
  expect(await f.write(2, "Three")).toMatchObject({ ok: true });
  expect(await f.write(3, "Four")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  const waiting = await f.call("listTasks", { projectId: f.project.id, waitingOnOwner: true });
  expect(waiting.tasks.map((t: { id: string }) => t.id)).toContain(f.task.id);
  expect(await f.write(3, "Human four", owner)).toMatchObject({ ok: true });
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: null });
  expect(await f.write(4, "Five")).toMatchObject({ ok: true });
});

it("reduces once after a grant, tells the lead, and opens a fresh limit without reduction", async () => {
  const f = setup();
  await f.call("updateProject", { projectId: f.project.id, ownerLanguage: "ru" });
  f.db.prepare("INSERT INTO task_threads (id, task_id, thread_id, preset_name, title, live_status, role, historical_lead, attached_at, updated_at) VALUES ('link_example', ?, ?, 'test', 'Lead', 'idle', 'lead', 0, ?, ?)").run(f.task.id, "thr_lead", new Date().toISOString(), new Date().toISOString());
  await f.write(0, "One"); await f.write(1, "Two"); await f.write(2, "Three"); await f.write(3, "Refused");
  const q = (await f.questions())[0]!;
  expect(q.options.map(o => o.label)).toEqual(expect.arrayContaining(["Режем: оставить минимум", "Не делаем: закрыть карточку"]));
  await f.call("answerQuestion", { questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[0]!.id] });
  await f.write(3, "Granted version");
  const grant = (await f.questions())[0]!;
  const reduce = grant.options[2]!.id;
  const answer = { questionId: q.id, revision: grant.revision, selectedOptionIds: [reduce] };
  await f.call("answerQuestion", answer);
  expect((await f.call("answerQuestion", answer)).commentId).toBeNull();
  await expect(f.call("answerQuestion", { ...answer, revision: grant.revision + 1, selectedOptionIds: [q.options[1]!.id] })).rejects.toThrow(/already been applied/);
  await vi.waitFor(() => expect(f.harness.sdk.callsTo("threads.send").some(([arg]: any) => arg.threadId === "thr_lead" && JSON.stringify(arg.input).includes("reduce the plan to the minimum"))).toBe(true));
  for (const version of [4, 5, 6]) expect(await f.write(version, `New ${version}`)).toMatchObject({ ok: true });
  expect(await f.write(7, "Held again")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  const next = (await f.questions())[1]!;
  expect(next.options.map(o => o.label)).not.toContain("Режем: оставить минимум");
});

it("cancels using the project role and refuses an answer after that role is removed", async () => {
  const f = setup();
  await f.write(0, "One"); await f.write(1, "Two"); await f.write(2, "Three"); await f.write(3, "Refused");
  const q = (await f.questions())[0]!;
  const closed = vi.spyOn(f.store.closures, "onClosed");
  const answer = { questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[3]!.id] };
  await f.call("updateProject", { projectId: f.project.id, workflowPolicy: { canceledStatus: null } });
  await expect(f.call("answerQuestion", answer)).rejects.toThrow(/canceled status is no longer configured/);
  await f.call("updateProject", { projectId: f.project.id, workflowPolicy: { canceledStatus: "canceled" } });
  await f.call("answerQuestion", answer);
  expect(f.store.tasks.getTask(f.task.id)?.status).toBe("canceled");
  expect(closed).toHaveBeenCalled();
  expect(f.store.tasks.listComments(f.task.id).some(c => c.body.includes("do not do the card"))).toBe(true);
  expect((await f.call("answerQuestion", answer)).commentId).toBeNull();
});


it("keeps the card's status when planning is unavailable and omits cancel when no canceled role exists", async () => {
  const f = setup();
  await f.call("updateProject", { projectId: f.project.id, workflowPolicy: { planningStatus: null, canceledStatus: null } });
  const before = f.store.tasks.getTask(f.task.id)!.status;
  await f.write(0, "One"); await f.write(1, "Two"); await f.write(2, "Three"); await f.write(3, "Held");
  const q = (await f.questions())[0]!;
  expect(q.options).toHaveLength(3);
  await f.call("answerQuestion", { questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[2]!.id] });
  expect(f.store.tasks.getTask(f.task.id)!.status).toBe(before);
  expect(await f.holds()).toEqual({ holds: [] });
});


it("opens a question on the next write when an existing draft is already over the cap", async () => {
  const f = setup();
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: null });
  for (const version of [0, 1, 2, 3]) expect(await f.write(version, `Draft ${version}`)).toMatchObject({ ok: true });
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: 3 });
  expect(await f.questions()).toHaveLength(0);
  expect(await f.write(4, "Held")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(await f.questions()).toHaveLength(1);
});

it("opens a fresh decision after canceling and reopening a capped card", async () => {
  const f = setup();
  await f.write(0, "One"); await f.write(1, "Two"); await f.write(2, "Three"); await f.write(3, "Held");
  const first = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: first.id, revision: first.revision, selectedOptionIds: [first.options[3]!.id] });
  await f.call("updateTask", { taskId: f.task.id, status: "backlog" });
  expect(await f.write(3, "Retry")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  const questions = await f.questions();
  expect(questions).toHaveLength(2);
  expect(questions[1]!.id).not.toBe(first.id);
  expect((await f.holds()).holds).toHaveLength(1);
});


it.each([false, true])("clears the swept owner pause on Cut before another sweep (planning missing=%s)", async missing => {
  const f = setup();
  if (missing) await f.call("updateProject", { projectId: f.project.id, workflowPolicy: { planningStatus: null } });
  await f.call("updateTask", { taskId: f.task.id, status: "in_progress" });
  await f.write(0, "One"); await f.write(1, "Two"); await f.write(2, "Three"); await f.write(3, "Held");
  const { setPauseMode } = await import("../pause/store");
  const { sweepPauseSignals } = await import("../pause/signals");
  setPauseMode(f.db, f.project.id, "on");
  await sweepPauseSignals(f.bb);
  expect((await f.call("listPauses", { taskId: f.task.id })).pauses).toEqual(expect.arrayContaining([expect.objectContaining({ signal: "owner_question" })]));
  expect(f.db.prepare<[string], { applied: number }>("SELECT applied FROM task_pauses WHERE task_id=? AND signal='owner_question'").get(f.task.id)?.applied).toBe(1);
  const q = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[2]!.id] });
  expect((await f.call("listPauses", { taskId: f.task.id })).pauses.filter((p: {signal: string}) => p.signal === "owner_question")).toHaveLength(0);
  if (missing) expect(f.store.tasks.getTask(f.task.id)!.status).toBe("in_progress");
});


it("retains the owner pause on Cut while another question is unanswered", async () => {
  const f = setup();
  await f.call("updateProject", { projectId: f.project.id, workflowPolicy: { planningStatus: null } });
  await f.call("updateTask", { taskId: f.task.id, status: "in_progress" });
  await f.write(0, "One"); await f.write(1, "Two"); await f.write(2, "Three"); await f.write(3, "Held");
  const q = (await f.questions())[0]!;
  await f.call("createQuestion", { taskId: f.task.id, kind: "decision", prompt: "Choose a color?", mode: "single", options: [{ label: "Blue" }, { label: "Red" }] });
  const { setPauseMode } = await import("../pause/store");
  const { sweepPauseSignals } = await import("../pause/signals");
  setPauseMode(f.db, f.project.id, "on"); await sweepPauseSignals(f.bb);
  await f.call("answerQuestion", { questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[2]!.id] });
  expect((await f.call("listPauses", { taskId: f.task.id })).pauses).toEqual(expect.arrayContaining([expect.objectContaining({ signal: "owner_question" })]));
});

it("keeps the Cut pause when resuming requires an occupied project slot", async () => {
  const f = setup();
  await f.call("updateProject", { projectId: f.project.id, workflowPolicy: { planningStatus: null } });
  await f.call("updateTask", { taskId: f.task.id, status: "in_progress" });
  f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_paused", presetName: "Attached", title: "Lead", liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(f.task.id);
  await f.write(0, "One"); await f.write(1, "Two"); await f.write(2, "Three"); await f.write(3, "Held");
  const { setPauseMode } = await import("../pause/store");
  const { sweepPauseSignals } = await import("../pause/signals");
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => ({ ...makeThreadResponse({ id, status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } })));
  setPauseMode(f.db, f.project.id, "on"); await sweepPauseSignals(f.bb);
  expect((await f.call("listPauses", { taskId: f.task.id })).pauses).toEqual(expect.arrayContaining([expect.objectContaining({ signal: "owner_question" })]));
  const holder = f.store.tasks.createTask({ projectId: f.project.id, title: "Holder", status: "in_progress" });
  f.store.tasks.upsertTaskThread({ taskId: holder.id, threadId: "thr_holder", presetName: "Attached", title: "Lead", liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(holder.id);
  f.db.prepare("INSERT INTO project_active_card_limits(project_id,card_limit,revision,updated_at) VALUES (?,1,1,?)").run(f.project.id, new Date().toISOString());
  const { computeOccupancy } = await import("../active-limit/occupancy");
  expect(computeOccupancy(f.db, f.project.id).holders.map(h => h.taskId)).toContain(holder.id);
  const q = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[2]!.id] });
  expect((await f.call("listPauses", { taskId: f.task.id })).pauses).toEqual(expect.arrayContaining([expect.objectContaining({ signal: "owner_question" })]));
});

it.each(["pending", "inactive", "split", "grant"] as const)("retires legacy %s without creating a question during migration", async state => {
  const f = setup();
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: null, ownerLanguage: "ru" });
  await f.write(0, "One"); await f.write(1, "Two"); await f.approve();
  for (const v of [2, 3, 4]) await f.write(v, `Edit ${v}`);
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: 3 });
  await f.write(5, "Held");
  const q = (await f.questions())[0]!;
  if (state === "split" || state === "grant") await f.call("answerQuestion", { questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[state === "split" ? 1 : 0]!.id] });
  let stored = JSON.parse(f.db.prepare<[string], {payload: string}>("SELECT payload FROM task_questions WHERE id=?").get(q.id)!.payload);
  stored.options = stored.options.slice(0, 2);
  f.db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify(stored), q.id);
  f.db.prepare("UPDATE plan_iteration_holds SET reduce_option_id=NULL,cancel_option_id=NULL,legacy_dormant=? WHERE question_id=?").run(state === "inactive" ? 1 : 0,q.id);
  if (state === "inactive") { await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: 4 }); stored = JSON.parse(f.db.prepare<[string], {payload: string}>("SELECT payload FROM task_questions WHERE id=?").get(q.id)!.payload); }
  if (state === "pending") { const { startSignalPause } = await import("../pause/store"); f.db.transaction(() => startSignalPause(f.db, f.task.id, "owner_question", "system", "waiting", true))(); }
  f.db.exec("DROP TABLE plan_iteration_retirements; ALTER TABLE plan_iteration_holds DROP COLUMN retired");
  f.db.prepare("DELETE FROM schema_version WHERE version=?").run(123);
  initializeTasksSchema(f.db);
  const migrated = JSON.parse(f.db.prepare<[string], {payload: string}>("SELECT payload FROM task_questions WHERE id=?").get(q.id)!.payload);
  expect(f.db.prepare("SELECT retired FROM plan_iteration_holds WHERE question_id=?").get(q.id)).toEqual({retired: 1});
  if (state === "pending" || state === "inactive") {
    expect(f.db.prepare("SELECT state FROM plan_iteration_notices WHERE hold_id=(SELECT id FROM plan_iteration_holds WHERE question_id=?)").get(q.id)).toEqual({ state: "canceled" });
    expect(migrated).toMatchObject({ withdrawnBy: "Work Board", revision: stored.revision + 1, withdrawReason: "Правило подсчёта версий плана изменилось." });
    expect(migrated.history).toHaveLength(stored.history.length + 1);
  } else expect(migrated).toEqual(stored);
  expect(f.db.prepare("SELECT count(*) AS n FROM task_questions WHERE task_id=?").get(f.task.id)).toEqual({ n: 1 });
  expect((await f.holds()).holds).toEqual([]);
  await expect(f.call("answerQuestion", { questionId: q.id, revision: migrated.revision, selectedOptionIds: [q.options[0]!.id] })).rejects.toThrow(/retired/);
  const { createStructuredStore } = await import("../structured/store");
  createStructuredStore(f.bb, f.store).reconcileRetirements();
  if (state === "pending") expect((await f.call("listPauses", { taskId: f.task.id })).pauses).toHaveLength(0);
  expect(f.db.prepare("SELECT count(*) AS n FROM plan_iteration_retirements").get()).toEqual({ n: 0 });
  expect(await f.write(5, "Next held")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  const questions = await f.questions();
  expect(questions).toHaveLength(2);
  expect(questions[1]!.options).toHaveLength(4);
});

it.each(["feedback", "state"] as const)("opens a hold through owner %s and waits until Allow", async (path) => {
  const f = setup();
  f.store.tasks.updateProject(f.project.id, { maxPlanIterations: 1 });
  expect(await f.write(0, "First version")).toMatchObject({ ok: true });
  expect(await f.questions()).toHaveLength(0);
  if (path === "feedback") {
    await f.call("createPlanNote", { taskId: f.task.id, kind: "general", body: "Clarify." });
    expect(await f.call("sendPlanFeedback", { taskId: f.task.id, author: owner })).toMatchObject({ ok: true });
  } else {
    expect(await f.call("setTaskPlanState", { taskId: f.task.id, state: "changes_requested", author: owner })).toMatchObject({ ok: true });
  }
  const question = (await f.questions())[0]!;
  expect(question).toBeDefined();
  const messages = f.harness.sdk.callsTo("threads.send") as Array<[{ input: Array<{ text: string }> }]>;
  expect(messages.flatMap(([request]) => request.input.map(item => item.text)).join("\n")).toContain("Wait for the owner's decision");
  expect(await f.write(1, "Blocked")).toMatchObject({ error: { code: "plan_iteration_limit", message: expect.stringContaining("Wait for the owner's decision") } });
  expect((await f.questions()).map(q => q.id)).toEqual([question.id]);
  await f.call("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0]!.id] });
  if (path === "feedback") {
    const notes = await f.harness.runCli(["plan", "notes", f.task.key]);
    expect(notes.stdout).toContain("plan edit");
    expect(notes.stdout).toContain("plan submit");
  }
  expect(await f.write(1, "Second version")).toMatchObject({ ok: true });
  expect(await f.call("setTaskPlanState", { taskId: f.task.id, state: "changes_requested", author: owner })).toMatchObject({ ok: true });
  expect(await f.questions()).toHaveLength(2);
});

it("uses the reset origin after Reduce and restores notes guidance", async () => {
  const f = setup();
  f.store.tasks.updateProject(f.project.id, { maxPlanIterations: 1 });
  await f.write(0, "First version");
  await f.call("createPlanNote", { taskId: f.task.id, kind: "general", body: "Narrow scope." });
  await f.call("sendPlanFeedback", { taskId: f.task.id, author: owner });
  const first = (await f.questions())[0]!;
  const hold = f.db.prepare<[string], { reduce_option_id: string }>("SELECT reduce_option_id FROM plan_iteration_holds WHERE question_id=?").get(first.id)!;
  await f.call("answerQuestion", { questionId: first.id, revision: first.revision, selectedOptionIds: [hold.reduce_option_id] });
  const notes = await f.harness.runCli(["plan", "notes", f.task.key]);
  expect(notes.stdout).toContain("plan edit");
  expect(notes.stdout).toContain("plan submit");
  expect(await f.write(1, "Reduced version")).toMatchObject({ ok: true });
  await f.call("setTaskPlanState", { taskId: f.task.id, state: "changes_requested", author: owner });
  expect(await f.questions()).toHaveLength(2);
});

it.each(["unanswered", "split"] as const)("shows the %s instruction in default notes with no notes", async (state) => {
  const f = setup();
  f.store.tasks.updateProject(f.project.id, { maxPlanIterations: 1 });
  await f.write(0, "First version");
  await f.call("setTaskPlanState", { taskId: f.task.id, state: "changes_requested", author: owner });
  const question = (await f.questions())[0]!;
  if (state === "split") await f.call("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[1]!.id] });
  const result = await f.harness.runCli(["plan", "notes", f.task.key]);
  expect(result.stdout).toContain(state === "split" ? "paused for splitting" : "Wait for the owner's decision");
  expect(result.stdout).toContain("/plugins/work-board/work-board/task/EXA-1/plan");
});
