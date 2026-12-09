import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { captureProject, restoreProject } from "../archive/storage";
import { archiveTaskSchema } from "../archive/contract";
import { initializeTasksSchema, MIGRATIONS } from "../db/schema";
import { iterationDecisionCopy, iterationQuestionCopy } from "./iteration-question-copy";
import { assertNotPlanApproval } from "../shared/questions";
import { drainIterationNotices } from "./iteration-limit";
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
    call("saveTaskPlan", { taskId: task.id, op: "replace", baseVersion, author, summary: "Plan", body, ...(baseVersion > 1 ? { editKind: "defect" } : {}) });
  const approve = () => call("setTaskPlanState", { taskId: task.id, state: "approved", author: owner });
  const holds = () => call("getPlanIterationHolds", { projectId: project.id });
  const questions = async () => ((await call("listQuestions", { taskId: task.id })) as { questions: TaskQuestion[] }).questions;
  const noticeRows = () => db.prepare<[], { decision: string | null; state: string }>("SELECT decision,state FROM plan_iteration_notices ORDER BY rowid").all();
  return { bb, harness, store, db, project, task, call, write, approve, holds, questions, noticeRows };
}

async function exhaust(f: ReturnType<typeof setup>) {
  expect(await f.write(0, "Draft one")).toMatchObject({ ok: true });
  expect(await f.write(1, "Draft two")).toMatchObject({ ok: true });
  expect(await f.approve()).toMatchObject({ plan: { firstApprovedVersion: 2 } });
  for (const version of [2, 3, 4]) expect(await f.write(version, `Edit ${version}`)).toMatchObject({ ok: true, plan: { version: version + 1 } });
  const result = await f.write(5, "Refused");
  expect(result).toMatchObject({ ok: false, error: { code: "plan_iteration_limit" } });
  expect(result.error.message).toMatch(/3\/3.*owner.*allow additional plan revisions.*split/i);
}

it("holds an agent save with one durable decision and grants three more versions on Allow", async () => {
  const f = setup();
  await f.call("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
  await exhaust(f);
  expect(await f.holds()).toEqual({ holds: [{ taskId: f.task.id, used: 3, limit: 3 }] });
  await f.write(5, "Still refused");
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
  await vi.waitFor(() => expect(f.noticeRows()[0]!.state).toBe("sent"));
  await drainIterationNotices(f.bb);
  const sends = f.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>;
  expect(sends.filter(([request]) => request.input.some(block => block.text.includes("work-board-plan-iteration:"))))
    .toMatchObject([[{ threadId: "thr_manager" }]]);
  for (const version of [5, 6, 7]) expect(await f.write(version, `Narrowed edit ${version}`)).toMatchObject({ ok: true });
  expect(await f.write(8, "Beyond the grant")).toMatchObject({ error: { code: "plan_iteration_limit" } });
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
  expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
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
  expect(await f.write(5, "Use one granted version")).toMatchObject({ ok: true });
  const second = (await answer(split, 2)).question as TaskQuestion;
  expect(await f.holds()).toEqual({ holds: [{ taskId: f.task.id, used: 4, limit: 3 }] });
  expect(await f.write(6, "Refused while splitting")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  await expect(answer(cut, 2)).rejects.toThrow(/changed; reload/);
  expect((await answer(split, 2)).commentId).toBeNull();
  clock.mockRestore();
  await vi.waitFor(() => expect(f.noticeRows()).toEqual([{ decision: "cut", state: "sent" }, { decision: "split", state: "sent" }]));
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
  await vi.waitFor(() => expect(f.noticeRows()).toEqual([
    { decision: "cut", state: "sent" }, { decision: "split", state: "sent" }, { decision: "cut", state: "sent" },
  ]));
  await drainIterationNotices(f.bb);
  const sends = f.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>;
  const notices = sends.flatMap(([request]) => request.input.filter(block => block.text.includes("work-board-plan-iteration:"))
    .map(block => [request.threadId, block.text.match(/work-board-plan-iteration:([^ ]+)/)?.[1]]));
  expect(notices.map(([recipient]) => recipient)).toEqual(["thr_manager", "thr_manager", "thr_successor"]);
  expect(new Set(notices.map(([, marker]) => marker)).size).toBe(3);
  expect(f.store.tasks.listComments(f.task.id).filter(comment => comment.authorName === "Owner app")).toHaveLength(3);
  for (const version of [6, 7, 8]) expect(await f.write(version, `Edit ${version}`)).toMatchObject({ ok: true });
  expect(await f.write(9, "Beyond the renewed grant")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(await f.questions()).toHaveLength(2);
  await expect(answer(split, third.revision)).rejects.toThrow(/changed; reload/);
});

it("does not deliver a changed decision ahead of an earlier notice waiting to retry", async () => {
  const f = setup();
  await f.call("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
  await exhaust(f);
  const old = (await f.questions())[0]!;
  let unreadable = true;
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === "thr_manager" && unreadable) throw new Error("Temporary manager lookup failure");
    return makeThreadResponse({ id: threadId, status: "idle" });
  });
  const reply = (revision: number, option: number) => f.call("answerQuestion", {
    questionId: old.id, revision, selectedOptionIds: [old.options[option]!.id],
  });
  await reply(1, 0);
  await drainIterationNotices(f.bb);
  unreadable = false;
  await reply(2, 1);
  await drainIterationNotices(f.bb);
  expect(f.noticeRows()).toEqual([{ decision: "cut", state: "pending" }, { decision: "split", state: "pending" }]);
  const sendTexts = () => (f.harness.sdk.callsTo("threads.send") as Array<[{ input: Array<{ text: string }> }]>)
    .flatMap(([request]) => request.input.map(item => item.text)).filter(text => text.includes("work-board-plan-iteration:"));
  expect(sendTexts()).toEqual([]);
  f.db.prepare("UPDATE plan_iteration_notices SET next_at=NULL").run();
  await drainIterationNotices(f.bb);
  await drainIterationNotices(f.bb);
  expect(sendTexts()).toEqual([
    expect.stringMatching(/\n\nThe owner allowed 3 more plan versions\.\n\nPlan: /),
    expect.stringContaining("Split the card and close the original after linking the smaller cards. The grant from the previous answer was withdrawn."),
  ]);
  expect(sendTexts().join("\n")).not.toMatch(/cut the scope/i);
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
  expect(await f.write(5, "Use the old grant")).toMatchObject({ ok: true });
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
  expect(await f.write(5, "Use the higher limit")).toMatchObject({ ok: true });
  expect(await f.write(6, "Held at the new limit")).toMatchObject({ error: { code: "plan_iteration_limit" } });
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

it("migrates the legacy delivery row with its receipt fields and lets the same question send again", async () => {
  const f = setup();
  await exhaust(f);
  const question = (await f.questions())[0]!;
  await f.call("answerQuestion", { questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] });
  await vi.waitFor(() => expect(f.noticeRows()).toEqual([{ decision: "cut", state: "on_card" }]));
  const columns = "notice_id,project_id,task_id,task_key,setter,state,attempts,recipient,attempted_at,next_at,cursor,last_error,decision,created_at";
  const oldMigration = MIGRATIONS[MIGRATIONS.length - 6] as string;
  f.db.exec(`
    ALTER TABLE plan_iteration_notices RENAME TO plan_iteration_notices_test;
    ${oldMigration.slice(oldMigration.indexOf("CREATE TABLE plan_iteration_notices ("))}
    INSERT INTO plan_iteration_notices (${columns}) SELECT ${columns} FROM plan_iteration_notices_test;
    DROP TABLE plan_iteration_notices_test;
  `);
  f.db.prepare(`UPDATE plan_iteration_notices SET state='unknown', attempts=1, recipient='thr_previous',
    attempted_at='2026-01-01T10:00:00.000Z', next_at='9999-12-31T00:00:00.000Z', cursor='{}', last_error='unconfirmed'`).run();
  const saved = () => f.db.prepare(`SELECT ${columns} FROM plan_iteration_notices ORDER BY rowid`).all();
  const before = saved();
  f.db.prepare("DELETE FROM schema_version WHERE version=?").run(MIGRATIONS.length - 2);
  initializeTasksSchema(f.db);
  expect(saved()).toEqual(before);
  await f.call("answerQuestion", { questionId: question.id, revision: 2, selectedOptionIds: [question.options[1]!.id] });
  expect(f.noticeRows().map(({ decision }) => decision)).toEqual(["cut", "split"]);
  expect(saved()[0]).toEqual(before[0]);
});

it("migrates freeze-on projects without a cap and freeze-off projects with a stored three", () => {
  const f = setup();
  const off = f.store.tasks.createProject({ prefix: "OFF", name: "Other", color: "blue" });
  f.db.exec("DROP TABLE plan_iteration_notices; DROP TABLE plan_iteration_holds; ALTER TABLE projects DROP COLUMN overview; ALTER TABLE projects DROP COLUMN max_plan_iterations;");
  f.db.prepare("DELETE FROM schema_version WHERE version IN (?,?)").run(MIGRATIONS.length - 5, MIGRATIONS.length - 2);
  initializeTasksSchema(f.db);
  expect(f.store.tasks.getProject(f.project.id)).toMatchObject({ planFreeze: "on", overview: "on", maxPlanIterations: null });
  expect(f.store.tasks.getProject(off.id)).toMatchObject({ planFreeze: "off", overview: "off", maxPlanIterations: 3 });
});

it.each(["en", "ru"] as const)("shows real used and limit counts, explains both choices and passes the approval guard in %s", async (language) => {
  const f = setup();
  const projectId = f.project.id;
  await f.call("config.set", { projectId, key: "ownerLanguage", value: language });
  await f.call("updateProject", { projectId, maxPlanIterations: 6 });
  expect(await f.write(0, "Draft one")).toMatchObject({ ok: true });
  expect(await f.write(1, "Draft two")).toMatchObject({ ok: true });
  expect(await f.approve()).toMatchObject({ plan: { firstApprovedVersion: 2 } });
  for (const version of [2, 3, 4, 5, 6]) expect(await f.write(version, `Edit ${version}`)).toMatchObject({ ok: true });
  await f.call("updateProject", { projectId, maxPlanIterations: 3 });
  expect(await f.write(7, "Over the lowered limit")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  const question = (await f.questions())[0]!;
  expect(question.prompt).toContain(language === "ru" ? "использовано 5 из 3" : "5 of 3 revisions used");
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
  await f.write(5, "Owner edit", owner);
  const current = (await f.questions())[0]!;
  expect(current.prompt).toContain("4 из 2");
  await f.call("answerQuestion", { ...answer, revision: current.revision });
  expect(await f.holds()).toEqual({ holds: [{ taskId: f.task.id, used: 4, limit: 2 }] });
  expect(f.store.tasks.listComments(f.task.id).some(({ body }) => body === "Предел правок: разбить карточку.")).toBe(true);
  const answered = await f.questions();
  await f.call("config.set", { projectId, key: "ownerLanguage", value: "en" });
  expect(await f.questions()).toEqual(answered);
});

it("upgrades the pending question in a pre-language database once", async () => {
  const f = setup();
  await exhaust(f);
  const original = (await f.questions())[0]!;
  const legacy = { ...stripHydrated(original), prompt: "The plan iteration limit was reached. Cut the scope or split the card?",
    options: original.options.map(({ id }, index) => ({ id, label: index === 0 ? "Cut scope" : "Split card" })) };
  f.db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify(legacy), legacy.id);
  f.db.exec("ALTER TABLE projects DROP COLUMN owner_language");
  f.db.prepare("DELETE FROM schema_version WHERE version=?").run(MIGRATIONS.length - 3);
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
  expect(comment).toBe(language === "ru" ? "Предел правок: разрешено внести ещё 3 правки (до 6 после первого одобрения)."
    : "Plan iteration limit: allowed 3 more plan versions (up to 6 after first approval).");
  expect(iterationDecisionCopy(language, "split", 3, null)).toBe(language === "ru" ? "Предел правок: разбить карточку." : "Plan iteration limit: split the card.");
});
