import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import type { PlanAuthor, TaskQuestion } from "../shared/contract";
import { ORACLE_ANSWER_TOOL } from "../structured/oracle";
import { registerOracleAnswerTool } from "../structured/oracle-tool";
import { registerTasksCli } from "../cli";
import { registerAttachments, saveAttachmentFromBytes } from "../attachments";

const PROJECT = "proj_example";
const ORACLE = "thr_oracle";
const author: PlanAuthor = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" };
const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map(host => host.harness.dispose())); });

type Sent = [{ threadId: string; input: Array<{ text: string }> }];

it("pauses a plan review for an Oracle-held decision, says so, and resumes it when Oracle answers", async () => {
  const host = createFakePluginHost({ pluginId: "work-board", sdk: { threads: {
    get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, status: "active" }),
    send: async () => undefined,
  } } });
  hosts.push(host);
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  registerTasksCli(host.bb, store, { name: "Work Board", version: "test" });
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: PROJECT });
  store.tasks.updateProject(project.id, { planning: "optional" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Planned work" });
  const db = host.bb.storage.database();
  db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id, mode) VALUES (?, ?, ?, 'autonomous')").run(project.id, PROJECT, ORACLE);
  registerOracleAnswerTool(host.bb, store);
  const tool = host.harness.inspection.registrations.agentTools.find(({ name }) => name === ORACLE_ANSWER_TOOL)!;
  const call = (method: string, input: Record<string, unknown>) => host.harness.callRpc(method as never, input as never) as Promise<any>;
  await call("saveTaskPlan", { taskId: task.id, summary: "Edit", author, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nAdd the table.\n" });
  expect(await call("submitTaskPlan", { taskId: task.id, author, reviewer: "thr_reviewer_a" })).toMatchObject({ ok: true });
  const sentTo = (threadId: string) => (host.harness.sdk.callsTo("threads.send") as Sent[]).filter(([input]) => input.threadId === threadId).map(([input]) => input.input[0]!.text);
  const before = sentTo("thr_reviewer_a").length;

  const { question, planWake } = await call("createQuestion", { taskId: task.id, kind: "decision", prompt: "Which one?", options: ["A", "B"], mode: "single" }) as { question: TaskQuestion; planWake?: { event: string } };
  expect(planWake).toMatchObject({ event: "paused" });
  expect(sentTo("thr_reviewer_a").slice(before).join("\n")).toMatch(/review paused, waiting for an open decision that Oracle holds/);
  await vi.waitFor(() => expect(db.prepare("SELECT delivery FROM oracle_routes").get()).toEqual({ delivery: "accepted" }));
  // The wait is Oracle's, but the review stays paused and guards stay on.
  expect(await call("listPlanReviews", { taskId: task.id })).toMatchObject({ paused: true });
  expect(await call("listTaskPlanVersions", { taskId: task.id })).toMatchObject({ paused: true, pausedOnOracle: true });
  expect(await call("submitTaskPlan", { taskId: task.id, author, reviewer: "thr_reviewer_a" })).toMatchObject({ ok: false });
  expect(JSON.stringify(await call("submitTaskPlan", { taskId: task.id, author, reviewer: "thr_reviewer_a" }))).toMatch(/waiting for Oracle/);
  expect(await call("questionCounts", { taskIds: [task.id] })).toMatchObject({ counts: [{ unanswered: 0, waitingOnOwner: false }] });
  // The command the pause notice names reads the same assignee as plan show.
  const reviews = await host.harness.runCli(["plan", "reviews", task.key]);
  expect(reviews.stdout).toMatch(/^Waiting for Oracle's open decision: the review is paused until it is settled\./);
  expect(JSON.parse((await host.harness.runCli(["plan", "reviews", task.key, "--json"])).stdout)).toMatchObject({ paused: true, pausedOnOracle: true });

  const answered = await tool.execute({ cardId: task.id, questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] } as never, { threadId: ORACLE, projectId: PROJECT, signal: new AbortController().signal } as never) as { isError?: boolean };
  expect(answered.isError).toBeUndefined();
  expect(await call("listPlanReviews", { taskId: task.id })).toMatchObject({ paused: false });
  await vi.waitFor(() => expect(sentTo("thr_reviewer_a").slice(before).join("\n")).toMatch(/plan v1: the open decision is settled\. Read the decisions on the card/));
  // The owner's own resume text is unchanged for an owner answer.
  const second = await call("createQuestion", { taskId: task.id, kind: "decision", prompt: "Which other?", options: ["A", "B"], mode: "single" }) as { question: TaskQuestion };
  db.prepare("UPDATE oracle_settings SET mode='test' WHERE tracker_id=?").run(project.id);
  expect(await call("listTaskPlanVersions", { taskId: task.id })).toMatchObject({ paused: true });
  expect(await call("listTaskPlanVersions", { taskId: task.id })).not.toHaveProperty("pausedOnOracle");
  expect((await host.harness.runCli(["plan", "reviews", task.key])).stdout).toMatch(/^Waiting for the owner's decision: the review is paused/);
  await call("answerQuestion", { questionId: second.question.id, revision: 1, selectedOptionIds: [second.question.options[0]!.id], authorName: "Owner" });
  expect(sentTo("thr_reviewer_a").at(-1)).toMatch(/the owner's decision is settled/);
});

/** A review waits on an Oracle-held decision; the reviewer's resume wake stalls while the owner overrides, so the Oracle notice is still unsent. */
async function stalledResume(stall: "reviewer" | "asker" = "reviewer") {
  const host = createFakePluginHost({ pluginId: "work-board", sdk: { threads: {
    get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, status: "active" }),
    send: async () => undefined,
  } } });
  hosts.push(host);
  const store = createStore(host.bb);
  registerAttachments(host.bb, store.tasks);
  registerTasksApi(host.bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: PROJECT });
  store.tasks.updateProject(project.id, { planning: "optional" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Planned work" });
  const db = host.bb.storage.database();
  db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id, mode) VALUES (?, ?, ?, 'autonomous')").run(project.id, PROJECT, ORACLE);
  registerOracleAnswerTool(host.bb, store);
  const tool = host.harness.inspection.registrations.agentTools.find(({ name }) => name === ORACLE_ANSWER_TOOL)!;
  const call = (method: string, input: Record<string, unknown>) => host.harness.callRpc(method as never, input as never) as Promise<any>;
  await call("saveTaskPlan", { taskId: task.id, summary: "Edit", author, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nAdd the table.\n" });
  await call("submitTaskPlan", { taskId: task.id, author, reviewer: "thr_reviewer_a" });
  const { question } = await call("createQuestion", { taskId: task.id, kind: "decision", askedByThread: "thr_asker", prompt: "Which one?", options: ["A", "B"], mode: "single" }) as { question: TaskQuestion };
  await vi.waitFor(() => expect(db.prepare("SELECT delivery FROM oracle_routes").get()).toEqual({ delivery: "accepted" }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  // Only the first stalled step waits: the reviewer's wake, or the lookup of the first asker just before its notice would be sent.
  let stalled = false;
  host.harness.sdk.stub("threads.send", async ({ threadId }: { threadId: string }) => { if (stall === "reviewer" && threadId === "thr_reviewer_a" && !stalled) { stalled = true; await gate; } });
  if (stall === "asker") host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === "thr_asker" && !stalled) { stalled = true; await gate; }
    return makeThreadResponse({ id: threadId, projectId: PROJECT, status: "active" });
  });
  const toAsker = () => (host.harness.sdk.callsTo("threads.send") as Sent[]).filter(([input]) => input.threadId === "thr_asker").map(([input]) => input.input[0]!.text);
  const answered = tool.execute({ cardId: task.id, questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] } as never, { threadId: ORACLE, projectId: PROJECT, signal: new AbortController().signal } as never);
  await vi.waitFor(() => expect(db.prepare("SELECT 1 FROM comments WHERE author_name='Oracle'").get()).toBeTruthy());
  const oracleAnswer = (revision: number, option: number) => tool.execute({ cardId: task.id, questionId: question.id, revision, selectedOptionIds: [question.options[option]!.id] } as never, { threadId: ORACLE, projectId: PROJECT, signal: new AbortController().signal } as never) as Promise<{ isError?: boolean }>;
  return { question, call, release, toAsker, answered, db, oracleAnswer, host, store, task };
}

it("drops an unsent Oracle notice when the owner saves a different answer meanwhile", async () => {
  const f = await stalledResume();
  await f.call("answerQuestion", { questionId: f.question.id, revision: 2, selectedOptionIds: [f.question.options[1]!.id], authorName: "You" });
  await vi.waitFor(() => expect(f.toAsker().some(text => text.includes("**Answer:** B"))).toBe(true));
  f.release();
  expect(((await f.answered) as { isError?: boolean }).isError).toBeUndefined();
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(f.toAsker().filter(text => text.includes("**Answer:** A"))).toEqual([]);
  expect(f.toAsker().filter(text => text.includes("**Answer:** B"))).toHaveLength(1);
});

it("still delivers the Oracle notice when the owner takes over the identical choice", async () => {
  const f = await stalledResume();
  const takeover = await f.call("answerQuestion", { questionId: f.question.id, revision: 2, selectedOptionIds: [f.question.options[0]!.id], authorName: "You" });
  expect(takeover).toMatchObject({ notification: "none", question: { answeredBy: "You" } });
  f.release();
  await f.answered;
  await vi.waitFor(() => expect(f.toAsker().filter(text => text.includes("**Answer:** A"))).toHaveLength(1));
});

it("drops the unsent notice of an earlier issuance when the question was reopened and answered again with the same choice", async () => {
  const f = await stalledResume("asker");
  // The first Oracle answer (revision 2) is committed and its notice to the first asker is unsent. The owner reopens it for another asker.
  const reopened = await f.call("updateQuestion", { questionId: f.question.id, revision: 2, prompt: f.question.prompt, mode: f.question.mode, options: f.question.options, reopen: true, askedByThread: "thr_asker_two", authorName: "Owner" });
  expect(reopened.question).toMatchObject({ revision: 3, answeredBy: null, askedByThread: "thr_asker_two" });
  await vi.waitFor(() => expect(f.db.prepare("SELECT revision, delivery FROM oracle_routes").get()).toEqual({ revision: 3, delivery: "accepted" }));
  expect((await f.oracleAnswer(3, 0)).isError).toBeUndefined();
  f.release();
  await f.answered;
  await new Promise(resolve => setTimeout(resolve, 40));
  // The earlier issuance's notice never reaches the first asker, although the option is the same; the new asker is told once.
  expect(f.toAsker().filter(text => text.includes("**Answer:** A"))).toEqual([]);
  const toSecond = (f.host.harness.sdk.callsTo("threads.send") as Sent[]).filter(([input]) => input.threadId === "thr_asker_two").map(([input]) => input.input[0]!.text);
  expect(toSecond.filter(text => text.includes("**Answer:** A"))).toHaveLength(1);
});

it("returns Oracle's committed revision before the stalled reviewer wake is released", async () => {
  const f = await stalledResume();
  // The tool call returned while the wake was still held: nothing after the commit gates the revision Oracle needs to revise its answer.
  const result = await f.answered as { isError?: boolean; content: Array<{ text: string }> };
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.content[0]!.text)).toEqual({ questionId: f.question.id, revision: 2 });
  expect(f.toAsker()).toEqual([]);
  // With the revision in hand Oracle can revise its own answer before the wake is released.
  expect((await f.oracleAnswer(2, 1)).isError).toBeUndefined();
  f.release();
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(f.toAsker().filter(text => text.includes("**Answer:** A"))).toEqual([]);
  expect(f.toAsker().filter(text => text.includes("**Answer:** B"))).toHaveLength(1);
});

it("suppresses the stalled Oracle notice once an owner takeover with a new file has told the asker", async () => {
  const f = await stalledResume();
  const file = await saveAttachmentFromBytes(f.store.tasks, new Uint8Array([1, 2, 3]), { taskId: f.task.id, fileName: "evidence.txt" });
  const takeover = await f.call("answerQuestion", { questionId: f.question.id, revision: 2, selectedOptionIds: [f.question.options[0]!.id], authorName: "You", attachmentIds: [file.id] });
  expect(takeover).toMatchObject({ question: { answeredBy: "You", revision: 3 }, notification: "sent" });
  await vi.waitFor(() => expect(f.toAsker().some(text => text.includes("evidence.txt"))).toBe(true));
  f.release();
  await new Promise(resolve => setTimeout(resolve, 40));
  // The owner's notice carried the answer and the file; the earlier Oracle notice never follows it.
  expect(f.toAsker().filter(text => text.includes("Answered by Oracle"))).toEqual([]);
  expect(f.toAsker().filter(text => text.includes("**Answer:** A"))).toHaveLength(1);
});

it("keeps suppressing the stalled Oracle notice after the owner's attached file is deleted", async () => {
  const f = await stalledResume();
  const file = await saveAttachmentFromBytes(f.store.tasks, new Uint8Array([1, 2, 3]), { taskId: f.task.id, fileName: "evidence.txt" });
  await f.call("answerQuestion", { questionId: f.question.id, revision: 2, selectedOptionIds: [f.question.options[0]!.id], authorName: "You", attachmentIds: [file.id] });
  await vi.waitFor(() => expect(f.toAsker().some(text => text.includes("evidence.txt"))).toBe(true));
  // The supported removal path; the takeover recorded when it was saved that it told the asker itself.
  expect(await f.call("deleteAttachment", { attachmentId: file.id, removeDescriptionReferences: false })).toMatchObject({ ok: true, deleted: true });
  f.release();
  await new Promise(resolve => setTimeout(resolve, 40));
  expect(f.toAsker().filter(text => text.includes("Answered by Oracle"))).toEqual([]);
  expect(f.toAsker().filter(text => text.includes("**Answer:** A"))).toHaveLength(1);
});
