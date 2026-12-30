import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { fixture, project } from "./fixture";
import { Fills } from "./fill";

function setup() {
  const f = fixture();
  f.sessions.set(project.id, "cardRole", "filler");
  f.sessions.set(project.id, "cardTier", "strong");
  f.sessions.set(project.id, "cardEffort", "high");
  f.store.run("INSERT INTO fills(task,project,key) VALUES(?,?,?)", f.task.id, project.id, f.task.key);
  const state = { status: "working", report: false, questions: [] as object[], start: "success", refusal: "not allowed" };
  const start = vi.fn();
  const attach = vi.fn();
  const archive = vi.fn(async () => ({} as never));
  f.harness.sdk.stub("threads.archive", archive);
  f.harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: project.linkedBbProjectId, status: state.status as never }));
  f.harness.sdk.stub("threads.queuedMessages.list", async () => []);
  f.harness.sdk.stub("plugins.callRpc", async (req: any) => {
    if (req.pluginId === "spawn-gate") {
      start(req.input);
      return state.start === "success" ? { outcome: "success", threadId: "thr_fill" } : { outcome: "refused", message: state.refusal };
    }
    if (req.method === "getTask") return { task: { ...f.task, priority: "high", progressUpdatedBy: state.report ? "thr_fill" : null, progressUpdatedAt: state.report ? "2026-12-30T12:00:00.000Z" : null } };
    if (req.method === "taskThreadsAttach") { attach(req.input); return { threadId: "thr_fill" }; }
    if (req.method === "listQuestions") return { questions: state.questions };
    return f.rpc(req);
  });
  const fills = new Fills(f.bb, f.store, f.board, f.sessions, () => {});
  const row = () => f.store.one<any>("SELECT * FROM fills WHERE task=?", f.task.id);
  const notice = () => f.store.one<any>("SELECT * FROM task_notices WHERE task=?", f.task.id);
  return { ...f, fills, state, start, attach, archive, row, notice };
}

it("starts once with the configured role, tier and effort, and attaches without a role", async () => {
  const f = setup();
  await f.fills.pass();
  await f.fills.pass();
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.start).toHaveBeenCalledWith(expect.objectContaining({ role: "filler", tier: "strong", reasoningLevel: "high", title: "Slack · EXA-1", brief: expect.stringContaining("Never take the lead role or add the card to the queue") }));
  expect(f.start.mock.calls[0][0].brief).toContain("After an owner answer, write Current state again");
  expect(f.start.mock.calls[0][0]).not.toHaveProperty("permissionMode");
  expect(f.attach).toHaveBeenCalledWith({ taskId: "card", threadId: "thr_fill" });
  expect(f.notice()).toBeUndefined();
});

it("waits for its question, then archives and announces the priority after a fresh report", async () => {
  const f = setup();
  await f.fills.pass();
  f.state.status = "idle";
  f.state.report = true;
  f.state.questions = [{ askedByThread: "thr_fill", answeredBy: null, updatedAt: "2026-12-30T11:00:00.000Z" }];
  await f.fills.pass();
  expect(f.archive).not.toHaveBeenCalled();
  f.state.questions = [{ askedByThread: "thr_fill", answeredBy: "You", updatedAt: "2026-12-30T13:00:00.000Z" }];
  await f.fills.pass();
  expect(f.notice()).toBeUndefined();
  f.state.questions = [{ askedByThread: "thr_fill", answeredBy: "You", updatedAt: "2026-12-30T11:00:00.000Z" }];
  await f.fills.pass();
  expect(f.archive).toHaveBeenCalledOnce();
  expect(f.notice().text).toContain("EXA-1 заполнена, приоритет high");
  expect(f.row()).toBeUndefined();
});

it("reports a refused start once", async () => {
  const f = setup();
  f.state.start = "refused";
  await f.fills.pass();
  await f.fills.pass();
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.notice().text).toContain("not allowed");
  expect(f.row()).toBeUndefined();
});

it("recovers an unconfirmed start by marker without starting another session", async () => {
  const f = setup();
  f.store.run("UPDATE fills SET attempted=?,linked=? WHERE task=?", Date.now() - 1000, project.linkedBbProjectId, f.task.id);
  const recovered = makeThreadResponse({ id: "thr_fill", projectId: project.linkedBbProjectId, createdAt: Date.now() });
  f.harness.sdk.stub("threads.list", async () => [recovered]);
  f.harness.sdk.stub("threads.events.list", async () => [{ data: { requestId: "request", input: [{ text: "[slack-question card]" }] } }] as never);
  await new Fills(f.bb, f.store, f.board, f.sessions, () => {}).pass();
  expect(f.row().thread).toBe("thr_fill");
  expect(f.start).not.toHaveBeenCalled();
});

it("times out an unconfirmed start without trying again", async () => {
  const f = setup();
  f.store.run("UPDATE fills SET attempted=?,linked=? WHERE task=?", Date.now() - 301_000, project.linkedBbProjectId, f.task.id);
  f.harness.sdk.stub("threads.list", async () => []);
  await f.fills.pass();
  expect(f.start).not.toHaveBeenCalled();
  expect(f.notice().text).toContain("запуск не подтверждён");
});

it("archives a session that stays idle without a report", async () => {
  const f = setup();
  await f.fills.pass();
  f.state.status = "idle";
  f.store.run("UPDATE fills SET idleSince=? WHERE task=?", Date.now() - 601_000, f.task.id);
  await f.fills.pass();
  expect(f.archive).toHaveBeenCalledOnce();
  expect(f.notice().text).toContain("без отчёта");
});


it("adds only one period to a refused start reason", async () => {
  const f = setup();
  f.state.start = "refused";
  f.state.refusal = "not allowed.";
  await f.fills.pass();
  expect(f.notice().text).toContain("not allowed.");
  expect(f.notice().text).not.toContain("not allowed..");
});
