import { expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { createStore } from "../api";
import { writeDecision } from "./service";

it("binds decision grants to the manager, change, revision and one use", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  const db = bb.storage.database();
  db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(task.projectId, "thr_manager");
  const authorize = async (input: object, threadId = "thr_manager") => {
    const result = await harness.callAgentTool("work_board_authorize_decision", input, { threadId } as never);
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return /wbsr_[\w-]+/.exec(text)?.[0];
  };
  expect(await authorize({ key: task.key, operation: "create", body: "Ready" }, "thr_other")).toBeUndefined();
  const ref = (await authorize({ key: task.key, operation: "create", body: " Ready " }))!;
  await expect(writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Different", authorization: ref, owner: false })).rejects.toThrow();
  const created = await writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Ready", authorization: ref, owner: false });
  expect(created.comment).toMatchObject({ body: "Ready", decision: true, kind: "agent", threadId: "thr_manager" });
  expect(created.delivery.outcome).toBe("no_lead");
  await expect(writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Ready", authorization: ref, owner: false })).rejects.toThrow();
  const remove = (await authorize({ key: task.key, operation: "set", commentId: created.comment.id, decision: false }))!;
  db.prepare("UPDATE attention_manager SET revision=revision+1 WHERE tracker_id=?").run(task.projectId);
  await expect(writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: created.comment.id, decision: false, authorization: remove, owner: false })).rejects.toThrow();
  const result = await writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: created.comment.id, decision: false, owner: true });
  expect(result.comment.decision).toBeUndefined();
  expect(result.delivery.outcome).toBe("skipped");
  await harness.dispose();
});

it("rejects plugin callers and accepts client calls without verified owner identity", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  await expect(harness.callRpc("createOwnerDecisionComment", { taskId: task.id, body: "Decision" }, { experimental_caller: { kind: "plugin", pluginId: "example" } })).rejects.toThrow(/owner|authorization/i);
  await expect(harness.callRpc("createOwnerDecisionComment", { taskId: task.id, body: "Decision" }, { experimental_caller: { kind: "client" } })).resolves.toMatchObject({ comment: { decision: true, authorName: "You" } });
  await harness.dispose();
});

it("omits an older answer without a revision audit but keeps it in question history", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  const { question } = await harness.callRpc("createQuestion", { taskId: task.id, prompt: "Choose", options: ["Continue", "Stop"] }) as any;
  await harness.callRpc("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0].id], authorName: "You" });
  const db = bb.storage.database();
  db.prepare("DELETE FROM comments WHERE task_id=? AND body LIKE ?").run(task.id, `%Question ID: ${question.id}; revision:%`);
  const result = await harness.callRpc("getDecisionContext", { taskId: task.id }) as any;
  expect(result.latestOwnerAnswer).toBeNull();
  expect(result.earlierOwnerAnswerCount).toBe(0);
  const list = await harness.callRpc("listQuestions", { taskId: task.id }) as any;
  expect(list.questions[0].answeredBy).toBe("You");
  expect(list.questions[0].selectedOptionIds).toEqual([question.options[0].id]);
  await harness.dispose();
});

it("does not route an ordinary comment to an archived reviewer's parent", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, archivedAt: threadId === "thr_reviewer" ? Date.now() : null, parentThreadId: "thr_parent" }));
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Reviewer", threadId: "thr_reviewer", body: "Reviewed" });
  const response = await harness.callRpc("createComment", { taskId: task.id, body: "Decision", notify: true }) as any;
  expect(response.delivery).toMatchObject({ outcome: "recipient_unavailable", targetThreadId: "thr_reviewer" });
  expect(response.comment.notifiedCount).toBe(0);
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  await harness.dispose();
});

it("binds marks to prior state and manager revision across manager changes", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!, db = bb.storage.database();
  db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(task.projectId, "thr_manager");
  const comment = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "You", body: "Context" });
  const auth = async (decision: boolean) => {
    const result = await harness.callAgentTool("work_board_authorize_decision", { key: task.key, operation: "set", commentId: comment.id, decision }, { threadId: "thr_manager" } as never);
    return /wbsr_[\w-]+/.exec(String(result))![0];
  };
  const stale = await auth(true);
  db.prepare("UPDATE attention_manager SET manager='thr_other',revision=revision+1 WHERE tracker_id=?").run(task.projectId);
  db.prepare("UPDATE attention_manager SET manager='thr_manager',revision=revision+1 WHERE tracker_id=?").run(task.projectId);
  await expect(writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: comment.id, decision: true, authorization: stale, owner: false })).rejects.toThrow();
  const grant = await auth(true);
  const marked = await writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: comment.id, decision: true, authorization: grant, owner: false });
  expect(marked.comment.decision).toBe(true);
  const noop = await auth(true);
  expect((await writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: comment.id, decision: true, authorization: noop, owner: false })).delivery.outcome).toBe("skipped");
  const clear = await auth(false);
  expect((await writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: comment.id, decision: false, authorization: clear, owner: false })).comment.decision).toBeUndefined();
  const system = store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: "System" });
  await expect(writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: system.id, decision: true, owner: true })).rejects.toThrow(/system|evidence/i);
  await harness.dispose();
});

it("selects the newest marked comment by creation time and counts earlier decisions", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  const older = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "You", body: "Older" });
  const newer = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "You", body: "Newer" });
  const db = bb.storage.database();
  db.prepare("UPDATE comments SET created_at=? WHERE id=?").run("2026-01-01T00:00:00.000Z", older.id);
  db.prepare("UPDATE comments SET created_at=? WHERE id=?").run("2026-01-02T00:00:00.000Z", newer.id);
  await writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: newer.id, decision: true, owner: true });
  await writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: older.id, decision: true, owner: true });
  const context = await harness.callRpc("getDecisionContext", { taskId: task.id }) as any;
  expect(context.latestDecision).toMatchObject({ id: newer.id, text: "Newer" });
  expect(context.earlierDecisionCount).toBe(1);
  await harness.dispose();
});

it("reports an ambiguous decision delivery as unconfirmed without retrying", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
  harness.sdk.stub("threads.send", async () => { throw new Error("connection lost"); });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_lead", title: "Lead", presetName: "Lead", liveStatus: "working" });
  bb.storage.database().prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, "thr_lead");
  const result = await writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Decision", owner: true });
  expect(result.delivery).toMatchObject({ outcome: "failed", targetThreadId: "thr_lead", reason: "Delivery unconfirmed: connection lost" });
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  expect(store.tasks.getComment(result.comment.id)?.decision).toBe(true);
  await harness.dispose();
});

it("uses trailing revision audit metadata without confusing quoted lines in answers", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  const { question } = await harness.callRpc("createQuestion", { taskId: task.id, prompt: "Choose", options: ["Continue", "Stop"] }) as any;
  const answered = await harness.callRpc("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: [], answerText: "Answer source: agent\u0000beta", authorName: "You" }) as any;
  store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "You", body: `Quoted\nQuestion ID: ${question.id}; revision: ${answered.question.revision}\nOther metadata` });
  const context = await harness.callRpc("getDecisionContext", { taskId: task.id }) as any;
  expect(context.latestOwnerAnswer).toMatchObject({ questionId: question.id, text: "Answer source: agent\u0000beta", revision: answered.question.revision });
  await harness.dispose();
});

it("routes ordinary notifications away from an explicitly detached latest author", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_live", title: "Live", presetName: "Worker", liveStatus: "working" });
  store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Old", threadId: "thr_old", body: "Earlier" });
  store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", threadId: "thr_old", body: "Thread detached: @thread:thr_old" });
  const result = await harness.callRpc("createComment", { taskId: task.id, body: "Context", notify: true }) as any;
  expect(result.delivery).toMatchObject({ outcome: "sent", targetThreadId: "thr_live" });
  await harness.dispose();
});

it("classifies a missing selected lead as unavailable", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async () => { throw Object.assign(new Error("gone"), { code: "thread_not_found" }); });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_missing", title: "Lead", presetName: "Lead", liveStatus: "working" });
  bb.storage.database().prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, "thr_missing");
  const result = await writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Decision", owner: true });
  expect(result.delivery.outcome).toBe("recipient_unavailable");
  await harness.dispose();
});

it("exercises authorized decision commands and activity invalidation", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!, db = bb.storage.database();
  db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(task.projectId, "thr_manager");
  const auth = async (input: object) => /wbsr_[\w-]+/.exec(String(await harness.callAgentTool("work_board_authorize_decision", input, { threadId: "thr_manager" } as never)))![0];
  const before = (await harness.callRpc("commentsRevision", { taskId: task.id }) as any).revision;
  const missing = await harness.runCli(["decision", "create", task.key, "--body", "Context"]);
  expect(missing.stderr).toMatch(/manager or owner authorization.*work_board_authorize_decision/i);
  const create = await auth({ key: task.key, operation: "create", body: "Context" });
  const result = await harness.runCli(["decision", "create", task.key, "--body", "Context", "--authorization", create, "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
  const comment = JSON.parse(result.stdout).comment;
  const after = (await harness.callRpc("commentsRevision", { taskId: task.id }) as any).revision;
  expect(after).not.toBe(before);
  const clear = await auth({ key: task.key, operation: "set", commentId: comment.id, decision: false });
  expect((await harness.runCli(["decision", "unmark", task.key, "--comment", comment.id, "--authorization", clear])).exitCode).toBe(0);
  const unmarked = (await harness.callRpc("commentsRevision", { taskId: task.id }) as any).revision;
  expect(unmarked).not.toBe(after);
  const mark = await auth({ key: task.key, operation: "set", commentId: comment.id, decision: true });
  expect((await harness.runCli(["decision", "mark", task.key, "--comment", comment.id, "--authorization", mark])).exitCode).toBe(0);
  const list = await harness.runCli(["decision", "list", task.key, "--json"]);
  expect(JSON.parse(list.stdout).comments).toHaveLength(1);
  const context = await harness.runCli(["decision", "context", task.key, "--json"]);
  expect(JSON.parse(context.stdout).latestDecision.text).toBe("Context");
  harness.sdk.stub("files.read", async ({ path }: { path: string }) => ({ path, content: "File decision\n", contentEncoding: "utf8", sizeBytes: 14 }));
  const fileGrant = await auth({ key: task.key, operation: "create", body: "File decision\n" });
  const fileResult = await harness.runCli(["decision", "create", task.key, "--body-file", "decision.md", "--authorization", fileGrant, "--json"]);
  expect(fileResult.exitCode, fileResult.stderr).toBe(0);
  expect(JSON.parse(fileResult.stdout).comment.body).toBe("File decision");
  expect(harness.realtimeSignals.filter(x => x.channel === "comments:changed").length).toBeGreaterThanOrEqual(3);
  await harness.dispose();
});

it("isolates bounded manager grants from the session-role pool", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!, db = bb.storage.database();
  db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(task.projectId, "thr_manager");
  const { issueGrant } = await import("../session-roles/grants");
  const { issueManagerGrant, consumeManagerGrant } = await import("../manager-grants/grants");
  const request = { kind: "decision_create", taskId: task.id, bodyHash: "hash", managerRevision: 0 };
  const first = issueManagerGrant(db, "thr_manager", task.projectId, "decision_", request);
  const future = { kind: "future_example", managerRevision: 0, projectId: task.projectId };
  const futureGrant = issueManagerGrant(db, "thr_manager", task.projectId, "future_", future);
  expect(() => db.transaction(() => consumeManagerGrant(db, first.reference, "other-project", request, "work_board_authorize_decision"))()).toThrow(/another project/);
  for (let i = 0; i < 64; i++) issueGrant(db, "thr_manager", task.projectId, { kind: "dod_setting", projectId: task.projectId, enabled: Boolean(i % 2) });
  expect(db.prepare("SELECT COUNT(*) AS n FROM session_role_grants WHERE json_extract(request,'$.kind')='decision_create'").get()).toEqual({ n: 1 });
  db.transaction(() => consumeManagerGrant(db, first.reference, task.projectId, request, "work_board_authorize_decision"))();
  expect(db.transaction(() => consumeManagerGrant(db, futureGrant.reference, task.projectId, future, "example_tool"))()).toBe("thr_manager");
  const expired = issueManagerGrant(db, "thr_manager", task.projectId, "decision_", request, Date.now() - 600_000);
  expect(() => db.transaction(() => consumeManagerGrant(db, expired.reference, task.projectId, request, "work_board_authorize_decision"))()).toThrow(/expired/);
  expect(() => db.transaction(() => consumeManagerGrant(db, "wbsr_forged", task.projectId, request, "work_board_authorize_decision"))()).toThrow(/unknown/);
  for (let i = 0; i < 65; i++) issueManagerGrant(db, "thr_manager", task.projectId, "decision_", request);
  expect(db.prepare("SELECT COUNT(*) AS n FROM session_role_grants WHERE json_extract(request,'$.kind')='decision_create'").get()).toEqual({ n: 64 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM session_role_grants WHERE json_extract(request,'$.kind')='dod_setting'").get()).toEqual({ n: 64 });
  await harness.dispose();
});

it("rejects secret and oversized decision bodies and forged owner RPC fields", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  bb.storage.database().prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(task.projectId, "thr_manager");
  const tool = (body: string) => harness.callAgentTool("work_board_authorize_decision", { key: task.key, operation: "create", body }, { threadId: "thr_manager" } as never);
  expect(await tool("x".repeat(8193))).toMatchObject({ isError: true });
  expect(await tool("-----BEGIN PRIVATE KEY-----")).toMatchObject({ isError: true });
  await expect(harness.callRpc("createOwnerDecisionComment", { taskId: task.id, body: "Decision", agentThreadId: "thr_other" })).rejects.toThrow();
  await expect(harness.callRpc("createOwnerDecisionComment", { taskId: task.id, body: "Decision", authorization: "forged" })).rejects.toThrow();
  await expect(writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Decision", owner: false })).rejects.toThrow(/work_board_authorize_decision/);
  await harness.dispose();
});

it("delivers to the current lead, skips the acting lead, and excludes former leads", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!, db = bb.storage.database();
  db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(task.projectId, "thr_manager");
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_manager", title: "Lead", presetName: "Lead", liveStatus: "working" });
  db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, "thr_manager");
  const ref = /wbsr_[\w-]+/.exec(String(await harness.callAgentTool("work_board_authorize_decision", { key: task.key, operation: "create", body: "Own" }, { threadId: "thr_manager" } as never)))![0];
  const self = await writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Own", owner: false, authorization: ref });
  expect(self.delivery.outcome).toBe("skipped");
  const sent = await writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Owner" , owner: true });
  expect(sent.delivery).toMatchObject({ outcome: "sent", targetThreadId: "thr_manager" });
  expect((harness.sdk.callsTo("threads.send")[0]![0] as any).mode).toBe("queue-if-active");
  const listed = await harness.callRpc("listComments", { taskId: task.id, resolveMetadata: false }) as any;
  expect(listed.comments.find((c: any) => c.id === sent.comment.id).decisionDelivery).toMatchObject({ outcome: "sent", targetThreadId: "thr_manager" });
  db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=? AND thread_id=?").run(task.id, "thr_manager");
  const former = await writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Former", owner: true });
  expect(former.delivery.outcome).toBe("no_lead");
  await harness.dispose();
});

it("counts current audited owner answers once and excludes agent, cleared and superseded answers", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  const create = async (prompt: string, kind = "decision") => (await harness.callRpc("createQuestion", { taskId: task.id, prompt, kind, options: ["Yes", "No"] }) as any).question;
  const answer = async (q: any, selection: string[], extra: object = {}) => (await harness.callRpc("answerQuestion", { questionId: q.id, revision: q.revision, selectedOptionIds: selection, ...extra }) as any).question;
  const decision = await create("First");
  const first = await answer(decision, [decision.options[0].id]);
  const revised = await answer(first, [decision.options[1].id]);
  const check = await create("Check", "check");
  const checkAnswered = await answer(check, [check.options[0].id]);
  const agent = await create("Agent");
  await answer(agent, [agent.options[0].id], { agentAnswer: true, authorName: "You" });
  const cleared = await create("Cleared");
  const clearedAnswered = await answer(cleared, [cleared.options[0].id]);
  await answer(clearedAnswered, []);
  store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "You", body: "Resolution: old text" });
  const db = bb.storage.database();
  db.prepare("UPDATE comments SET created_at='2026-01-01T00:00:00.000Z' WHERE body LIKE ?").run(`%Question ID: ${revised.id}; revision: ${revised.revision}`);
  db.prepare("UPDATE comments SET created_at='2026-01-02T00:00:00.000Z' WHERE body LIKE ?").run(`%Question ID: ${checkAnswered.id}; revision: ${checkAnswered.revision}`);
  const context = await harness.callRpc("getDecisionContext", { taskId: task.id }) as any;
  expect(context.latestDecision).toBeNull();
  expect(context.latestOwnerAnswer).toMatchObject({ questionId: check.id, text: "Yes", revision: checkAnswered.revision, time: "2026-01-02T00:00:00.000Z" });
  expect(context.earlierOwnerAnswerCount).toBe(1);
  // A second audit of the same revision by the same author makes the answer ambiguous: it is neither latest nor counted.
  const audit = db.prepare("SELECT body, author_name AS authorName FROM comments WHERE body LIKE ?").get(`%Question ID: ${checkAnswered.id}; revision: ${checkAnswered.revision}`) as { body: string; authorName: string };
  store.tasks.createComment({ taskId: task.id, kind: "system", ...audit });
  const ambiguous = await harness.callRpc("getDecisionContext", { taskId: task.id }) as any;
  expect(ambiguous.latestOwnerAnswer).toMatchObject({ questionId: revised.id, revision: revised.revision });
  expect(ambiguous.earlierOwnerAnswerCount).toBe(0);
  await harness.dispose();
});

it("includes a verified manager-for-owner answer in compact context", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  bb.storage.database().prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(task.projectId, "thr_manager");
  const q = (await harness.callRpc("createQuestion", { taskId: task.id, prompt: "Choose", options: ["Yes", "No"] }) as any).question;
  const result = await harness.runCli(["question", "answer", task.key, "--question", q.id, "--revision", String(q.revision), "--answer", q.options[0].id, "--owner-request", "Choose Yes", "--json"], { threadId: "thr_manager" });
  expect(result.exitCode, result.stderr).toBe(0);
  const context = await harness.callRpc("getDecisionContext", { taskId: task.id }) as any;
  expect(context.latestOwnerAnswer).toMatchObject({ questionId: q.id, text: "Yes", author: "agent (thr_manager) for the owner" });
  await harness.dispose();
});

it.each(["archived", "stopping"])("does not notify a %s lead", async state => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, ...(state === "archived" ? { archivedAt: Date.now() } : { status: "stopping" as const }) }));
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_lead", title: "Lead", presetName: "Lead", liveStatus: "working" });
  bb.storage.database().prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, "thr_lead");
  expect(await harness.callRpc("getDecisionTarget", { taskId: task.id })).toMatchObject({ kind: "unavailable", threadId: "thr_lead" });
  const result = await writeDecision(bb, store, { taskId: task.id, operation: "create", body: "Decision", owner: true });
  expect(result.delivery.outcome).toBe("recipient_unavailable");
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  await harness.dispose();
});

it("excludes Oracle, withdrawn and superseded answers from compact context", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!, db = bb.storage.database();
  const make = async (prompt: string, authorName = "You") => {
    const q = (await harness.callRpc("createQuestion", { taskId: task.id, prompt, options: ["Yes", "No"] }) as any).question;
    return (await harness.callRpc("answerQuestion", { questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[0].id], authorName }) as any).question;
  };
  const withdrawn = await make("Withdrawn"), superseded = await make("Superseded"), oracle = await make("Oracle");
  const update = (q: any, changes: object) => db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify({ ...q, ...changes }), q.id);
  update(withdrawn, { kind: "check", withdrawnAt: "2026-01-01T00:00:00.000Z", withdrawnBy: "Owner", withdrawReason: "Replaced", withdrawnByDecision: { id: oracle.id, revision: 1 } });
  update(superseded, { supersededBy: oracle.id, supersededAt: "2026-01-01T00:00:00.000Z" });
  update(oracle, { answeredBy: "Oracle" });
  const context = await harness.callRpc("getDecisionContext", { taskId: task.id }) as any;
  expect(context.latestOwnerAnswer).toBeNull();
  expect(context.earlierOwnerAnswerCount).toBe(0);
  await harness.dispose();
});

it("prints ordinary notification failure details in CLI output", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
  harness.sdk.stub("threads.send", async () => { throw new Error("offline"); });
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Worker", threadId: "thr_worker", body: "Prior" });
  const result = await harness.runCli(["comment", task.key, "--body", "Context", "--notify"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("Delivery: failed (Delivery unconfirmed: offline)");
  await harness.dispose();
});

it.each([[false, false], [false, true], [true, false], [true, true]])("keeps ordinary notifications on the archived reviewer (other lead: %s, reconciled first: %s)", async (otherLead, preReconcile) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, ...(threadId === "thr_reviewer" ? { archivedAt: Date.now(), parentThreadId: "thr_parent" } : {}) }));
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await harness.runCli(["create", "--project", "EXA", "--title", "Example"]);
  const task = store.tasks.getTaskByKey("EXA-1")!;
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_reviewer", title: "Reviewer", presetName: "Reviewer", liveStatus: "working", linkOrigin: "manual" });
  if (otherLead) store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_lead", title: "Lead", presetName: "Lead", liveStatus: "working", linkOrigin: "manual" });
  store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Reviewer", threadId: "thr_reviewer", body: "Review" });
  if (preReconcile) await (await import("../lifecycle/thread-links")).reconcileTaskThreads(bb, store.tasks, task.id);
  for (let i = 0; i < 2; i++) {
    const result = await harness.callRpc("createComment", { taskId: task.id, body: `Context ${i}`, notify: true }) as any;
    expect(result.delivery).toMatchObject({ outcome: "recipient_unavailable", targetThreadId: "thr_reviewer" });
  }
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  // Reconciliation has already run: a new caller still sees the same unavailable recipient.
  const result = await harness.callRpc("createComment", { taskId: task.id, body: "After reconciliation", notify: true }) as any;
  expect(result.delivery).toMatchObject({ outcome: "recipient_unavailable", targetThreadId: "thr_reviewer" });
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  await harness.dispose();
});

it("settles interrupted pending delivery as unconfirmed at plugin startup", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb), db = bb.storage.database();
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example" });
  const comment = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Owner", body: "Decision" });
  db.prepare("UPDATE comments SET decision=1 WHERE id=?").run(comment.id);
  db.prepare("INSERT INTO decision_deliveries(comment_id,attempt,payload) VALUES (?,?,?)").run(comment.id, "attempt", JSON.stringify({ outcome: "pending", targetThreadId: "thr_lead", reason: null }));
  await plugin(bb);
  const result = await harness.callRpc("listComments", { taskId: task.id, resolveMetadata: false }) as any;
  expect(result.comments[0].decisionDelivery).toMatchObject({ outcome: "failed", targetThreadId: "thr_lead", reason: "Delivery unconfirmed after restart" });
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  await harness.dispose();
});
