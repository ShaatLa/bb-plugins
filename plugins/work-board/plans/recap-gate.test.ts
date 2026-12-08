import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerDelegation } from "../delegate";
import { readExemption, writeExemption } from "../plan-exemption/record";
import type { PlanAuthor } from "../shared/contract";
import { evaluateRecapGate } from "./recap-gate";
import { createPlanStore } from "./store";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.dispose()));
});

const agent: PlanAuthor = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" };
const owner: PlanAuthor = { kind: "person", threadId: null, name: "Owner" };
const PLAN = "# Plan\n\n## Steps\nDo it.\n";
const GATE = { kind: "plugin", pluginId: "spawn-gate" } as const;
const ID = (n: number) => `thr_${n}`;

interface Options { on?: boolean; strict?: boolean; planning?: "off" | "optional" | "required"; gone?: string[]; failSend?: boolean }

function setup(options: Options = {}) {
  const gone = new Set(options.gone ?? []);
  const archived = new Set<string>();
  const sends: { threadId: string; text: string }[] = [];
  const spawns: unknown[] = [];
  const state = { failSend: options.failSend ?? false, errors: new Map<string, number>(), attempts: [] as string[], onSend: null as null | ((id: string) => void), environmentThread: "", environmentStatus: "destroyed", onEnvironment: null as null | (() => void) };
  const host = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      environments: { get: async () => { state.onEnvironment?.(); return { status: state.environmentStatus } as any; } },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (gone.has(threadId)) throw Object.assign(new Error("gone"), { code: "thread_not_found" });
          return makeThreadResponse({ id: threadId, status: "idle", ...(state.environmentThread === threadId ? { environmentId: "env_example" } : {}), ...(archived.has(threadId) ? { archivedAt: Date.now() } : {}) });
        },
        send: async (input: any) => {
          state.attempts.push(input.threadId);
          state.onSend?.(input.threadId);
          if (state.errors.has(input.threadId)) throw Object.assign(new Error("rejected"), { status: state.errors.get(input.threadId) });
          if (state.failSend) throw new Error("send failed");
          sends.push({ threadId: input.threadId, text: (input.input as { text: string }[]).map((part) => part.text).join("\n") });
          return {};
        },
        spawn: async (input: unknown) => { spawns.push(input); return { id: "thr_spawned" }; },
      },
    },
  });
  hosts.push(host);
  host.harness.sdk.stub("threads.queuedMessages.list", async () => []);
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  registerDelegation(host.bb, store);
  const db = host.bb.storage.database();
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  store.tasks.updateProject(project.id, { planning: options.planning ?? "required", strictPlanning: options.strict === false ? "off" : "on", requireRecapApproval: options.on === false ? "off" : "on", planExemptionPolicy: "lead_or_manager" });
  const plans = createPlanStore(db, store.tasks);
  const call = (method: string, input: Record<string, unknown>, caller?: { kind: "plugin"; pluginId: string }) =>
    host.harness.callRpc(method as never, input as never, caller ? ({ experimental_caller: caller } as never) : undefined) as Promise<any>;
  const task = store.tasks.createTask({ projectId: project.id, title: "Work", status: "todo" });
  const gate = (taskId = task.id) => evaluateRecapGate(db, store.tasks, taskId);
  const save = (taskId = task.id, body = PLAN, baseVersion = 0, editKind?: "defect" | "scope") =>
    call("saveTaskPlan", { taskId, op: "replace", baseVersion, body, summary: "Plan", author: agent, ...(editKind ? { editKind } : {}) });
  const approvePlan = (taskId = task.id) => plans.setState(taskId, "approved", owner);
  const recap = (text = "You get one table.", taskId = task.id) => call("setPlanRecap", { taskId, body: text, author: agent });
  /** `baselineRevision` is the revision the owner's diff was shown against; omitted, only the revision is checked. */
  const approve = (revision: number, taskId = task.id, baselineRevision?: number | null) =>
    call("acknowledgePlanRecap", { taskId, revision, ...(baselineRevision === undefined ? {} : { baselineRevision }), author: owner });
  const changes = (revision: number, comment: string, taskId = task.id) => call("requestPlanRecapChanges", { taskId, revision, comment, author: owner });
  /** A plan, approved by the critic, with Recap r1 set by the lead. */
  const ready = async () => { await save(); approvePlan(); await recap(); };
  const comments = (taskId = task.id) => store.tasks.listComments(taskId).map((comment) => ({ kind: comment.kind, body: comment.body }));
  /** The Overview state the owner and the lead read through getTaskPlan. */
  const plan = async (taskId = task.id) => {
    const { plan: head } = (await call("getTaskPlan", { taskId })) as { plan: { recap: { changesRequested: { revision: number; comment: string } | null; baselineRevision: number | null; baselineBody: string | null; gateApprovedRevision: number | null; refreshRequired: boolean } } };
    const recap = head.recap;
    return { changesRevision: recap.changesRequested?.revision ?? null, changesComment: recap.changesRequested?.comment ?? null, ackRevision: recap.baselineRevision, ackBody: recap.baselineBody, gateApprovedRevision: recap.gateApprovedRevision, refreshRequired: recap.refreshRequired };
  };
  const setProject = (changes: Record<string, unknown>) => store.tasks.updateProject(project.id, changes as never);
  return { ...host, store, db, project, plans, call, task, gate, save, approvePlan, recap, approve, changes, ready, comments, plan, sends, spawns, gone, archived, state, setProject };
}

describe("Overview gate state (getTaskPlan.recapGate)", () => {
  it("holds an Overview-only edit until a new Overview and owner approval, without an expiry", async () => {
    const f = setup({ strict: false });
    f.setProject({ overview: "on" });
    await f.ready();
    await f.approve(1);
    expect(f.gate()).toMatchObject({ blocked: false, reason: "approved" });
    expect(await f.save(f.task.id, `${PLAN}Expanded scope.\n`, 1)).toMatchObject({ ok: true });
    f.approvePlan();
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_refresh_required" });
    try {
      vi.setSystemTime(new Date(Date.now() + 30 * 86400_000));
      for (let retry = 0; retry < 2; retry++) {
        await expect(f.call("delegateToThread", { taskId: f.task.id, threadId: ID(1) })).rejects.toThrow(/Overview/);
      }
      await f.recap("The work now includes a second table.");
      expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_not_approved" });
      await f.approve(2);
      expect(f.gate()).toMatchObject({ blocked: false, reason: "approved" });
    } finally { vi.useRealTimers(); }
  });

  it("is off by default: nothing changes for a project that never turned it on", async () => {
    const f = setup({ on: false });
    expect(f.store.tasks.getProject(f.project.id)!.requireRecapApproval).toBe("off");
    expect(await f.call("getTaskPlan", { taskId: f.task.id })).toEqual({ plan: null, recapGate: { enabled: false, blocked: false, reason: "off", recapRevision: null, approvedRecapRevision: null } });
    await f.ready();
    expect(f.gate()).toMatchObject({ enabled: false, blocked: false, reason: "off", recapRevision: 1 });
    // The old behavior stays: launching to an existing thread is not held.
    await expect(f.call("delegateToThread", { taskId: f.task.id, threadId: ID(1) })).resolves.toEqual({ threadId: ID(1) });
  });

  it("describes the card's current state for plan null, a historical version request and a read after planning is turned off", async () => {
    const f = setup();
    expect(await f.call("getTaskPlan", { taskId: f.task.id })).toEqual({ plan: null, recapGate: { enabled: true, blocked: true, reason: "plan_not_approved", recapRevision: null, approvedRecapRevision: null } });
    await f.ready();
    await f.approve(1);
    await f.save(f.task.id, `${PLAN}More.\n`, 1, "defect");
    const old = await f.call("getTaskPlan", { taskId: f.task.id, version: 1 });
    expect(old.plan.requested.version).toBe(1);
    expect(old.recapGate).toMatchObject({ blocked: true, reason: "plan_not_approved", recapRevision: 1, approvedRecapRevision: 1 });
    // With planning off the setting answers planning_not_required instead of an error; with the setting off the refusal stays.
    f.setProject({ planning: "off" });
    expect(await f.call("getTaskPlan", { taskId: f.task.id })).toEqual({ plan: null, recapGate: { enabled: true, blocked: false, reason: "planning_not_required", recapRevision: 1, approvedRecapRevision: 1 } });
    f.setProject({ requireRecapApproval: "off" });
    await expect(f.call("getTaskPlan", { taskId: f.task.id })).rejects.toThrow(/planning is off/);
  });

  it("is off without Overview and does not apply to an epic or a card without an optional plan", async () => {
    const f = setup({ strict: false });
    expect(f.gate()).toMatchObject({ enabled: false, blocked: false, reason: "off" });
    f.setProject({ strictPlanning: "on" });
    const epic = f.store.tasks.createTask({ projectId: f.project.id, title: "Epic", type: "epic", status: "todo" });
    expect(f.gate(epic.id)).toMatchObject({ blocked: false, reason: "planning_not_required" });
    f.setProject({ planning: "optional" });
    expect(f.gate()).toMatchObject({ blocked: false, reason: "planning_not_required" });
    // A card with a plan is judged on it even under optional planning.
    await f.save();
    expect(f.gate()).toMatchObject({ blocked: true, reason: "plan_not_approved" });
  });

  it("walks a strict card from plan approval through the Overview to the owner's Approve", async () => {
    const f = setup();
    await f.save();
    expect(f.gate()).toMatchObject({ blocked: true, reason: "plan_not_approved" });
    f.approvePlan();
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_missing", recapRevision: null });
    await f.recap();
    expect(f.gate()).toEqual({ enabled: true, blocked: true, reason: "recap_not_approved", recapRevision: 1, approvedRecapRevision: null });
    expect(await f.approve(1)).toMatchObject({ ok: true });
    expect(f.gate()).toEqual({ enabled: true, blocked: false, reason: "approved", recapRevision: 1, approvedRecapRevision: 1 });
    // Clearing the Recap blocks; a new one needs its own Approve.
    await f.call("setPlanRecap", { taskId: f.task.id, body: null, author: agent });
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_missing", recapRevision: null, approvedRecapRevision: 1 });
    await f.recap("A new Overview.");
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_not_approved", recapRevision: 3 });
  });

  it("treats the recorded plan exemption as the only fast path, and the first plan clears it", async () => {
    const f = setup();
    writeExemption(f.db, f.task.id, { reason: "small change", byThreadId: ID(9), at: new Date().toISOString() });
    expect(f.gate()).toMatchObject({ blocked: false, reason: "fast_path", recapRevision: null });
    // A policy that no longer allows it leaves the gate blocked.
    f.setProject({ planExemptionPolicy: "off" });
    expect(f.gate()).toMatchObject({ blocked: true, reason: "plan_not_approved" });
    f.setProject({ planExemptionPolicy: "lead_or_manager" });
    expect(f.gate().reason).toBe("fast_path");
    await f.save();
    expect(readExemption(f.db, f.task.id)).toBeNull();
    expect(f.gate()).toMatchObject({ blocked: true, reason: "plan_not_approved" });
    // Another card without the persisted exemption is still held.
    const other = f.store.tasks.createTask({ projectId: f.project.id, title: "Other", status: "todo" });
    expect(f.gate(other.id)).toMatchObject({ blocked: true, reason: "plan_not_approved" });
  });

  it("never lets an acknowledgement from before the opt-in or while the gate was off stand in for an Approve", async () => {
    const f = setup({ on: false });
    await f.ready();
    expect(await f.approve(1)).toMatchObject({ ok: true });
    expect((await f.plan())).toMatchObject({ ackRevision: 1, gateApprovedRevision: null });
    f.setProject({ requireRecapApproval: "on" });
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_not_approved", approvedRecapRevision: null });
    // The display shows the acknowledgement as not approved, and the first explicit Approve records a decision although the revision was acknowledged.
    expect((await f.call("getTaskPlan", { taskId: f.task.id })).plan.recap).toMatchObject({ acknowledged: true, approved: false, approvalRequired: true, waiting: true });
    const result = await f.approve(1);
    expect(result).toMatchObject({ ok: true });
    expect((await f.plan())).toMatchObject({ gateApprovedRevision: 1 });
    expect(f.gate()).toMatchObject({ blocked: false, reason: "approved" });
    // A repeat changes nothing.
    const before = f.comments().length;
    await f.approve(1);
    expect(f.comments().length).toBe(before);
  });
});

describe("scope and defect amendments", () => {
  it("scope: even after the critic approves the changed plan the gate waits for a refreshed Overview and a new Approve", async () => {
    const f = setup();
    await f.ready();
    await f.approve(1);
    expect(f.gate().reason).toBe("approved");
    await f.save(f.task.id, `${PLAN}New part.\n`, 1, "scope");
    expect((await f.plan()).refreshRequired).toBe(true);
    expect(f.gate()).toMatchObject({ blocked: true, reason: "plan_not_approved" });
    f.approvePlan();
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_refresh_required", recapRevision: 1, approvedRecapRevision: 1 });
    // The old Recap cannot be approved again while a refresh is owed.
    expect(await f.approve(1)).toMatchObject({ ok: false, error: { code: "plan_state", message: expect.stringMatching(/scope change/) } });
    await f.recap("The refreshed Overview.");
    expect((await f.plan()).refreshRequired).toBe(false);
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_not_approved", recapRevision: 2, approvedRecapRevision: 1 });
    await f.approve(2);
    expect(f.gate()).toEqual({ enabled: true, blocked: false, reason: "approved", recapRevision: 2, approvedRecapRevision: 2 });
  });

  it("defect: the Overview revision and the owner's Approve stay, only the critic is awaited again", async () => {
    const f = setup();
    await f.ready();
    await f.approve(1);
    await f.save(f.task.id, `${PLAN}Fix.\n`, 1, "defect");
    expect((await f.plan()).refreshRequired).toBe(false);
    expect(f.gate()).toMatchObject({ blocked: true, reason: "plan_not_approved", recapRevision: 1, approvedRecapRevision: 1 });
    expect((await f.call("getTaskPlan", { taskId: f.task.id })).plan.recap).toMatchObject({ approved: true });
    f.approvePlan();
    expect(f.gate()).toEqual({ enabled: true, blocked: false, reason: "approved", recapRevision: 1, approvedRecapRevision: 1 });
  });

  it("a scope edit made while the setting is off still owes the Overview a refresh when the owner opts in", async () => {
    const f = setup({ on: false });
    await f.ready();
    await f.approve(1);
    await f.save(f.task.id, `${PLAN}New part.\n`, 1, "scope");
    f.approvePlan();
    expect((await f.plan()).refreshRequired).toBe(true);
    f.setProject({ requireRecapApproval: "on" });
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_refresh_required" });
  });
});

describe("Approve and Changes needed", () => {
  it("refuses Approve before the critic approved the plan, an agent author and a stale revision, with the gate on", async () => {
    const f = setup();
    await f.save();
    await f.recap();
    expect(await f.approve(1)).toMatchObject({ ok: false, error: { code: "plan_state", message: expect.stringMatching(/not approved yet/) } });
    f.approvePlan();
    expect(await f.call("acknowledgePlanRecap", { taskId: f.task.id, revision: 1, author: agent })).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await f.approve(2)).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    expect(await f.changes(2, "x")).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    expect(await f.call("requestPlanRecapChanges", { taskId: f.task.id, revision: 1, comment: "x", author: agent })).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect((await f.plan()).gateApprovedRevision).toBeNull();
  });

  it("cannot send Changes needed without a comment, puts the comment on the card, blocks until a fresh Approve and is idempotent", async () => {
    const f = setup();
    await f.ready();
    for (const blank of ["", "  \n "]) expect(await f.changes(1, blank)).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await f.changes(1, `key sk-proj-${"a".repeat(30)}`)).toMatchObject({ ok: false, error: { code: "secret_detected" } });
    expect((await f.plan()).changesRevision).toBeNull();
    expect(f.comments().some((comment) => /changes needed/.test(comment.body))).toBe(false);
    await f.approve(1);
    expect(await f.changes(1, "Say what is out of scope.")).toMatchObject({ ok: true });
    expect(f.comments().filter((comment) => comment.kind === "user" && /^Overview r1: changes needed\n\nSay what is out of scope\.$/.test(comment.body))).toHaveLength(1);
    // The objection took the approval back, and it blocks.
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_changes_requested", approvedRecapRevision: null });
    expect((await f.call("getTaskPlan", { taskId: f.task.id })).plan.recap).toMatchObject({ approved: false, waiting: false, changesRequested: { revision: 1, comment: "Say what is out of scope." } });
    const count = f.comments().length;
    await f.changes(1, "Say what is out of scope.");
    expect(f.comments().length).toBe(count);
    // Another comment corrects the first; a new Recap revision ignores the old objection; the owner may change his mind with an Approve.
    await f.changes(1, "Also the UI.");
    expect((await f.plan()).changesComment).toBe("Also the UI.");
    await f.recap("Updated.");
    expect(f.gate()).toMatchObject({ blocked: true, reason: "recap_not_approved", recapRevision: 2 });
    await f.changes(2, "Still no.");
    await f.approve(2);
    expect((await f.plan())).toMatchObject({ changesRevision: null, gateApprovedRevision: 2 });
    expect(f.gate().reason).toBe("approved");
  });

  it("approves the revision with the difference shown: a stale pair is refused and records nothing, the current pair is retried without a second approval", async () => {
    const f = setup();
    const head = () => f.plans.head(f.task.id)!.recap!;
    await f.ready();
    expect(await f.approve(1, f.task.id, null)).toMatchObject({ ok: true });
    expect(head()).toMatchObject({ approved: true, baselineRevision: 1, baselineBody: "You get one table." });
    for (const text of ["Two.", "Three."]) await f.recap(text);
    // Changes needed on r3 takes the approval of r1 away at most; it never moves the baseline the owner read.
    expect(await f.changes(3, "Shorter.")).toMatchObject({ ok: true });
    expect(head()).toMatchObject({ revision: 3, baselineRevision: 1, baselineBody: "You get one table.", approved: false });
    await f.recap("Four.");
    const comments = f.comments().length;
    // A view that showed r4 against r2 (or against nothing) is stale: nothing is approved, nothing is written to the card.
    for (const shown of [2, null]) expect(await f.approve(4, f.task.id, shown)).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    expect((await f.plan()).gateApprovedRevision).toBe(1);
    expect(f.comments()).toHaveLength(comments);
    // The current pair approves, moves the baseline to what was approved and tells the lead once.
    expect(await f.approve(4, f.task.id, 1)).toMatchObject({ ok: true });
    expect((await f.plan())).toMatchObject({ gateApprovedRevision: 4, ackRevision: 4, ackBody: "Four." });
    const approved = f.comments();
    expect(approved.filter((entry) => /^Overview r4 approved by /.test(entry.body))).toHaveLength(1);
    // A retry from the same view is now the old pair; the new view's pair is a no-op that writes nothing more.
    expect(await f.approve(4, f.task.id, 1)).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    expect(await f.approve(4, f.task.id, 4)).toMatchObject({ ok: true });
    expect(f.comments()).toEqual(approved);
    expect(head()).toMatchObject({ approved: true, baselineRevision: 4, baselineBody: "Four." });
  });

  it("works with the gate off too: the comment lands on the card and nothing is gated", async () => {
    const f = setup({ on: false });
    await f.ready();
    expect(await f.changes(1, "Please rewrite.")).toMatchObject({ ok: true });
    expect(f.gate()).toMatchObject({ enabled: false, blocked: false });
    expect(f.comments().some((comment) => comment.body.includes("Please rewrite."))).toBe(true);
  });
});

describe("notices of the owner's decision", () => {
  const attach = (f: ReturnType<typeof setup>, threadId: string, role: string) => f.call("taskThreadsAttach", { taskId: f.task.id, threadId, role }, GATE);

  it("tells the lead on Approve and the planner on Changes needed, once per decision", async () => {
    const f = setup();
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    await f.approve(1);
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0]).toMatchObject({ threadId: ID(1) });
    expect(f.sends[0]!.text).toMatch(/approved Overview r1/);
    expect(f.sends[0]!.text).toContain("Ready for work: the plan is approved and the owner approved Overview r1.");
    expect(f.sends[0]!.text).toContain("Next, start the executor when the remaining start conditions allow it.");
    // A duplicate sends nothing more.
    await f.approve(1);
    expect(f.sends).toHaveLength(1);
    await f.changes(1, "Cut the UI part.");
    expect(f.sends).toHaveLength(2);
    expect(f.sends[1]).toMatchObject({ threadId: ID(2) });
    expect(f.sends[1]!.text).toMatch(/asked for changes to Overview r1/);
    expect(f.sends[1]!.text).toContain("Cut the UI part.");
    await f.changes(1, "Cut the UI part.");
    expect(f.sends).toHaveLength(2);
  });

  it("fall back from an unavailable or former lead to the newest planner and then to the project's manager", async () => {
    const f = setup();
    f.db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(f.project.id, ID(8), new Date().toISOString());
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    await attach(f, ID(3), "planner");
    f.db.prepare("UPDATE task_threads SET attached_at='2020-01-01T00:00:00.000Z' WHERE thread_id=?").run(ID(2));
    f.gone.add(ID(1));
    await f.approve(1);
    // Approve skips planners and goes to the manager.
    expect(f.sends.map((send) => send.threadId)).toEqual([ID(8)]);
    f.gone.add(ID(3));
    f.gone.add(ID(2));
    await f.changes(1, "One more thing.");
    expect(f.sends.map((send) => send.threadId)).toEqual([ID(8), ID(8)]);
  });

  it("falls through rejected roles once and stops on an unconfirmed response", async () => {
    const f = setup();
    f.db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(f.project.id, ID(8), new Date().toISOString());
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    f.state.errors.set(ID(2), 403);
    f.state.errors.set(ID(1), 400);
    await f.changes(1, "Fix this.");
    expect(f.state.attempts).toEqual([ID(2), ID(1), ID(8)]);
    expect(f.sends.map((send) => send.threadId)).toEqual([ID(8)]);
    expect((await f.plan()).changesComment).toBe("Fix this.");
    expect(f.comments().filter((comment) => comment.body.includes("was rejected"))).toHaveLength(2);
    f.state.attempts.length = 0;
    f.state.errors.set(ID(1), 503);
    await f.approve(1);
    expect(f.state.attempts).toEqual([ID(1)]);
    expect(f.comments().some((comment) => comment.body.includes("was not confirmed"))).toBe(true);
  });

  it("selects the newest available planner and falls back when planners are detached, archived or gone", async () => {
    const f = setup();
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    await attach(f, ID(3), "planner");
    f.db.prepare("UPDATE task_threads SET attached_at='2020-01-01T00:00:00.000Z' WHERE thread_id=?").run(ID(2));
    f.archived.add(ID(3));
    await f.changes(1, "First.");
    expect(f.sends.at(-1)?.threadId).toBe(ID(2));
    f.gone.add(ID(2));
    await f.changes(1, "Second.");
    expect(f.sends.at(-1)?.threadId).toBe(ID(1));
    f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND role='planner'").run(f.task.id);
    await f.changes(1, "Third.");
    expect(f.sends.at(-1)?.threadId).toBe(ID(1));
  });

  it("stops after all definite failures and deduplicates a manager who is also the lead", async () => {
    const f = setup();
    f.db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(f.project.id, ID(1), new Date().toISOString());
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    f.state.errors.set(ID(2), 403);
    f.state.errors.set(ID(1), 403);
    await f.changes(1, "Fix all.");
    expect(f.state.attempts).toEqual([ID(2), ID(1)]);
    expect(f.sends).toHaveLength(0);
    expect((await f.plan()).changesComment).toBe("Fix all.");
  });

  it.each([408, 499, 500])("does not fall back after an uncertain %s response", async (status) => {
    const f = setup();
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    f.state.errors.set(ID(2), status);
    await f.changes(1, "Fix it.");
    expect(f.state.attempts).toEqual([ID(2)]);
    expect((await f.plan()).changesComment).toBe("Fix it.");
  });

  it("drops a replaced decision after a failed attempt", async () => {
    const f = setup();
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    f.state.errors.set(ID(2), 403);
    f.state.onSend = () => f.db.prepare("UPDATE task_plans SET recap_changes_comment=? WHERE task_id=?").run("Replaced.", f.task.id);
    await f.changes(1, "Fix it.");
    expect(f.state.attempts).toEqual([ID(2)]);
    expect(f.sends).toHaveLength(0);
  });

  it("falls back after an environment preflight rejection", async () => {
    const f = setup();
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(42), "planner");
    f.state.environmentThread = ID(42);
    await f.changes(1, "Fix it.");
    expect(f.state.attempts).toEqual([ID(1)]);
    expect(f.comments().some((comment) => comment.body.includes(`planner ${ID(42)} was rejected`))).toBe(true);
  });

  it("drops a decision replaced during preflight without sending a fallback", async () => {
    const f = setup();
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(42), "planner");
    f.state.environmentThread = ID(42);
    f.state.onEnvironment = () => f.db.prepare("UPDATE task_plans SET recap_changes_comment=? WHERE task_id=?").run("Replaced.", f.task.id);
    await f.changes(1, "Fix it.");
    expect(f.state.attempts).toEqual([]);
  });

  it("skips a planner detached during preflight and selects the next available planner", async () => {
    const f = setup();
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    await attach(f, ID(42), "planner");
    f.db.prepare("UPDATE task_threads SET attached_at='2020-01-01T00:00:00.000Z' WHERE thread_id=?").run(ID(2));
    f.state.environmentThread = ID(42);
    f.state.environmentStatus = "ready";
    f.state.onEnvironment = () => f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND thread_id=?").run(f.task.id, ID(42));
    await f.changes(1, "Fix it.");
    expect(f.state.attempts).toEqual([ID(2)]);
    expect(f.sends.map((send) => send.threadId)).toEqual([ID(2)]);
  });

  it("sends approval to the manager after a rejected lead", async () => {
    const f = setup();
    f.db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(f.project.id, ID(8), new Date().toISOString());
    await f.ready();
    await attach(f, ID(1), "lead");
    await attach(f, ID(2), "planner");
    f.state.errors.set(ID(1), 403);
    await f.approve(1);
    expect(f.state.attempts).toEqual([ID(1), ID(8)]);
    expect(f.sends.map((send) => send.threadId)).toEqual([ID(8)]);
  });

  it("write a failed or impossible delivery on the card and never undo the decision", async () => {
    const f = setup();
    await f.ready();
    expect(await f.approve(1)).toMatchObject({ ok: true });
    expect(f.comments().some((comment) => /no lead or manager session is available/.test(comment.body))).toBe(true);
    await attach(f, ID(1), "lead");
    f.state.failSend = true;
    expect(await f.changes(1, "Fix it.")).toMatchObject({ ok: true });
    expect(f.comments().some((comment) => /telling the session failed|was not confirmed/.test(comment.body))).toBe(true);
    expect((await f.plan())).toMatchObject({ changesRevision: 1, gateApprovedRevision: null });
  });

  it("send no Approve notice while the gate is off", async () => {
    const f = setup({ on: false });
    await f.ready();
    await attach(f, ID(1), "lead");
    await f.approve(1);
    expect(f.sends).toHaveLength(0);
  });
});

describe("Work Board launches", () => {
  const blockedText = /cannot start executor, designer or QA work yet.*Overview approval is required/;

  it("refuses a new session, a dispatch to an existing thread and an executor queue start while held, and allows them once approved", async () => {
    const f = setup();
    const preset = f.store.tasks.createPreset({ name: "Worker", providerId: "claude-code", modelId: "claude-sonnet-5", reasoningLevel: "high", serviceTier: null, permissionMode: "full", environmentKind: "project-default", baseBranch: null, machineId: null, instructions: "", builtin: false });
    await expect(f.call("delegate", { taskId: f.task.id, presetId: preset.id })).rejects.toThrow(blockedText);
    await expect(f.call("delegateToThread", { taskId: f.task.id, threadId: ID(1) })).rejects.toThrow(blockedText);
    expect(f.spawns).toHaveLength(0);
    expect(f.sends).toHaveLength(0);
    await f.ready();
    await expect(f.call("delegateToThread", { taskId: f.task.id, threadId: ID(1) })).rejects.toThrow(/presses Approve on Overview r1/);
    await f.approve(1);
    await expect(f.call("delegateToThread", { taskId: f.task.id, threadId: ID(1) })).resolves.toEqual({ threadId: ID(1) });
    expect(f.sends.some((send) => send.threadId === ID(1))).toBe(true);
    // The approval is taken back: the next start is held again.
    await f.changes(1, "Wait.");
    await expect(f.call("delegateToThread", { taskId: f.task.id, threadId: ID(2) })).rejects.toThrow(/asked for changes to Overview r1/);
  });

  it("does not hold the same card when the project turns the gate off", async () => {
    const f = setup();
    await expect(f.call("delegateToThread", { taskId: f.task.id, threadId: ID(1) })).rejects.toThrow(blockedText);
    f.setProject({ requireRecapApproval: "off" });
    await expect(f.call("delegateToThread", { taskId: f.task.id, threadId: ID(1) })).resolves.toEqual({ threadId: ID(1) });
  });
});
