import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "../api";
import { registerDelegation } from "../delegate";
import { writeLimit } from "../active-limit/store";
import { fixture, fixtures } from "../schedule/fixture";
import { recoverScheduledStarts } from "../schedule/service";
import { createDependencyStore } from "../dependencies/store";
import { planExemptionActive, writeExemption } from "../plan-exemption/record";
import { getWorkflowPolicy } from "../shared/workflow-policy";
import { applyRoleOnAttach, correctRole, type RolePath } from "./service";

const LEAD = "thr_lead";
const disposers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  for (const scheduled of fixtures.splice(0)) await scheduled.dispose();
});

function setup(planning: "off" | "optional" | "required" = "off") {
  /** Runs while a start's message is on its way, before anything about the start is recorded. */
  const inFlight: { run?: () => void } = {};
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: {
    get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, title: "Lead", status: "idle" }),
    send: async () => { inFlight.run?.(); return {}; },
    list: async () => [],
  } } as never });
  disposers.push(async () => harness.dispose());
  const store = createStore(bb);
  const db = bb.storage.database();
  const project = store.tasks.createProject({ name: "Lead start", prefix: "EXA", color: "blue" });
  if (planning !== "off") store.tasks.updateProject(project.id, { planning });
  const card = (status = "backlog", title = "Example") => store.tasks.createTask({ projectId: project.id, title, status: status as never });
  const attach = (taskId: string, threadId = LEAD) => store.tasks.upsertTaskThread({ taskId, threadId, title: "Lead", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const takeRole = (task: ReturnType<typeof card>, role: string, path: RolePath = "owner app", threadId = LEAD) =>
    store.transaction(() => applyRoleOnAttach(db, task, threadId, role, { store: store.tasks, actor: "owner", path }));
  const status = (taskId: string) => store.tasks.getTask(taskId)!.status;
  const comments = (taskId: string) => store.tasks.listComments(taskId).map((comment) => comment.body);
  const leadOf = (taskId: string) => db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(taskId)?.thread_id;
  const approve = (taskId: string, state = "approved") => db.prepare("INSERT INTO task_plans(task_id,format,version,body,state,updated_at,author_kind,author_name) VALUES (?,'markdown',1,'Plan',?,?,'agent','Agent')").run(taskId, state, new Date().toISOString());
  const queue = (taskId: string, threadId = LEAD) => db.prepare("INSERT INTO task_queue(task_id, project_id, thread_id, position, added_by, added_at) VALUES (?,?,?,1,'owner',?)").run(taskId, project.id, threadId, new Date().toISOString());
  const dispatch = (taskId: string, threadId = LEAD) => {
    registerDelegation(bb, store);
    return harness.callRpc("delegateToThread", { taskId, threadId });
  };
  return { bb, harness, store, db, project, card, attach, takeRole, status, comments, leadOf, approve, queue, dispatch, inFlight };
}

describe("a lead starting on a Backlog card", () => {
  it.each([
    ["off", undefined, "in_progress"],
    ["optional", undefined, "planning"],
    ["required", undefined, "planning"],
    ["required", "in_review", "planning"],
    ["optional", "approved", "in_progress"],
    ["required", "approved", "in_progress"],
  ] as const)("with planning %s and a plan %s moves it to %s", (planning, plan, expected) => {
    const f = setup(planning);
    const task = f.card();
    if (plan) f.approve(task.id, plan);
    f.attach(task.id);
    f.takeRole(task, "lead");
    expect(f.status(task.id)).toBe(expected);
    expect(f.comments(task.id).filter((body) => body.startsWith("Status changed to"))).toHaveLength(1);
  });

  it.each(["optional", "required"] as const)("with planning %s starts a card exempted from a plan in Planning", (planning) => {
    const f = setup(planning);
    f.store.tasks.updateProject(f.project.id, { planExemptionPolicy: "manager" });
    const task = f.card();
    writeExemption(f.db, task.id, { reason: "small change", byThreadId: "thr_manager", at: new Date().toISOString() });
    expect(planExemptionActive(f.db, task, f.store.tasks.getProject(f.project.id)!)).toBe(true);
    f.attach(task.id);
    f.takeRole(task, "lead");
    expect(f.status(task.id)).toBe("planning");
  });

  it("moves nothing for another role, a card past Backlog or a role brought back from an archive", () => {
    const f = setup();
    const executor = f.card();
    f.attach(executor.id);
    f.takeRole(executor, "executor");
    const todo = f.card("todo", "Todo");
    f.attach(todo.id);
    f.takeRole(todo, "lead");
    const restored = f.card("backlog", "Restored");
    f.attach(restored.id);
    f.takeRole(restored, "lead", "role restore");
    expect([f.status(executor.id), f.status(todo.id), f.status(restored.id)]).toEqual(["backlog", "todo", "backlog"]);
  });

  it("leaves a card its owner returned to Backlog until the lead is taken again", () => {
    const f = setup();
    const task = f.card();
    f.attach(task.id);
    const assign = (role: string | null) => f.store.transaction(() => correctRole(f.db, { task, threadId: LEAD, role, actor: { kind: "owner" }, store: f.store.tasks, path: "owner app" }));
    assign("lead");
    f.store.tasks.updateTask(task.id, { status: "backlog" });
    // The same role again writes nothing, so a replayed launch has nothing to move.
    assign("lead");
    expect(f.status(task.id)).toBe("backlog");
    assign(null);
    assign("lead");
    expect(f.status(task.id)).toBe("in_progress");
  });

  it("says why it stays when the project has no Planning status", () => {
    const f = setup("required");
    const task = f.card();
    const policy = getWorkflowPolicy(f.store.tasks.getProject(f.project.id)!);
    f.store.tasks.updateProject(f.project.id, { workflowPolicy: { ...policy, planningStatus: null } });
    f.attach(task.id);
    f.takeRole(task, "lead");
    expect(f.status(task.id)).toBe("backlog");
    expect(f.comments(task.id)).toContainEqual(expect.stringContaining("no valid Planning status"));
    expect(f.leadOf(task.id)).toBe(LEAD);
  });

  it("is refused at the active-card limit without attaching the lead or moving the card", () => {
    const f = setup();
    writeLimit(f.db, f.project.id, 1, 0);
    const busy = f.card("backlog", "Busy");
    f.attach(busy.id, "thr_other");
    f.takeRole(busy, "lead", "owner app", "thr_other");
    const task = f.card();
    f.attach(task.id);
    expect(() => f.takeRole(task, "lead")).toThrow();
    expect([f.status(task.id), f.leadOf(task.id)]).toEqual(["backlog", undefined]);
  });
});

describe("a start to the session a card is queued for", () => {
  it.each([["off", undefined, "in_progress"], ["optional", undefined, "planning"], ["required", "approved", "in_progress"]] as const)(
    "takes the lead with planning %s and a plan %s", async (planning, plan, expected) => {
      const f = setup(planning);
      const task = f.card();
      if (plan) f.approve(task.id, plan);
      f.queue(task.id);
      await f.dispatch(task.id);
      expect([f.status(task.id), f.leadOf(task.id)]).toEqual([expected, LEAD]);
    });

  it("moves a Backlog card for the lead it already has, and leaves a waiting card in Planning", async () => {
    const f = setup("optional");
    const task = f.card();
    f.attach(task.id);
    f.takeRole(task, "lead", "role restore");
    f.queue(task.id);
    await f.dispatch(task.id);
    expect(f.status(task.id)).toBe("planning");
  });

  it("never replaces another lead", async () => {
    const f = setup();
    const task = f.card("todo");
    f.attach(task.id, "thr_current");
    f.takeRole(task, "lead", "owner app", "thr_current");
    f.queue(task.id);
    await f.dispatch(task.id);
    expect(f.leadOf(task.id)).toBe("thr_current");
  });

  it.each([["off", undefined, "in_progress"], ["optional", "draft", "planning"], ["required", "draft", "planning"]] as const)(
    "with planning %s gives the empty lead slot to a queued session already on the card",
    async (planning, plan, expected) => {
      const f = setup(planning);
      const task = f.card();
      if (plan) f.approve(task.id, plan);
      f.attach(task.id);
      f.takeRole(task, "executor");
      f.queue(task.id);
      await f.dispatch(task.id);
      expect([f.leadOf(task.id), f.status(task.id)]).toEqual([LEAD, expected]);
      expect(f.comments(task.id).filter((body) => body.includes("changed from executor to lead"))).toHaveLength(1);
    });

  it("is not a lead start for a card that is not queued for that session", async () => {
    const f = setup();
    const task = f.card("todo");
    await f.dispatch(task.id);
    expect(f.leadOf(task.id)).toBeUndefined();
    expect(f.status(task.id)).toBe("in_progress");
  });

  it("keeps a held card's other rules: an unfinished predecessor does not stop the lead start", async () => {
    const f = setup();
    const predecessor = f.card("todo", "Predecessor");
    const task = f.card();
    createDependencyStore(f.db, f.store.tasks).add(task.id, predecessor.id);
    f.queue(task.id);
    await f.dispatch(task.id);
    expect(f.leadOf(task.id)).toBe(LEAD);
  });
});

describe("changes that land while a lead start is in flight", () => {
  it("keeps the status and the lead set while the message was on its way", async () => {
    const f = setup();
    const task = f.card();
    f.queue(task.id);
    f.inFlight.run = () => {
      f.attach(task.id, "thr_other");
      f.takeRole(task, "lead", "owner app", "thr_other");
      f.store.tasks.updateTask(task.id, { status: "in_review" });
    };
    await f.dispatch(task.id);
    expect([f.status(task.id), f.leadOf(task.id)]).toEqual(["in_review", "thr_other"]);
  });

  it.each([
    ["todo", ["backlog"]],
    ["backlog", ["todo", "backlog"]],
  ])("leaves a card in Backlog that left %s through %j while a direct dispatch was on its way", async (from, moves) => {
    const f = setup();
    const task = f.card(from);
    f.queue(task.id);
    f.inFlight.run = () => { for (const status of moves) f.store.tasks.updateTask(task.id, { status: status as never }); };
    await f.dispatch(task.id);
    expect([f.status(task.id), f.leadOf(task.id)]).toEqual(["backlog", LEAD]);
    expect(f.comments(task.id).filter((body) => body.includes("moved while this start was in flight"))).toHaveLength(1);
  });

  it.each([
    ["queued for another session", "UPDATE task_queue SET thread_id='thr_other' WHERE task_id=?"],
    ["taken out of the queue", "DELETE FROM task_queue WHERE task_id=?"],
  ])("leaves the status of a card %s while a direct dispatch was on its way", async (_name, change) => {
    const f = setup();
    const task = f.card("todo");
    f.queue(task.id);
    f.inFlight.run = () => { f.db.prepare(change).run(task.id); };
    await f.dispatch(task.id);
    expect([f.status(task.id), f.leadOf(task.id)]).toEqual(["todo", undefined]);
    expect(f.comments(task.id).filter((body) => body.includes("moved while this start was in flight"))).toHaveLength(1);
  });

  it("does not move a card returned to Backlog when a settled scheduled launch is swept or recovered again", async () => {
    const f = fixture();
    f.store.tasks.updateTask(f.task.id, { status: "backlog" });
    await f.schedule("+10m");
    f.due();
    await f.sweep();
    expect(f.start()!.attached).toBe(true);
    const task = f.store.tasks.getTask(f.task.id)!;
    f.store.transaction(() => applyRoleOnAttach(f.db, task, "thr_launched", "lead", { store: f.store.tasks, actor: "Spawn Gate", path: "Spawn Gate RPC" }));
    expect(f.store.tasks.getTask(task.id)!.status).not.toBe("backlog");
    f.store.tasks.updateTask(task.id, { status: "backlog" });
    recoverScheduledStarts(f.db);
    await f.sweep();
    await f.sweep();
    expect(f.store.tasks.getTask(task.id)!.status).toBe("backlog");
  });
});
