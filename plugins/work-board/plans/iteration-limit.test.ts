import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { captureProject } from "../archive/storage";
import { initializeTasksSchema, MIGRATIONS } from "../db/schema";
import { drainIterationNotices } from "./iteration-limit";
import type { PlanAuthor, TaskQuestion } from "../shared/contract";

const owner: PlanAuthor = { kind: "person", name: "You", threadId: null };
const agent: PlanAuthor = { kind: "agent", name: "Planner", threadId: "thr_example" };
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
  const questions = () => db.prepare<[], { payload: string }>("SELECT payload FROM task_questions ORDER BY rowid").all().map(row => JSON.parse(row.payload) as TaskQuestion);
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
  expect(result.error.message).toMatch(/3\/3.*Split.*cut/i);
}

it("holds an agent save with one durable decision and grants three more versions on Cut", async () => {
  const f = setup();
  await f.call("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
  await exhaust(f);
  expect(await f.holds()).toEqual({ holds: [{ taskId: f.task.id, used: 3, limit: 3 }] });
  await f.write(5, "Still refused");
  expect(f.questions()).toHaveLength(1);
  const question = f.questions()[0]!;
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
  expect(f.questions()).toHaveLength(2);
  expect(captureProject(f.bb, f.store, f.project.id).records[0]!.questions).toEqual([]);
});

it("keeps the hold after Split and lets the owner save or grant from the card", async () => {
  const f = setup();
  await exhaust(f);
  const q = f.questions()[0]!;
  await f.call("answerQuestion", { questionId: q.id, revision: 1, selectedOptionIds: [q.options[1]!.id] });
  expect(await f.write(5, "Refused after Split")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(await f.write(5, "Owner narrows the plan", owner)).toMatchObject({ ok: true, plan: { version: 6 } });
  const grant = { taskId: f.task.id, expectedVersion: 6, additionalVersions: 1 };
  await expect(f.call("allowPlanVersions", { ...grant, actor: "owner" })).rejects.toThrow();
  await expect(f.harness.callRpc("allowPlanVersions", grant, { experimental_caller: { kind: "plugin", pluginId: "example" } })).rejects.toThrow(/only the owner/i);
  expect(await f.call("allowPlanVersions", grant)).toEqual({ limit: 5 });
  expect(f.noticeRows()).toHaveLength(1);
  expect(f.noticeRows()[0]!.decision).toBe("split");
  expect(await f.write(6, "One more")).toMatchObject({ ok: true });
});

it("opens a new decision when a raised limit is used after Split and does not obstruct cancellation", async () => {
  const f = setup();
  await exhaust(f);
  const old = f.questions()[0]!;
  await f.call("answerQuestion", { questionId: old.id, revision: 1, selectedOptionIds: [old.options[1]!.id] });
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: 4 });
  expect(await f.write(5, "Use the higher limit")).toMatchObject({ ok: true });
  expect(await f.write(6, "Held at the new limit")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(f.questions()).toHaveLength(2);
  expect(f.noticeRows()).toHaveLength(2);
  await f.call("updateTask", { taskId: f.task.id, status: "canceled", agentThreadId: agent.threadId });
  expect(f.store.tasks.getTask(f.task.id)?.status).toBe("canceled");
  expect(await f.holds()).toEqual({ holds: [] });
});

it("migrates freeze-on projects without a cap and freeze-off projects with a stored three", () => {
  const f = setup();
  const off = f.store.tasks.createProject({ prefix: "OFF", name: "Other", color: "blue" });
  f.db.exec("DROP TABLE plan_iteration_notices; DROP TABLE plan_iteration_holds; ALTER TABLE projects DROP COLUMN overview; ALTER TABLE projects DROP COLUMN max_plan_iterations;");
  f.db.prepare("DELETE FROM schema_version WHERE version=?").run(MIGRATIONS.length - 1);
  initializeTasksSchema(f.db);
  expect(f.store.tasks.getProject(f.project.id)).toMatchObject({ planFreeze: "on", overview: "on", maxPlanIterations: null });
  expect(f.store.tasks.getProject(off.id)).toMatchObject({ planFreeze: "off", overview: "off", maxPlanIterations: 3 });
});
