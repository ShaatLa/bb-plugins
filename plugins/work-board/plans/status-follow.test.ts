import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "../api";
import { PLAN_EXEMPTION_AUTHORIZE_TOOL } from "../plan-exemption/service";
import plugin from "../server";
import type { PlanAuthor } from "../shared/contract";
import { getWorkflowPolicy } from "../shared/workflow-policy";
import { writeTriage } from "../triage/store";
import { createPlanNoteStore } from "./notes";
import { createPlanStore } from "./store";

const LEAD = "thr_lead";
const MANAGER = "thr_manager";
const author: PlanAuthor = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" };
const reviewer: PlanAuthor = { kind: "agent", threadId: "thr_reviewer", name: "agent (thr_reviewer)" };
const owner: PlanAuthor = { kind: "person", threadId: null, name: "Owner" };
const BY_HAND = { by: "Owner" };

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.dispose()));
});

async function setup(planning: "optional" | "required" = "optional") {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const { bb, harness } = host;
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const store = createStore(bb);
  const db = bb.storage.database();
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  store.tasks.updateProject(project.id, { planning });
  const plans = createPlanStore(db, store.tasks);
  const notes = createPlanNoteStore(db, store.tasks, plans.head);
  const call = (method: string, input: unknown) => harness.callRpc(method as never, input as never) as Promise<any>;

  const lead = (taskId: string, threadId = LEAD) => {
    store.tasks.upsertTaskThread({ taskId, threadId, presetName: "Agent", title: "Lead", liveStatus: "idle", linkOrigin: "manual" });
    db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(taskId, threadId);
  };
  const card = (options: { lead?: boolean; status?: string; title?: string } = {}) => {
    const task = store.tasks.createTask({ projectId: project.id, title: options.title ?? "Work", status: (options.status ?? "todo") as never });
    if (options.lead !== false) lead(task.id);
    return task;
  };
  const save = (taskId: string, extra: Record<string, unknown> = {}) => {
    const version = plans.head(taskId)?.version ?? 0;
    return plans.save({ taskId, op: "replace", baseVersion: version, body: `# Plan\n\nStep ${version + 1}.\n`, summary: "Plan", author, ...extra } as never);
  };
  const approve = (taskId: string) => plans.setState(taskId, "approved", owner);
  const status = (taskId: string) => store.tasks.getTask(taskId)!.status;
  /** Without a history author this is a Work Board move; `BY_HAND` is a person's. */
  const place = (taskId: string, to: string, statusLog?: { by: string }) => {
    if (status(taskId) !== to) store.tasks.updateTask(taskId, { status: to as never, ...(statusLog ? { statusLog } : {}) });
  };
  const comments = (taskId: string) => store.tasks.listComments(taskId).map((comment) => comment.body);
  const stayed = (taskId: string) => comments(taskId).filter((body) => body.startsWith("Work Board did not move"));
  /** A card with an approved plan, moved into `to` afterwards. */
  const working = (to = "in_progress", options: Parameters<typeof card>[0] = {}) => {
    const task = card(options);
    save(task.id);
    approve(task.id);
    place(task.id, to);
    return task;
  };
  const pause = (taskId: string, signal: string) =>
    db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES (?,?,'auto',?,?,'waiting',?,NULL,1)").run(`pause-${signal}`, taskId, signal, LEAD, new Date().toISOString());
  const pauses = (taskId: string) => db.prepare<[string], { signal: string }>("SELECT signal FROM task_pauses WHERE task_id=? AND applied=1").all(taskId).map((row) => row.signal);
  const episodes = (taskId: string) => db.prepare<[string], { ended_at: string | null }>("SELECT ended_at FROM plan_debt_episodes WHERE task_id=?").all(taskId);
  const noPlanningStatus = () => {
    const current = store.tasks.getProject(project.id)!;
    store.tasks.updateProject(project.id, { workflowPolicy: getWorkflowPolicy({ workflowPolicy: { ...current.workflowPolicy, planningStatus: null } }) });
  };
  return { ...host, store, db, project, plans, notes, call, lead, card, save, approve, status, place, comments, stayed, working, pause, pauses, episodes, noPlanningStatus };
}

describe("an approved plan moves a card with a lead to In progress", () => {
  it.each(["planning", "backlog", "todo"])("from %s, by the owner and by the reviewer", async (from) => {
    const f = await setup();
    for (const path of ["owner", "reviewer"] as const) {
      const task = f.card({ title: path });
      f.save(task.id);
      f.place(task.id, from);
      if (path === "owner") f.approve(task.id);
      else {
        f.plans.submit(task.id, author, reviewer.threadId);
        f.notes.approve(task.id, reviewer, undefined, 1);
      }
      expect(f.status(task.id)).toBe("in_progress");
      expect(f.comments(task.id)).toContain("Status changed to In Progress by Work Board (plan v1 approved)");
    }
  });

  it("also through the owner's approve RPC", async () => {
    const f = await setup("required");
    const task = f.card();
    f.save(task.id);
    expect(await f.call("approvePlan", { taskId: task.id, author: owner })).toMatchObject({ ok: true });
    expect(f.status(task.id)).toBe("in_progress");
    expect(f.episodes(task.id)).toEqual([]);
  });

  it("moves nothing without a lead, on a critical card waiting for the owner or from review", async () => {
    const f = await setup();
    const leadless = f.card({ lead: false });
    f.save(leadless.id);
    f.approve(leadless.id);
    const critical = f.card();
    f.db.prepare("UPDATE projects SET triage_enabled=1 WHERE id=?").run(f.project.id);
    writeTriage(f.db, critical.id, { route: "planning", critical: true, reason: "risky", byThreadId: MANAGER, at: new Date().toISOString() });
    f.save(critical.id);
    f.plans.submit(critical.id, author, reviewer.threadId);
    expect(f.notes.approve(critical.id, reviewer, undefined, 1)).toMatchObject({ ownerPending: true });
    const reviewed = f.card();
    f.save(reviewed.id);
    f.place(reviewed.id, "in_review");
    f.approve(reviewed.id);
    expect([leadless, critical, reviewed].map((task) => f.status(task.id))).toEqual(["planning", "planning", "in_review"]);
    expect([leadless, critical, reviewed].flatMap((task) => f.stayed(task.id))).toEqual([]);
  });

  it("keeps a card a person parked in Backlog, but not one a person moved into Planning", async () => {
    const f = await setup();
    const parked = f.card();
    f.save(parked.id);
    f.place(parked.id, "backlog", BY_HAND);
    f.approve(parked.id);
    expect(f.status(parked.id)).toBe("backlog");
    expect(f.stayed(parked.id)).toEqual(["Work Board did not move EXA-1 from Backlog on plan v1 approved: Owner put it there"]);
    const planned = f.card();
    f.save(planned.id);
    f.place(planned.id, "todo", BY_HAND);
    f.place(planned.id, "planning", BY_HAND);
    f.approve(planned.id);
    expect(f.status(planned.id)).toBe("in_progress");
  });

  it("keeps a card queued behind another card of its lead, in its queue place", async () => {
    const f = await setup();
    const first = f.card({ title: "First" });
    const second = f.card({ title: "Second" });
    const queue = f.db.prepare("INSERT INTO task_queue(task_id, project_id, thread_id, position, added_by, added_at) VALUES (?,?,?,?,'owner',?)");
    queue.run(first.id, f.project.id, LEAD, 1, new Date().toISOString());
    queue.run(second.id, f.project.id, LEAD, 2, new Date().toISOString());
    f.save(second.id);
    f.approve(second.id);
    expect(f.status(second.id)).toBe("planning");
    expect(f.stayed(second.id)).toEqual(["Work Board did not move EXA-2 from Planning on plan v1 approved: it is queued behind EXA-1 for thr_lead"]);
    expect(f.db.prepare("SELECT 1 FROM task_queue WHERE task_id=?").get(second.id)).toBeDefined();
  });
});

describe("a recorded plan exemption moves a card with a lead from Planning to In progress", () => {
  async function exempt(f: Awaited<ReturnType<typeof setup>>, taskId: string) {
    const key = f.store.tasks.getTask(taskId)!.key;
    const result = await f.harness.callAgentTool(PLAN_EXEMPTION_AUTHORIZE_TOOL, { key, enabled: true, reason: "small change" }, { threadId: MANAGER } as never);
    const authorization = /wbsr_[\w-]+/.exec(JSON.stringify(result))![0];
    await f.call("setTaskPlanExemption", { taskId, enabled: true, reason: "small change", authorization });
  }

  it("with triage off, and not from Backlog, from Todo or without a lead", async () => {
    const f = await setup("required");
    f.store.tasks.updateProject(f.project.id, { planExemptionPolicy: "manager" });
    f.db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(f.project.id, MANAGER, new Date().toISOString());
    const planning = f.card({ status: "planning" });
    const backlog = f.card({ status: "backlog" });
    const todo = f.card({ status: "todo" });
    const leadless = f.card({ status: "planning", lead: false });
    for (const task of [planning, backlog, todo, leadless]) await exempt(f, task.id);
    expect([planning, backlog, todo, leadless].map((task) => f.status(task.id))).toEqual(["in_progress", "backlog", "todo", "planning"]);
    expect(f.comments(planning.id)).toContain("Status changed to In Progress by Work Board (plan exemption recorded)");
    expect(f.episodes(planning.id)).toEqual([]);
  });
});

describe("an approved plan that changes or loses approval returns the card to Planning", () => {
  const changes = {
    "a defect fix": async (f: Awaited<ReturnType<typeof setup>>, taskId: string) => void f.save(taskId, { editKind: "defect" }),
    "a scope change": async (f: Awaited<ReturnType<typeof setup>>, taskId: string) => void f.save(taskId, { editKind: "scope" }),
    "the owner's request for changes": async (f: Awaited<ReturnType<typeof setup>>, taskId: string) => {
      await f.call("setTaskPlanState", { taskId, state: "changes_requested", author: owner });
    },
    "the owner's feedback": async (f: Awaited<ReturnType<typeof setup>>, taskId: string) => {
      await f.call("createPlanNote", { taskId, kind: "general", body: "Stop." });
      await f.call("sendPlanFeedback", { taskId, author: owner });
    },
  };

  it.each(Object.keys(changes) as (keyof typeof changes)[])("on %s, from In progress and from In review, keeping the lead and sessions", async (change) => {
    const f = await setup();
    f.store.tasks.updateProject(f.project.id, { planFreeze: "on" });
    for (const from of ["in_progress", "in_review"]) {
      const task = f.working(from, { title: from });
      f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_executor", presetName: "Agent", title: "Executor", liveStatus: "working", linkOrigin: "manual" });
      await changes[change](f, task.id);
      expect(f.status(task.id)).toBe("planning");
      expect(f.db.prepare("SELECT thread_id, role, historical_lead FROM task_threads WHERE task_id=? ORDER BY thread_id").all(task.id))
        .toMatchObject([{ thread_id: "thr_executor" }, { thread_id: LEAD, role: "lead", historical_lead: 0 }]);
      expect(f.comments(task.id).some((body) => /^Status changed to Planning by Work Board \((plan v2 saved|changes requested on plan v1)\)$/.test(body))).toBe(true);
    }
  });

  it("answers a plan save with where the card went, and moves nothing for a later unapproved version", async () => {
    const f = await setup();
    const task = f.working();
    const save = (baseVersion: number) => f.call("saveTaskPlan", { taskId: task.id, op: "replace", baseVersion, body: `# Plan\n\nSave ${baseVersion}.\n`, summary: "Edit", author });
    expect(await save(1)).toMatchObject({ ok: true, movedTo: { status: "planning", label: "Planning" } });
    f.place(task.id, "in_progress", BY_HAND);
    expect(await save(2)).toMatchObject({ ok: true, movedTo: null });
    expect(f.status(task.id)).toBe("in_progress");
  });

  it("still tells the executor that the plan left approval", async () => {
    const f = await setup();
    const task = f.working();
    // The delegated session is the card's executor, so it gets the notice and the lead does not.
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_executor", presetName: "Agent", title: "Executor", liveStatus: "working", linkOrigin: "delegate_existing" });
    await f.call("saveTaskPlan", { taskId: task.id, op: "replace", baseVersion: 1, body: "# Plan\n\nMore.\n", summary: "Edit", author });
    expect(f.status(task.id)).toBe("planning");
    const sent = (f.harness.sdk.callsTo("threads.send") as [{ threadId: string; input: { text: string }[] }][]).filter(([args]) => args.threadId === "thr_executor");
    expect(sent.map(([args]) => args.input[0]!.text).join("\n")).toContain("it is no longer approved");
  });

  it.each(["manual", "background"])("leaves a card under a %s pause in place, and saves the plan", async (signal) => {
    const f = await setup();
    const task = f.working();
    f.pause(task.id, signal);
    f.save(task.id);
    expect(f.plans.head(task.id)).toMatchObject({ version: 2, state: "draft" });
    expect(f.status(task.id)).toBe("in_progress");
    expect(f.pauses(task.id)).toEqual([signal]);
    expect(f.stayed(task.id)).toEqual(["Work Board did not move EXA-1 from In Progress on plan v2 saved: the card is paused"]);
  });

  it.each(["held", "owner_question"])("moves a card in work that only has a %s signal", async (signal) => {
    const f = await setup();
    const task = f.working();
    f.pause(task.id, signal);
    f.save(task.id);
    expect(f.status(task.id)).toBe("planning");
  });

  it("opens no plan debt for a card that moves", async () => {
    const f = await setup("required");
    const task = f.working();
    f.save(task.id);
    f.approve(task.id);
    f.plans.setState(task.id, "changes_requested", owner);
    expect(f.status(task.id)).toBe("planning");
    expect(f.episodes(task.id)).toEqual([]);
  });

  it("says why the card stays without a valid Planning status, and opens its plan debt", async () => {
    const f = await setup("required");
    const task = f.working();
    f.noPlanningStatus();
    f.save(task.id);
    expect(f.status(task.id)).toBe("in_progress");
    expect(f.stayed(task.id)).toEqual(["Work Board did not move EXA-1 from In Progress on plan v2 saved: the project has no valid Planning status"]);
    expect(f.episodes(task.id)).toEqual([{ ended_at: null }]);
  });
});
