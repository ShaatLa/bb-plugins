import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { captureProject } from "../archive/storage";
import { drainIterationNotices, drainPlanReductionNotices } from "./iteration-limit";
import type { PlanAuthor, TaskQuestion } from "../shared/contract";

const person: PlanAuthor = { kind: "person", name: "You", threadId: null };
const author = (threadId: string | null): PlanAuthor => ({ kind: "agent", name: `Agent ${threadId ?? "unknown"}`, threadId });
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(disposers.splice(0).map(dispose => dispose())); });

/** Thread behaviors the fake host reports; anything unlisted is a live idle thread. */
type World = { archived: Set<string>; unreadable: Set<string>; failSend: Map<string, number>; sent: Array<{ threadId: string; text: string; marker: string }>; vanishAfter: Map<string, number>; reads: Map<string, number>; vanishOnceRouted: Set<string> };

function setup() {
  const dbNow = () => bb.storage.database();
  const world: World = { archived: new Set(), unreadable: new Set(), failSend: new Map(), sent: [], vanishAfter: new Map(), reads: new Map(), vanishOnceRouted: new Set() };
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: {
    threads: {
      get: async ({ threadId }: { threadId: string }) => {
        if (world.unreadable.has(threadId)) throw new Error("Temporary lookup failure");
        // A thread that is there for the first reads and then archived: it disappears between the routing and the transport probe.
        const reads = (world.reads.get(threadId) ?? 0) + 1;
        world.reads.set(threadId, reads);
        // Gone as soon as a delivery to it has been planned: the routing probe saw it, the transport probe does not.
        const routed = world.vanishOnceRouted.has(threadId) && Boolean(dbNow().prepare("SELECT 1 FROM plan_iteration_deliveries WHERE destination=?").get(threadId));
        const gone = world.archived.has(threadId) || routed || (world.vanishAfter.has(threadId) && reads > world.vanishAfter.get(threadId)!);
        return makeThreadResponse({ id: threadId, status: "idle", archivedAt: gone ? Date.now() : null });
      },
      send: async ({ threadId, input }: { threadId: string; input: Array<{ type: string; text?: string }> }) => {
        const status = world.failSend.get(threadId);
        if (status) throw Object.assign(new Error(`send failed ${status}`), { status });
        const text = input.map(block => block.text ?? "").join("\n");
        world.sent.push({ threadId, text, marker: text.match(/work-board-plan-iteration:([^ ]+) -->/)?.[1] ?? "" });
        return { delivery: "queued", queuedMessage: { id: `queued_${world.sent.length}` } };
      },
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
  const write = (baseVersion: number, body: string, by: PlanAuthor = author("thr_planner")) =>
    call("saveTaskPlan", { taskId: task.id, op: "replace", baseVersion, author: by, summary: "Plan", body, ...(baseVersion > 0 ? { editKind: "defect" } : {}) });
  const questions = async () => ((await call("listQuestions", { taskId: task.id })) as { questions: TaskQuestion[] }).questions;
  const attachLead = (threadId: string, id = `link_${threadId}`) => db.prepare(
    "INSERT INTO task_threads (id, task_id, thread_id, preset_name, title, live_status, role, historical_lead, attached_at, updated_at) VALUES (?, ?, ?, 'test', 'Lead', 'idle', 'lead', 0, ?, ?)",
  ).run(id, task.id, threadId, new Date().toISOString(), new Date().toISOString());
  const detachLead = () => db.prepare("DELETE FROM task_threads WHERE task_id=? AND role='lead'").run(task.id);
  const manager = (threadId: string | null) => call("updateAttentionManager", { projectId: project.id, manager: threadId });
  const hold = () => db.prepare<[], { blocked_saver: string | null; choice: string | null }>("SELECT blocked_saver, choice FROM plan_iteration_holds ORDER BY rowid DESC LIMIT 1").get()!;
  const deliveries = () => db.prepare<[], { destination: string; state: string; attempts: number; revision: number; payload: string }>(
    "SELECT destination,state,attempts,revision,payload FROM plan_iteration_deliveries ORDER BY rowid").all();
  const notices = () => db.prepare<[], { decision: string | null; state: string; saver_thread: string | null }>("SELECT decision,state,saver_thread FROM plan_iteration_notices ORDER BY rowid").all();
  const to = (threadId: string) => world.sent.filter(entry => entry.threadId === threadId && entry.marker);
  const cardLines = () => store.tasks.listComments(task.id).map(comment => comment.body).filter(body => body.includes("plan iteration decision"));
  const exhaust = async (by = author("thr_planner")) => {
    expect(await write(0, "Draft one", by)).toMatchObject({ ok: true });
    expect(await write(1, "Draft two", by)).toMatchObject({ ok: true });
    expect(await call("setTaskPlanState", { taskId: task.id, state: "approved", author: person })).toMatchObject({ plan: { firstApprovedVersion: 2 } });
    expect(await write(2, "Edit 2", by)).toMatchObject({ ok: true });
    expect(await write(3, "Refused", by)).toMatchObject({ error: { code: "plan_iteration_limit" } });
    return (await questions())[0]!;
  };
  const answer = (question: TaskQuestion, option: number, revision = question.revision) =>
    call("answerQuestion", { questionId: question.id, revision, selectedOptionIds: [question.options[option]!.id] });
  const OPTION = { allow: 0, split: 1, reduce: 2, close: 3 } as const;
  const drain = () => drainIterationNotices(bb);
  return { bb, harness, store, db, project, task, call, write, questions, attachLead, detachLead, manager, hold, deliveries, notices, world, to, cardLines, exhaust, answer, OPTION, drain };
}

const texts = (entries: Array<{ text: string }>) => entries.map(entry => entry.text);

it("keeps one question and no save for a held CLI attempt, and remembers the latest identified saver while unanswered and after Split", async () => {
  const f = setup();
  const question = await f.exhaust();
  expect(f.hold().blocked_saver).toBe("thr_planner");
  const cli = (...args: string[]) => f.harness.runCli(["plan", ...args, "--base-version", "3", "--summary", "Held"], { threadId: "thr_cli" });
  expect(await cli("set", f.task.key, "--kind", "defect", "--body", "Held by the limit")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("plan iteration limit") });
  expect(f.hold().blocked_saver).toBe("thr_cli");
  expect(await cli("edit", f.task.key, "--kind", "defect", "--section", "Plan", "--body", "Other")).toMatchObject({ exitCode: 1 });
  expect(await cli("restore", f.task.key, "--kind", "defect", "--version", "1")).toMatchObject({ exitCode: 1 });
  expect(await f.write(3, "Another", author("thr_second"))).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(f.hold().blocked_saver).toBe("thr_second");
  // A save without an identifiable thread supplies no attribution.
  expect(await f.write(3, "Anonymous", author(null))).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(f.hold().blocked_saver).toBe("thr_second");
  expect(await f.questions()).toHaveLength(1);
  expect(f.store.tasks.listComments(f.task.id).filter(comment => /^Plan v\d/.test(comment.body))).toHaveLength(4);
  await f.answer(question, f.OPTION.split);
  expect(await f.write(3, "While splitting", author("thr_third"))).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(f.hold()).toEqual({ blocked_saver: "thr_third", choice: "split" });
  expect(await f.questions()).toHaveLength(1);
});

it("snapshots the saver on an Allow decision so a later refusal cannot change an older target", async () => {
  const f = setup();
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.allow);
  expect(f.notices()[0]).toMatchObject({ decision: "cut", saver_thread: "thr_planner" });
  await f.answer(question, f.OPTION.split, 2);
  expect(await f.write(3, "Refused again", author("thr_other"))).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect(f.hold().blocked_saver).toBe("thr_other");
  await f.answer(question, f.OPTION.allow, 3);
  const rows = f.notices();
  expect(rows.map(row => row.saver_thread)).toEqual(["thr_planner", null, "thr_other"]);
  await f.drain();
  // Only the newest answer is delivered; the planner of the first one was never told anything.
  expect(f.to("thr_planner")).toEqual([]);
  expect(texts(f.to("thr_other"))).toEqual([expect.stringContaining("Your refused plan save can be retried")]);
});

it("tells the lead to resume and the distinct refused saver to retry on Allow, and tells the manager nothing", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  expect(f.world.sent.filter(entry => entry.marker).map(entry => entry.threadId)).toEqual(["thr_lead", "thr_planner"]);
  expect(f.to("thr_lead")[0]!.text).toMatch(/allowed 3 more plan versions\. Resume revising the plan within that allowance\./);
  expect(f.to("thr_planner")[0]!.text).toMatch(/Your refused plan save can be retried/);
  expect(f.to("thr_manager")).toEqual([]);
  expect(f.deliveries().map(row => [row.destination, row.state])).toEqual([["thr_lead", "sent"], ["thr_planner", "sent"]]);
  await f.drain();
  expect(f.world.sent.filter(entry => entry.marker)).toHaveLength(2);
});

it("sends the lead the only Allow message when the lead is the refused saver, and a thread in both roles one message", async () => {
  const f = setup();
  f.attachLead("thr_planner");
  await f.manager("thr_planner");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  expect(f.to("thr_planner")).toHaveLength(1);
  expect(f.deliveries()).toHaveLength(1);
  // Split with the same thread as lead and manager: one notice holding both instructions.
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  const split = f.to("thr_planner")[1]!.text;
  expect(f.to("thr_planner")).toHaveLength(2);
  expect(split).toMatch(/stop work on the plan/);
  expect(split).toMatch(/Split the card and close the original/);
  expect(split.indexOf("no longer applies")).toBeLessThan(split.indexOf("stop work on the plan"));
});

it("does not send a retry instruction when no saver was identified", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  const question = await f.exhaust(author(null));
  expect(f.hold().blocked_saver).toBeNull();
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  expect(f.world.sent.filter(entry => entry.marker).map(entry => entry.threadId)).toEqual(["thr_lead"]);
});

it("delivers Reduce, Split and Close to exactly the sessions that act, and never to the legacy reduction notice", async () => {
  const outcome = async (option: "reduce" | "split" | "close") => {
    const f = setup();
    f.attachLead("thr_lead");
    await f.manager("thr_manager");
    const question = await f.exhaust();
    await f.answer(question, f.OPTION[option]);
    await f.drain();
    await drainPlanReductionNotices(f.bb);
    expect(f.db.prepare("SELECT 1 FROM plan_reduction_notices").all()).toEqual([]);
    return f;
  };
  const reduce = await outcome("reduce");
  expect(reduce.world.sent.filter(entry => entry.marker || entry.text.includes("reduced plan")).map(entry => entry.threadId)).toEqual(["thr_lead"]);
  expect(reduce.to("thr_lead")[0]!.text).toMatch(/reduce the plan to the minimum.*submit it for review/s);
  expect(reduce.world.sent.some(entry => entry.text.includes("reduced plan"))).toBe(false);
  const split = await outcome("split");
  expect(split.to("thr_manager")[0]!.text).toMatch(/Split the card and close the original after linking the smaller cards\./);
  expect(split.to("thr_lead")[0]!.text).toMatch(/paused: stop work on the plan/);
  expect(split.to("thr_lead")[0]!.text).not.toMatch(/Split the card and close/);
  expect(split.to("thr_planner")).toEqual([]);
  const close = await outcome("close");
  expect(close.to("thr_lead")[0]!.text).toMatch(/canceled\. Stop work on it\./);
  expect(close.to("thr_manager")[0]!.text).toMatch(/Cancel the related work and clean up/);
  expect(close.deliveries().map(row => row.destination).sort()).toEqual(["thr_lead", "thr_manager"]);
});

it("routes to the manager without a live lead and to the card without either, with one full comment", async () => {
  const f = setup();
  await f.manager("thr_manager");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.close);
  await f.drain();
  // The manager takes both roles: one message that holds the lead's instruction and its own.
  expect(f.to("thr_manager")).toHaveLength(1);
  expect(f.to("thr_manager")[0]!.text).toMatch(/Stop work on it\..*Cancel the related work/s);
  expect(f.cardLines()).toEqual([]);

  const g = setup();
  const second = await g.exhaust();
  await g.answer(second, g.OPTION.close);
  await g.drain();
  await g.drain();
  expect(g.world.sent.filter(entry => entry.marker)).toEqual([]);
  expect(g.cardLines()).toHaveLength(1);
  expect(g.cardLines()[0]).toMatch(/Stop work on it\..*Cancel the related work.*recorded here/s);
  expect(g.deliveries().map(row => [row.destination, row.state])).toEqual([["card", "on_card"]]);
});

it("records the missing manager action once on the card when only the lead is live, and drops an unavailable extra saver", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  const question = await f.exhaust();
  f.world.archived.add("thr_planner");
  await f.answer(question, f.OPTION.split);
  await f.drain();
  await f.drain();
  expect(f.to("thr_lead")).toHaveLength(1);
  expect(f.cardLines()).toHaveLength(1);
  expect(f.cardLines()[0]).toMatch(/Split the card and close the original/);
  expect(f.cardLines()[0]).not.toMatch(/stop work on the plan/);
  const g = setup();
  g.attachLead("thr_lead");
  const allow = await g.exhaust();
  g.world.archived.add("thr_planner");
  await g.answer(allow, g.OPTION.allow);
  await g.drain();
  expect(g.world.sent.filter(entry => entry.marker).map(entry => entry.threadId)).toEqual(["thr_lead"]);
  expect(g.cardLines()).toEqual([]);
});

it("falls back for a dead lead but waits for one that is only temporarily unreadable; the saver still gets the Allow", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  f.world.unreadable.add("thr_lead");
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  // The lead may still be there: nothing is chosen for it, and the saver is not held up.
  expect(f.notices()[0]!.state).toBe("routed");
  expect(f.world.sent.filter(entry => entry.marker).map(entry => entry.threadId)).toEqual(["thr_planner"]);
  f.world.unreadable.clear();
  await f.drain();
  expect(f.world.sent.filter(entry => entry.marker).map(entry => entry.threadId)).toEqual(["thr_planner", "thr_lead"]);
  expect(f.notices()[0]!.state).toBe("planned");

  const g = setup();
  g.attachLead("thr_lead");
  await g.manager("thr_manager");
  const dead = await g.exhaust();
  g.world.archived.add("thr_lead");
  await g.answer(dead, g.OPTION.allow);
  await g.drain();
  expect(g.world.sent.filter(entry => entry.marker).map(entry => entry.threadId).sort()).toEqual(["thr_manager", "thr_planner"]);
});

it("chooses the lead current at dispatch, not the one at the answer, and again when it changes while reads are pending", async () => {
  const f = setup();
  f.attachLead("thr_old");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.reduce);
  f.detachLead();
  f.attachLead("thr_new");
  await f.drain();
  expect(f.to("thr_old")).toEqual([]);
  expect(f.to("thr_new")).toHaveLength(1);

  const g = setup();
  g.attachLead("thr_old");
  const second = await g.exhaust();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  g.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => { if (threadId === "thr_old") await held; return makeThreadResponse({ id: threadId, status: "idle" }); });
  await g.answer(second, g.OPTION.reduce);
  const running = g.drain();
  g.detachLead();
  g.attachLead("thr_new");
  release();
  await running;
  await g.drain();
  expect(g.to("thr_old")).toEqual([]);
  expect(g.to("thr_new")).toHaveLength(1);
  expect(g.deliveries().filter(row => row.state !== "canceled").map(row => row.destination)).toEqual(["thr_new"]);
});

it("withdraws the previous instruction from each recipient, combined with the new one for the same thread and first in the text", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  const lead = f.to("thr_lead");
  expect(lead).toHaveLength(2);
  expect(lead[1]!.text).toMatch(/permission to add plan versions no longer applies.*stop work on the plan/s);
  expect(lead[1]!.text).not.toMatch(/Split the card and close/);
  // Only the old recipient: the planner got a retry and now only hears it is withdrawn; only the new recipient: the manager hears the split alone.
  expect(f.to("thr_planner")[1]!.text).toMatch(/no longer applies/);
  expect(f.to("thr_planner")[1]!.text).not.toMatch(/Split the card/);
  expect(f.to("thr_manager")).toHaveLength(1);
  expect(f.to("thr_manager")[0]!.text).not.toMatch(/no longer applies/);
  // Back to Allow: the manager is told the split is withdrawn; the lead gets the withdrawal combined with the new instruction.
  await f.answer(question, f.OPTION.allow, 3);
  await f.drain();
  expect(f.to("thr_manager")[1]!.text).toMatch(/instruction to split the card no longer applies/);
  expect(f.to("thr_manager")[1]!.text).not.toMatch(/Resume revising/);
  expect(f.to("thr_lead")[2]!.text).toMatch(/instruction to pause plan work no longer applies.*Resume revising/s);
  expect(new Set(f.world.sent.filter(entry => entry.marker).map(entry => entry.marker)).size).toBe(f.world.sent.filter(entry => entry.marker).length);
});

it("keeps an earlier Allow leg that is still unsettled from delaying the new pause and split, and orders it ahead of its own cancellation", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  // The planner's retry notice may have been written: the send failed without an answer.
  f.world.failSend.set("thr_planner", 503);
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  expect(f.deliveries().find(row => row.destination === "thr_planner")!.state).toBe("unknown");
  expect(f.to("thr_lead")).toHaveLength(1);
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  // The lead and the manager hear the new decision at once; the planner's withdrawal waits behind the notice that may have reached it.
  expect(f.to("thr_lead")).toHaveLength(2);
  expect(f.to("thr_manager")).toHaveLength(1);
  expect(f.to("thr_planner")).toEqual([]);
  expect(f.deliveries().filter(row => row.destination === "thr_planner").map(row => row.state)).toEqual(["unknown", "pending"]);
  f.world.failSend.clear();
  f.db.prepare("UPDATE plan_iteration_deliveries SET state='sent' WHERE destination='thr_planner' AND revision=2").run();
  f.db.prepare("UPDATE plan_iteration_deliveries SET next_at=NULL").run();
  await f.drain();
  expect(f.to("thr_planner")).toEqual([expect.objectContaining({ text: expect.stringMatching(/no longer applies/) })]);
});

it("retires a pending earlier leg when the answer changes, and withdraws only what may have been told", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  f.world.failSend.set("thr_planner", 400);
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  // An explicit rejection proves nothing was written: the leg retries later, and a newer answer retires it.
  expect(f.deliveries().find(row => row.destination === "thr_planner")).toMatchObject({ state: "pending", attempts: 1 });
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  expect(f.deliveries().filter(row => row.destination === "thr_planner").map(row => row.state)).toEqual(["canceled"]);
  expect(f.to("thr_planner")).toEqual([]);
  expect(f.to("thr_lead")[1]!.text).toMatch(/no longer applies/);
});

it("records the withdrawal on the card for a recipient that cannot be told any more, in one entry with the missing manager action", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  f.world.archived.add("thr_planner");
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  // The missing manager's action and the withdrawal for the session that cannot be told share one card entry.
  const card = f.cardLines();
  expect(card).toHaveLength(1);
  expect(card[0]).toMatch(/permission to add plan versions no longer applies/);
  expect(card[0]).toMatch(/Split the card and close the original/);
  expect(f.deliveries().map(row => [row.destination, row.state])).toEqual([
    ["thr_lead", "sent"], ["thr_planner", "sent"], ["thr_lead", "sent"], ["card", "on_card"],
  ]);
});

it("includes an attempted-but-unconfirmed recipient in the cancellation, with wording that covers possible receipt", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  const question = await f.exhaust();
  f.world.failSend.set("thr_planner", 503);
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  f.db.prepare("UPDATE plan_iteration_deliveries SET attempted_at='2026-01-01T00:00:00.000Z' WHERE destination='thr_planner'").run();
  await f.drain();
  expect(f.deliveries().find(row => row.destination === "thr_planner")!.state).toBe("unknown_on_card");
  f.world.failSend.clear();
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  const withdrawal = f.to("thr_planner").at(-1)!.text;
  expect(withdrawal).toMatch(/may already have reached you/);
  expect(withdrawal).toMatch(/permission to add plan versions no longer applies/);
});

it("never withdraws an instruction from a role chosen from today's roles for a legacy row, and keeps pending legacy reduction receipts", async () => {
  const f = setup();
  await f.manager("thr_manager");
  f.attachLead("thr_lead");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  // A row of the old route: its recipient was the manager of that time, whatever the roles are now.
  f.db.exec("DELETE FROM plan_iteration_deliveries");
  f.db.prepare("UPDATE plan_iteration_notices SET state='sent', recipient='thr_former_manager'").run();
  f.db.prepare(`INSERT INTO plan_reduction_notices (notice_id,project_id,task_id,task_key,recipient,created_at) VALUES ('legacy_reduction',?,?,?,?,?)`)
    .run(f.project.id, f.task.id, f.task.key, "thr_lead", new Date().toISOString());
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  await drainPlanReductionNotices(f.bb);
  expect(f.to("thr_former_manager")).toHaveLength(1);
  expect(f.to("thr_former_manager")[0]!.text).toMatch(/permission to add plan versions no longer applies/);
  expect(f.world.sent.filter(entry => entry.text.includes("work-board-plan-reduction:legacy_reduction"))).toHaveLength(1);
});

it("stays quiet when an unanswered question is withdrawn by a later limit", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  await f.exhaust();
  await f.call("updateProject", { projectId: f.project.id, maxPlanIterations: 4 });
  // Raising the limit and using it opens a new decision; the unanswered one is withdrawn without telling anyone.
  expect(await f.write(3, "Within the new limit")).toMatchObject({ ok: true });
  expect(await f.write(4, "Over it")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  expect((await f.questions()).filter(question => question.withdrawnAt)).toHaveLength(1);
  await f.drain();
  expect(f.deliveries()).toEqual([]);
  expect(f.world.sent.filter(entry => entry.marker)).toEqual([]);
  expect(f.cardLines()).toEqual([]);
});

it("cancels unwritten rows when the card moves to another project, clears with the hold, and leaves archive export unchanged", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.reduce);
  f.world.failSend.set("thr_lead", 400);
  await f.drain();
  expect(f.deliveries()[0]).toMatchObject({ state: "pending", attempts: 1 });
  // The delivery rows and the saver stay local: the export holds neither.
  expect(JSON.stringify(captureProject(f.bb, f.store, f.project.id))).not.toMatch(/plan_iteration|blocked_saver|saver_thread|saverThread/i);
  const target = f.store.tasks.createProject({ prefix: "DST", name: "Destination", color: "blue" });
  f.store.tasks.updateProject(target.id, { planning: "optional", planFreeze: "on" });
  await f.call("moveTaskToProject", { taskId: f.task.id, projectId: target.id });
  f.world.failSend.clear();
  f.db.prepare("UPDATE plan_iteration_deliveries SET next_at=NULL").run();
  await f.drain();
  await f.drain();
  expect(f.to("thr_lead")).toEqual([]);
  expect(f.deliveries()[0]!.state).toBe("canceled");
  f.db.prepare("DELETE FROM plan_iteration_holds").run();
  expect(f.deliveries()).toEqual([]);
});

it("withholds a write when the lead or manager changed while the delivery check was pending, and routes to the new one", async () => {
  const f = setup();
  f.attachLead("thr_old");
  const question = await f.exhaust();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let checks = 0;
  f.harness.sdk.stub("environments.get", async () => { checks += 1; await held; return { status: "running" }; });
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "idle", environmentId: `env_${threadId}` }));
  await f.answer(question, f.OPTION.reduce);
  const running = f.drain();
  await vi.waitFor(() => expect(checks).toBeGreaterThan(0));
  // The destination was chosen for thr_old; the lead changes before anything is written.
  f.detachLead();
  f.attachLead("thr_new");
  release();
  await running;
  expect(f.to("thr_old")).toEqual([]);
  expect(f.deliveries().find(row => row.destination === "thr_old")).toMatchObject({ state: "pending" });
  f.db.prepare("UPDATE plan_iteration_deliveries SET next_at=NULL").run();
  await f.drain();
  expect(f.to("thr_old")).toEqual([]);
  expect(f.to("thr_new")).toHaveLength(1);
  expect(f.deliveries().map(row => [row.destination, row.state])).toEqual([["thr_old", "canceled"], ["thr_new", "sent"]]);
});

it("orders card entries and never lets an earlier retry resolve to a destination that already advanced", async () => {
  const f = setup();
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.close);
  await f.drain();
  // No lead and no manager: the instruction is on the card once, and a replay of the drain and of the answer adds nothing.
  await f.drain();
  await f.answer(question, f.OPTION.close);
  await f.drain();
  expect(f.cardLines()).toHaveLength(1);
  expect(f.deliveries()).toHaveLength(1);
  expect(f.notices()).toEqual([{ decision: "cancel", state: "planned", saver_thread: null }]);
});

it("records the withdrawal on the card when the earlier instruction was recorded there", async () => {
  const f = setup();
  const question = await f.exhaust();
  f.world.archived.add("thr_planner");
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  expect(f.cardLines()).toHaveLength(1);
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  const lines = f.cardLines();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatch(/permission to add plan versions no longer applies/);
  expect(lines[1]).toMatch(/Split the card and close the original/);
  expect(f.world.sent.filter(entry => entry.marker)).toEqual([]);
});

it("lets a pending legacy decision still reach the manager before a newer answer is routed, and withdraws it from there", async () => {
  const f = setup();
  await f.manager("thr_manager");
  f.attachLead("thr_lead");
  const question = await f.exhaust();
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  // A decided row of the old table that never left: pending, due now, no recipient yet.
  f.db.exec("DELETE FROM plan_iteration_deliveries");
  f.world.sent.length = 0;
  f.db.prepare("UPDATE plan_iteration_notices SET state='pending', attempts=0, recipient=NULL, attempted_at=NULL, next_at=NULL").run();
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  // The old route sends its message to the manager; the new answer follows, withdrawing it from the same thread.
  expect(f.world.sent.filter(entry => entry.marker).map(entry => [entry.threadId, /The owner allowed 3 more plan versions\.$/m.test(entry.text) || /no longer applies/.test(entry.text)])).toEqual([
    ["thr_manager", true], ["thr_lead", false], ["thr_manager", true],
  ]);
  expect(f.to("thr_manager")[0]!.text).not.toMatch(/Resume revising/);
  expect(f.to("thr_manager")[1]!.text).toMatch(/permission to add plan versions no longer applies/);
  expect(f.to("thr_lead")[0]!.text).toMatch(/paused: stop work on the plan/);
});

it("recomputes a leg when the lead disappears between the routing probe and the transport probe, without a card entry", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  // Read once while the destination is chosen, archived by the time the message would be written.
  f.world.vanishOnceRouted.add("thr_lead");
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  expect(f.to("thr_lead")).toEqual([]);
  expect(f.cardLines()).toEqual([]);
  expect(texts(f.to("thr_manager"))).toEqual([expect.stringMatching(/Resume revising the plan/)]);
  expect(f.deliveries().map(row => [row.destination, row.state])).toEqual([["thr_lead", "canceled"], ["thr_planner", "sent"], ["thr_manager", "sent"]]);
});

it("drops a saver's retry instruction when the saver disappears between the routing probe and the transport probe", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  const question = await f.exhaust();
  f.world.vanishOnceRouted.add("thr_planner");
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  expect(f.world.sent.filter(entry => entry.marker).map(entry => entry.threadId)).toEqual(["thr_lead"]);
  expect(f.cardLines()).toEqual([]);
  expect(f.deliveries().find(row => row.destination === "thr_planner")!.state).toBe("canceled");
});

it("never lets a later surfacing of an older unconfirmed message read as the current instruction on the card", async () => {
  const f = setup();
  const question = await f.exhaust();
  // No lead and no manager: the grant is on the card; the planner's retry notice may have been written but is unconfirmed.
  f.world.failSend.set("thr_planner", 503);
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  expect(f.deliveries().map(row => [row.destination, row.state])).toEqual([["thr_planner", "unknown"], ["card", "on_card"]]);
  f.world.failSend.clear();
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  const before = f.cardLines();
  expect(before).toHaveLength(2);
  expect(before[1]).toMatch(/permission to add plan versions no longer applies/);
  // An hour later the older receipt is surfaced: it is published as replaced, after the newer entry and never as the instruction.
  f.db.prepare("UPDATE plan_iteration_deliveries SET attempted_at='2026-01-01T00:00:00.000Z' WHERE state='unknown'").run();
  await f.drain();
  const after = f.cardLines();
  expect(after).toHaveLength(3);
  expect(after[2]).toMatch(/replaced this one.*no longer applies/s);
  expect(after[2]).not.toMatch(/allowed 3 more|Resume revising|can be retried/);
  expect(after[2]).toMatch(/Sent to thr_planner\. Delivery could not be confirmed/);
  // The original marker is still reconciled against the same thread.
  expect(f.deliveries().find(row => row.state === "unknown_on_card")).toMatchObject({ destination: "thr_planner", attempts: 1 });
});

it("withdraws a card copy that an unconfirmed message left when it was surfaced before the new decision", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  f.world.failSend.set("thr_planner", 503);
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  f.db.prepare("UPDATE plan_iteration_deliveries SET attempted_at='2026-01-01T00:00:00.000Z' WHERE state='unknown'").run();
  await f.drain();
  expect(f.deliveries().find(row => row.destination === "thr_planner")!.state).toBe("unknown_on_card");
  expect(f.cardLines()).toHaveLength(1);
  expect(f.cardLines()[0]).toMatch(/can be retried/);
  f.world.failSend.clear();
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  const lines = f.cardLines();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatch(/permission to add plan versions no longer applies/);
  expect(lines[1]).not.toMatch(/Split the card and close/);
  // The thread copy is withdrawn too, from the thread the original marker was written to.
  expect(f.to("thr_planner").at(-1)!.text).toMatch(/no longer applies/);
});

it("keeps the card publication of an instruction after its late marker is confirmed, so the next decision withdraws it", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  f.world.failSend.set("thr_planner", 503);
  await f.answer(question, f.OPTION.allow);
  await f.drain();
  f.db.prepare("UPDATE plan_iteration_deliveries SET attempted_at='2026-01-01T00:00:00.000Z' WHERE state='unknown'").run();
  await f.drain();
  const planner = () => f.db.prepare<[], { delivery_id: string; state: string; card_published: number }>("SELECT delivery_id,state,card_published FROM plan_iteration_deliveries WHERE destination='thr_planner'").get()!;
  expect(planner()).toMatchObject({ state: "unknown_on_card", card_published: 1 });
  expect(f.cardLines()).toHaveLength(1);
  // The marker turns up in the thread's history after all: the thread receipt is confirmed.
  const marker = `<!-- work-board-plan-iteration:${planner().delivery_id} -->`;
  const events = [
    { seq: 1, type: "client/turn/requested", data: { requestId: "req_late", originPluginId: "work-board", input: [{ type: "text", text: `Retry ${marker}` }] }, createdAt: new Date().toISOString() },
    { seq: 2, type: "turn/input/accepted", data: { clientRequestId: "req_late" }, createdAt: new Date().toISOString() },
  ];
  f.harness.sdk.stub("threads.events.list", async (args: { types?: string[]; order?: string; limit?: string; afterSeq?: string; beforeSeq?: string }) => {
    let list = events.filter(event => !args.types || args.types.includes(event.type));
    if (args.afterSeq) list = list.filter(event => event.seq > Number(args.afterSeq));
    if (args.beforeSeq) list = list.filter(event => event.seq < Number(args.beforeSeq));
    return [...list].sort((a, b) => (args.order === "desc" ? b.seq - a.seq : a.seq - b.seq)).slice(0, Number(args.limit ?? 50));
  });
  f.world.failSend.clear();
  await f.drain();
  expect(planner()).toMatchObject({ state: "sent", card_published: 1 });
  await f.answer(question, f.OPTION.split, 2);
  await f.drain();
  const lines = f.cardLines();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatch(/permission to add plan versions no longer applies/);
  expect(f.to("thr_planner").at(-1)!.text).toMatch(/no longer applies/);
});

it("retires a Close instruction that was never written when the card is reopened, whoever retries it", async () => {
  const f = setup();
  f.attachLead("thr_lead");
  await f.manager("thr_manager");
  const question = await f.exhaust();
  f.world.failSend.set("thr_lead", 400);
  await f.answer(question, f.OPTION.close);
  await f.drain();
  expect(f.deliveries().find(row => row.destination === "thr_lead")).toMatchObject({ state: "pending" });
  await f.call("updateTask", { taskId: f.task.id, status: "in_progress" });
  f.world.failSend.clear();
  f.db.prepare("UPDATE plan_iteration_deliveries SET next_at=NULL").run();
  await f.drain();
  await f.drain();
  expect(f.to("thr_lead")).toEqual([]);
  expect(f.deliveries().filter(row => row.state === "pending")).toEqual([]);
  expect(f.notices()[0]!.state).toBe("canceled");
});

it.each(["feedback", "state"] as const)("renders %s guidance after an Allow delivered during recipient lookup", async (path) => {
  const f = setup();
  f.store.tasks.updateProject(f.project.id, { maxPlanIterations: 1 });
  f.attachLead("thr_planner");
  await f.write(0, "First version");
  if (path === "feedback") await f.call("createPlanNote", { taskId: f.task.id, kind: "general", body: "Clarify the steps." });
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  let pause = true;
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === "thr_planner" && pause) {
      pause = false;
      entered();
      await waiting;
    }
    return makeThreadResponse({ id: threadId, status: "idle" });
  });
  const feedback = path === "feedback"
    ? f.call("sendPlanFeedback", { taskId: f.task.id, author: person })
    : f.call("setTaskPlanState", { taskId: f.task.id, state: "changes_requested", author: person });
  await reached;
  try {
    const question = (await f.questions())[0]!;
    await f.answer(question, f.OPTION.allow);
    await f.drain();
    expect(f.to("thr_planner")).toHaveLength(1);
    expect(f.to("thr_planner")[0]!.text).toContain("Resume revising the plan");
  } finally { release(); }
  expect(await feedback).toMatchObject({ ok: true });
  const review = f.world.sent.find(entry => entry.threadId === "thr_planner" && entry.text.includes("changes requested"))!.text;
  expect(review).not.toContain("Wait for the owner's decision");
  expect(review).not.toContain("Do not prepare the next plan version");
  expect(review).toContain("/plugins/work-board/work-board/task/EXA-1/plan");
  if (path === "feedback") expect(review).toContain("Clarify the steps.");
});
