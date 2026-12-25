import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlanReviewFlow, registerHandlers } from "../api";
import { createDod, readDod } from "../dod/store";
import { sweepAutoDispatch } from "../queue/auto-dispatch";
import { autoDispatchEnabled } from "../queue/auto-settings";
import { autoFixture, resetAuto, restoreAuto, BB_PROJECT, LEAD_A, MANAGER } from "../queue/auto-fixture";
import { resetReminderMemory } from "../queue/idle-reminder";
import { sweepStartQueues } from "../queue/start-queue";
import { START_QUEUE } from "../queue/store";
import { fixtures } from "../schedule/fixture";
import { recoverScheduledStarts } from "../schedule/service";
import { createStructuredStore } from "../structured/store";
import { setTriageEnabled, writeTriage } from "../triage/store";
import type { PlanAuthor, TaskQuestion } from "../shared/contract";
import { advancePipelines } from "./advance";
import { decomposeCard } from "./decompose";
import { registerPlanDefectTool } from "./defect";

const owner: PlanAuthor = { kind: "person", name: "You", threadId: null };
const agent = (threadId: string): PlanAuthor => ({ kind: "agent", name: "Agent", threadId });
const pack = { scope: ["plugins/a"], files: [{ path: "plugins/a/index.ts", mode: "change" as const, contracts: [] }], uiComponents: [], sources: [] };
const subcard = (title: string, dependsOn: number[] = []) => ({ title, description: `${title} details`, dod: ["It works"], dependsOn });

beforeEach(() => { resetAuto(); resetReminderMemory(); });
afterEach(async () => {
  restoreAuto();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

type Start = { role: string; threadId: string };
/** `hang`: the launcher reserves and never answers, as when the plugin restarts under it. */
type Launch = "attach" | "lost" | "no_start" | "stopped" | "hang";

/** A tracker with triage, planning and plan freeze on, one triaged Planning card in the start queue and a launcher that attaches each role. */
async function setup(options: { triage?: boolean; planFreeze?: "on" | "off"; maxPlanIterations?: number | null; critical?: boolean; card?: boolean } = {}) {
  const f = autoFixture();
  f.world.capability = "present";
  f.limit(null);
  f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
  f.harness.sdk.stub("threads.archive", async ({ threadId }: { threadId: string }) => { f.hosts.set(threadId, { ...f.hosts.get(threadId), archived: true }); return { ok: true } as never; });
  const started: Start[] = [];
  /** How the next launches end; an attach unless a test queues something else. */
  const next: Launch[] = [];
  const hung: { attemptId: string; reservationId: string }[] = [];
  let seq = 0;
  f.world.startV2 = async (input) => {
    const key = input.args[input.args.indexOf("--card") + 1]!;
    const builderRole = input.args[input.args.indexOf("--role") + 1]!;
    const task = f.store.tasks.getTask(f.db.prepare<[string], { id: string }>("SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE p.prefix || '-' || t.number = ?").get(key)!.id)!;
    const outcome = next.shift() ?? "attach";
    if (outcome === "no_start") return { outcome: "refused", reasonCode: "scope_mismatch", retryable: true, message: "held" };
    const reserved = await f.gateCall("activeCards.reserve.v1", {
      attemptId: `att_${input.workBoardLaunchId}`, taskId: task.id, bbProjectId: input.projectId, parentThreadId: input.parentThreadId,
      role: builderRole === "discovery" ? "scout" : builderRole, workBoardLaunchId: input.workBoardLaunchId,
    }) as { status: string; attemptId: string; reservationId: string; message?: string };
    if (reserved.status !== "reserved") return { outcome: "refused", reasonCode: "scope_mismatch", retryable: true, message: reserved.message ?? "held" };
    if (outcome === "lost") throw new Error("socket closed");
    if (outcome === "hang") {
      hung.push(reserved);
      return new Promise<never>(() => {});
    }
    const threadId = `thr_${builderRole}_${++seq}`;
    f.hosts.set(threadId, { project: input.projectId, parent: input.parentThreadId, status: "active", ...(outcome === "stopped" ? { archived: true } : {}) });
    await f.gateCall("activeCards.settle.v1", { attemptId: reserved.attemptId, reservationId: reserved.reservationId, outcome: outcome === "stopped" ? "child_stopped" : "child_confirmed", threadId });
    started.push({ role: builderRole, threadId });
    return { outcome: "success", result: { dryRun: false, threadId } };
  };
  f.store.tasks.updateProject(f.tracker.id, { planning: "optional", planFreeze: options.planFreeze ?? "on", maxPlanIterations: options.maxPlanIterations === undefined ? 3 : options.maxPlanIterations });
  setTriageEnabled(f.db, f.tracker.id, options.triage ?? true);
  const api = registerHandlers(f.bb, f.store);
  const review = createPlanReviewFlow(f.bb, f.store);
  const questionStore = createStructuredStore(f.bb, f.store);
  const triage = (taskId: string, critical = options.critical ?? false) =>
    writeTriage(f.db, taskId, { route: "planning", critical, reason: "large change", byThreadId: MANAGER, at: new Date(Date.now() - 1000).toISOString() });
  const card = f.card("Big change", "todo");
  if (options.card !== false) {
    triage(card.id);
    await f.addLeadless(card);
  }
  f.auto(true);
  expect(autoDispatchEnabled(f.db, f.tracker.id)).toBe(true);
  /** One round of the plugin's passes: the queue sweep and dispatcher, then what the pipeline owes. */
  const tick = async (times = 1) => {
    for (let n = 0; n < times; n++) {
      await f.sweep();
      await advancePipelines(f.bb, f.store);
    }
  };
  const roles = () => started.map((row) => row.role);
  const thread = (role: string) => started.filter((row) => row.role === role).at(-1)!.threadId;
  /** A session's turn ends; until then it counts as at work. */
  const end = (threadId: string) => f.hosts.set(threadId, { ...f.hosts.get(threadId), status: "idle" });
  const savePack = (threadId = thread("discovery"), taskId = card.id) => api.saveContextPack({ taskId, pack, author: { kind: "agent", threadId, name: "Agent" } });
  const planVersion = () => f.db.prepare<[string], { version: number; state: string }>("SELECT version, state FROM task_plans WHERE task_id=?").get(card.id);
  const savePlan = async (threadId = thread("planner"), body = "Plan") => {
    const baseVersion = planVersion()?.version ?? 0;
    const result = await f.call("saveTaskPlan", { taskId: card.id, op: "replace", baseVersion, author: agent(threadId), summary: "Plan", body: `${body} ${baseVersion + 1}`, ...(baseVersion ? { editKind: "defect" } : {}) });
    expect(result).toMatchObject({ ok: true });
  };
  const approve = async () => {
    const result = await review.approve(card.id, agent(thread("critic")), undefined, planVersion()!.version);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    end(thread("critic"));
  };
  const reject = async () => {
    const version = planVersion()!.version;
    expect(review.addNote({ taskId: card.id, by: agent(thread("critic")), version, body: "Not enough" })).toMatchObject({ ok: true });
    expect(await review.sendFeedback(card.id, agent(thread("critic")), version)).toMatchObject({ ok: true });
  };
  const questions = async () => ((await f.call("listQuestions", { taskId: card.id })) as { questions: TaskQuestion[] }).questions;
  const open = async () => (await questions()).filter((question) => !question.answeredBy);
  const answer = async (option = 0) => {
    const [question] = await open();
    await f.call("answerQuestion", { questionId: question!.id, revision: question!.revision, selectedOptionIds: [question!.options[option]!.id] });
  };
  const ask = async (threadId: string, kind: "decision" | "check" = "decision") => questionStore.handlers.createQuestion({ taskId: card.id, kind, askedByThread: threadId, prompt: "Which way?", mode: "single", options: kind === "check" ? [] : ["A", "B"], ...(kind === "check" ? { steps: ["Open the mockup"] } : {}) });
  const comments = () => f.store.tasks.listComments(card.id).filter((comment) => comment.kind === "system" && comment.body.startsWith("Planning:")).map((comment) => comment.body);
  const archived = () => started.filter((row) => f.hosts.get(row.threadId)?.archived).map((row) => row.role);
  const queuedRow = (taskId = card.id) => f.queued().find((row) => row.task_id === taskId);
  /** Discovery, the planner and the critic up to a plan in review. */
  const toReview = async () => {
    await tick();
    await savePack();
    end(thread("discovery"));
    await tick(2);
    await savePlan();
    end(thread("planner"));
    await tick(2);
    expect(planVersion()).toMatchObject({ state: "in_review" });
  };
  return { ...f, api, review, task: card, triage, tick, started, next, hung, roles, thread, end, savePack, savePlan, planVersion, approve, reject, questions, open, answer, ask, comments, archived, queuedRow, toReview };
}

describe("steps", () => {
  it("runs discovery, the planner and the critic in three sessions and hands the card to a lead", async () => {
    const f = await setup();
    await f.tick(2);
    expect(f.roles()).toEqual(["discovery"]);
    expect(f.status(f.task)).toBe("planning");
    expect(f.queuedRow()).toMatchObject({ thread_id: START_QUEUE });

    await f.savePack();
    await f.tick(2);
    expect(f.roles()).toEqual(["discovery"]);
    f.end(f.thread("discovery"));
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner"]);
    expect(f.archived()).toEqual(["discovery"]);
    expect(f.sendBodies(f.thread("planner")).filter((body) => body.includes("plan decompose"))).toHaveLength(1);

    await f.savePlan();
    await f.tick(2);
    expect(f.roles()).toEqual(["discovery", "planner"]);
    f.end(f.thread("planner"));
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner", "critic"]);
    expect(f.planVersion()).toMatchObject({ state: "in_review", version: 1 });
    expect(f.sendBodies(f.thread("planner")).filter((body) => body.includes("plan decompose"))).toHaveLength(1);
    expect(f.roles()).not.toContain("lead");
    expect(f.queuedRow()).toMatchObject({ thread_id: START_QUEUE });
  });

  it("does not advance on a Context Pack saved by another session", async () => {
    const f = await setup();
    await f.tick();
    await f.savePack("thr_other");
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery"]);
  });

  it.each([["a lost launch response", "lost"], ["a stopped child", "stopped"]] as const)("starts no second step after %s", async (_name, outcome) => {
    const f = await setup();
    f.next.push(outcome);
    await f.tick(4);
    expect(f.launches()).toHaveLength(1);
  });

  it("survives a restart between a launch and its attach", async () => {
    const f = await setup();
    f.next.push("hang");
    void f.sweep();
    await vi.waitFor(() => expect(f.hung).toHaveLength(1));
    // A new instance on the same database: it recovers the launch in flight and holds nothing of the old passes.
    const restarted = { ...f.bb };
    recoverScheduledStarts(f.db);
    for (let n = 0; n < 2; n++) {
      await sweepStartQueues(restarted, () => undefined, Date.now, f.store);
      await advancePipelines(restarted, f.store);
      await sweepAutoDispatch(restarted, f.store);
    }
    expect(f.launches()).toHaveLength(1);

    f.hosts.set("thr_late", { project: BB_PROJECT, parent: MANAGER, status: "active" });
    expect(await f.gateCall("activeCards.settle.v1", { attemptId: f.hung[0]!.attemptId, reservationId: f.hung[0]!.reservationId, outcome: "child_confirmed", threadId: "thr_late" })).toMatchObject({ status: "attached" });
    await f.savePack("thr_late");
    f.end("thr_late");
    for (let n = 0; n < 2; n++) {
      await advancePipelines(restarted, f.store);
      await sweepAutoDispatch(restarted, f.store);
    }
    expect(f.roles()).toEqual(["planner"]);
    expect(f.launches()).toHaveLength(2);
  });

  it("asks the owner when a child stopped before it attached", async () => {
    const f = await setup();
    f.next.push("stopped");
    await f.tick(3);
    expect(await f.open()).toHaveLength(1);
  });

  it("retries a start that is confirmed not to have happened", async () => {
    const f = await setup();
    f.next.push("no_start");
    await f.tick();
    f.db.prepare("UPDATE scheduled_starts SET retry_after='2000-01-01T00:00:00.000Z'").run();
    await f.tick(2);
    expect(f.roles()).toEqual(["discovery"]);
    expect(f.launches()).toHaveLength(2);
  });

  it.each(["between sweeps", "while the refusal is in flight"])("tells the manager about a refused description, starts the next card and retries after an edit %s", async (when) => {
    const f = await setup();
    const other = f.card("Small change", "todo");
    await f.addLeadless(other);
    const launch = f.world.startV2!;
    const edit = async () => {
      // Later than the claim of the refused launch.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await f.call("updateTask", { taskId: f.task.id, description: "Scope: plugins/a/" });
    };
    let refused = false;
    f.world.startV2 = async (input) => {
      if (refused || !input.args.includes(f.task.key)) return launch(input);
      refused = true;
      if (when === "while the refusal is in flight") await edit();
      return { outcome: "refused", reasonCode: "builder:invalid_scope", retryable: false, message: "Add one card line such as Scope: plugins/example/." };
    };
    const told = () => f.sendBodies(MANAGER).filter((body) => body.includes("Add one card line such as Scope"));
    await f.tick(3);
    expect(told()).toHaveLength(1);
    expect(await f.open()).toEqual([]);
    expect(f.roles()).toContain("lead");
    if (when === "between sweeps") {
      expect(f.roles()).toEqual(["lead"]);
      expect(f.queued()).toEqual([{ task_id: f.task.id, thread_id: START_QUEUE }]);
      await f.tick(3);
      expect(f.launches()).toHaveLength(2);
      await edit();
      await f.tick(2);
    }
    // The same step, with no queue move, answer or manual start.
    expect(f.roles().sort()).toEqual(["discovery", "lead"]);
    expect(f.launches()).toHaveLength(3);
    expect(told()).toHaveLength(1);
    expect(await f.open()).toEqual([]);
  });

  it("does not hold the next card while a step is at work", async () => {
    const f = await setup();
    const other = f.card("Small change", "todo");
    await f.addLeadless(other);
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "lead"]);
  });

  it("starts an ordinary lead on a tracker without the planning session roles", async () => {
    const f = await setup();
    f.db.prepare("INSERT INTO session_roles(project_id, roles, revision, updated_at) VALUES (?, ?, 1, ?)")
      .run(f.tracker.id, JSON.stringify([{ key: "lead", label: "Lead" }, { key: "planner", label: "Planner" }, { key: "critic", label: "Critic" }]), new Date().toISOString());
    await f.tick(2);
    expect(f.roles()).toEqual(["lead"]);
  });

  it.each([
    ["triage off", { triage: false }],
    ["plan freeze off", { planFreeze: "off" as const }],
    ["no version limit", { maxPlanIterations: null }],
  ])("starts an ordinary lead with %s", async (_name, options) => {
    const f = await setup(options);
    await f.tick(2);
    expect(f.roles()).toEqual(["lead"]);
  });
});

describe("an urgent planning launch", () => {
  it("keeps its place in line while its own launch is admitted", async () => {
    const f = await setup();
    f.limit(1);
    f.store.tasks.updateTask(f.task.id, { priority: "urgent" });
    const other = f.card("Other", "todo");
    f.store.tasks.updateTask(other.id, { priority: "urgent" });
    await f.addLead(other, LEAD_A);
    await f.tick();
    // Spawn Gate admitted it into the one slot, although another urgent card waits below it.
    expect(f.roles()).toEqual(["discovery"]);
  });
});

describe("Ready for Dev", () => {
  it("freezes the approved plan, ends the sessions and starts the lead", async () => {
    const f = await setup();
    await f.toReview();
    await f.approve();
    await f.tick(3);
    expect(f.planVersion()).toMatchObject({ state: "approved" });
    expect(f.roles()).toEqual(["discovery", "planner", "critic", "lead"]);
    expect(f.status(f.task)).toBe("in_progress");
    expect(f.queuedRow()).toBeUndefined();
    expect(f.archived()).toEqual(["discovery", "planner", "critic"]);
    for (const role of ["discovery", "planner", "critic"]) expect(f.hosts.get(f.thread(role))?.parent).toBe(MANAGER);
    expect(f.hosts.get(f.thread("lead"))?.parent).toBeNull();
    expect(f.harness.sdk.callsTo("threads.update")).toHaveLength(1);
    expect(f.comments().filter((body) => body.includes("Ready for Dev"))).toHaveLength(1);
    expect(await f.questions()).toEqual([]);
  });

  it("keeps a confirmed lead attached when removing its parent fails and logs the reason", async () => {
    const f = await setup({ triage: false });
    f.harness.sdk.stub("threads.update", async () => { throw new Error("host rejected update"); });
    await f.tick(2);
    expect(f.roles()).toEqual(["lead"]);
    const lead = f.thread("lead");
    expect(f.hosts.get(lead)?.parent).toBe(MANAGER);
    expect(f.store.tasks.listTaskThreads(f.task.id)).toEqual(expect.arrayContaining([expect.objectContaining({ threadId: lead, role: "lead" })]));
    expect(f.harness.logEntries).toContainEqual({ level: "warn", message: `Could not remove the parent of launched lead ${lead}: host rejected update` });
  });

  const startInstructions = (f: Awaited<ReturnType<typeof setup>>) =>
    [f.thread("planner"), MANAGER].flatMap((thread) => f.sendBodies(thread)).filter((body) => body.includes("Start the work as planned"));

  it("does not tell the planner to start the work when the critic approves", async () => {
    const f = await setup();
    await f.toReview();
    await f.approve();
    expect(startInstructions(f)).toEqual([]);
  });

  it.each([
    ["approvePlan", (f: Awaited<ReturnType<typeof setup>>) => f.call("approvePlan", { taskId: f.task.id, author: owner })],
    ["setTaskPlanState", (f: Awaited<ReturnType<typeof setup>>) => f.call("setTaskPlanState", { taskId: f.task.id, state: "approved", author: owner })],
  ])("refuses the owner's approval through %s of a critical plan until the critic approves that version", async (_name, approve) => {
    const f = await setup({ critical: true });
    const refused = async () => {
      expect(await approve(f)).toMatchObject({ ok: false, error: { code: "plan_state", message: expect.stringContaining("critic has not approved") } });
      await f.tick(2);
      expect(f.roles()).not.toContain("lead");
    };
    await f.tick();
    await f.savePack();
    f.end(f.thread("discovery"));
    await f.tick(2);
    await f.savePlan();
    await refused();
    expect(f.planVersion()).toMatchObject({ state: "draft" });
    f.end(f.thread("planner"));
    await f.tick(2);
    await refused();
    expect(f.planVersion()).toMatchObject({ state: "in_review" });
    await f.approve();
    expect(await approve(f)).toMatchObject({ ok: true });
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner", "critic", "lead"]);
  });

  it.each([
    ["approvePlan", (f: Awaited<ReturnType<typeof setup>>) => f.call("approvePlan", { taskId: f.task.id, author: owner })],
    ["setTaskPlanState", (f: Awaited<ReturnType<typeof setup>>) => f.call("setTaskPlanState", { taskId: f.task.id, state: "approved", author: owner })],
  ])("does not tell the planner to start the work when the owner approves through %s", async (_name, approve) => {
    const f = await setup({ critical: true });
    await f.toReview();
    await f.approve();
    expect(await approve(f)).toMatchObject({ ok: true, deliveries: [] });
    expect(f.planVersion()).toMatchObject({ state: "approved" });
    expect(startInstructions(f)).toEqual([]);
  });

  it("keeps a critical card without a lead until the owner approves", async () => {
    const f = await setup({ critical: true });
    await f.toReview();
    await f.approve();
    expect(f.planVersion()).toMatchObject({ state: "in_review" });
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner", "critic"]);
    expect(await f.open()).toEqual([]);
    expect(await f.call("setTaskPlanState", { taskId: f.task.id, state: "approved", author: owner })).toMatchObject({ ok: true });
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner", "critic", "lead"]);
  });

  it("sends a plan with requested changes back to the critic", async () => {
    const f = await setup();
    await f.toReview();
    await f.reject();
    await f.savePlan();
    await f.tick(2);
    expect(f.planVersion()).toMatchObject({ state: "in_review", version: 2 });
    expect(f.roles()).toEqual(["discovery", "planner", "critic"]);
  });
});

describe("Blocked", () => {
  it("asks at the configured fifth version, not the third", async () => {
    const f = await setup({ maxPlanIterations: 5 });
    await f.toReview();
    for (let version = 1; version <= 5; version++) {
      expect(f.planVersion()).toMatchObject({ state: "in_review", version });
      await f.reject();
      expect(await f.open()).toHaveLength(version === 5 ? 1 : 0);
      if (version < 5) {
        await f.savePlan();
        await f.tick(2);
      }
    }
    f.end(f.thread("critic"));
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner", "critic"]);
    expect(f.archived()).toEqual(["discovery", "planner", "critic"]);
  });
  it.each(["discovery", "planner", "critic"] as const)("asks the owner once when the %s ends without its output, then retries", async (step) => {
    const f = await setup();
    await f.tick();
    if (step !== "discovery") { await f.savePack(); f.end(f.thread("discovery")); await f.tick(2); }
    if (step === "critic") { await f.savePlan(); f.end(f.thread("planner")); await f.tick(2); }
    expect(await f.open()).toEqual([]);
    f.end(f.thread(step));
    await f.tick(3);
    expect(await f.open()).toHaveLength(1);
    expect(f.comments().filter((body) => body.includes("Blocked"))).toHaveLength(1);
    expect(f.archived()).toContain(step);
    const before = f.started.length;
    await f.tick(2);
    expect(f.started).toHaveLength(before);

    await f.answer(0);
    await f.tick(3);
    expect(f.roles().at(-1)).toBe(step);
    expect(f.started).toHaveLength(before + 1);
    expect(f.sentTo(MANAGER)).toBe(0);
  });

  /** bb leaves a queued message out of the queue while it tries to dispatch it; a held one is put back, a free one starts its turn. */
  function claim(f: Awaited<ReturnType<typeof setup>>, threadId: string) {
    const index = f.threads.rows.findIndex((row) => row.threadId === threadId);
    expect(index).toBeGreaterThanOrEqual(0);
    const [row] = f.threads.rows.splice(index, 1);
    const requeue = () => { f.threads.rows.push(row!); };
    return { requeue, deliver: () => { requeue(); f.threads.dispatchRow(row!); } };
  }

  it("waits while the requested changes are held for the planner, then sends v2 to the critic", async () => {
    const f = await setup();
    await f.toReview();
    const planner = f.thread("planner");
    f.threads.sendMode = "queue";
    await f.reject();
    await f.tick(2);
    const held = claim(f, planner);
    await f.tick(2);
    expect(await f.open()).toEqual([]);
    expect(f.archived()).not.toContain("planner");
    held.requeue();
    await f.tick(2);

    claim(f, planner).deliver();
    f.threads.sendMode = "inline";
    f.hosts.set(planner, { ...f.hosts.get(planner), status: "active" });
    await f.savePlan();
    f.end(planner);
    await f.tick(2);
    expect(f.planVersion()).toMatchObject({ state: "in_review", version: 2 });
    expect(f.roles()).toEqual(["discovery", "planner", "critic"]);
    expect(await f.open()).toEqual([]);
  });

  it.each(["planner", "critic"] as const)("judges a %s only after its message reached it", async (step) => {
    const f = await setup();
    await f.tick();
    await f.savePack();
    f.end(f.thread("discovery"));
    if (step === "critic") { await f.tick(2); await f.savePlan(); f.end(f.thread("planner")); }
    f.threads.sendMode = "queue";
    await f.tick(2);
    const session = f.thread(step);
    const held = claim(f, session);
    f.end(session);
    await f.tick(2);
    expect(await f.open()).toEqual([]);
    expect(f.archived()).not.toContain(step);

    held.deliver();
    await f.tick(2);
    expect(await f.open()).toHaveLength(1);
  });

  /** A critic's turn ends without a verdict on the version after `rejected` refusals; the owner retries. */
  async function retriedReview(rejected: number) {
    const f = await setup();
    await f.toReview();
    for (let n = 0; n < rejected; n++) { await f.reject(); await f.savePlan(); await f.tick(2); }
    const first = f.thread("critic");
    f.end(first);
    await f.tick(3);
    await f.answer(0);
    await f.tick(3);
    expect(f.thread("critic")).not.toBe(first);
    expect(f.roles()).toEqual(["discovery", "planner", "critic", "critic"]);
    expect(f.planVersion()).toMatchObject({ state: "in_review", version: rejected + 1 });
    return f;
  }

  it("retries an unfinished review at the version limit with the saved version", async () => {
    const f = await retriedReview(2);
    expect(f.review.setState(f.task.id, agent(f.thread("critic")), 3, [1, 2], "resolved")).toMatchObject({ ok: true });
    await f.approve();
    await f.tick(3);
    expect(f.planVersion()).toMatchObject({ state: "approved", version: 3 });
    expect(f.roles().at(-1)).toBe("lead");
    expect(await f.open()).toEqual([]);
  });

  it("starts a planner when the replacing critic asks for changes", async () => {
    const f = await retriedReview(0);
    await f.reject();
    f.end(f.thread("critic"));
    await f.tick(3);
    expect(f.roles().at(-1)).toBe("planner");
    expect(f.sendBodies(f.thread("planner")).join("\n")).toContain("has changes requested");
    await f.savePlan();
    f.end(f.thread("planner"));
    await f.tick(3);
    expect(f.planVersion()).toMatchObject({ state: "in_review", version: 2 });
    expect(f.roles().filter((role) => role === "critic")).toHaveLength(2);
    expect(f.sentTo(MANAGER)).toBe(0);
  });

  it("submits the saved draft to a new critic when the first one stopped before it attached", async () => {
    const f = await setup();
    await f.tick();
    await f.savePack();
    f.end(f.thread("discovery"));
    await f.tick(2);
    await f.savePlan();
    f.end(f.thread("planner"));
    f.next.push("stopped");
    await f.tick(3);
    await f.answer(0);
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner", "critic", "critic"]);
    expect(f.planVersion()).toMatchObject({ state: "in_review", version: 1 });
  });

  it("records that the card was blocked when the owner answers before a sweep", async () => {
    const f = await setup();
    await f.tick();
    await f.savePack();
    f.end(f.thread("discovery"));
    await f.tick(2);
    await f.ask(f.thread("planner"));
    await f.answer(0);
    await f.tick(3);
    expect(f.comments().filter((body) => body.includes("Blocked"))).toHaveLength(1);
    expect(f.roles()).toEqual(["discovery", "planner", "planner"]);
  });

  it.each(["discovery", "planner", "critic"] as const)("asks the owner when the %s can never start, lets the next card pass and retries", async (step) => {
    const f = await setup();
    const real = f.world.startV2!;
    f.world.startV2 = async (input) => input.args[input.args.indexOf("--role") + 1] === step
      ? { outcome: "refused", reasonCode: "unsupported", retryable: false, message: "No such role." }
      : real(input);
    const other = f.card("Small change", "todo");
    await f.addLeadless(other);
    await f.tick();
    if (step !== "discovery") { await f.savePack(); f.end(f.thread("discovery")); await f.tick(2); }
    if (step === "critic") { await f.savePlan(); f.end(f.thread("planner")); }
    await f.tick(3);
    expect(await f.open()).toHaveLength(1);
    expect(f.queuedRow(other.id)).toBeUndefined();
    f.world.startV2 = real;
    await f.answer(0);
    await f.tick(3);
    expect(f.roles().at(-1)).toBe(step);
    if (step === "critic") expect(f.planVersion()).toMatchObject({ state: "in_review", version: 1 });
  });

  it("stays blocked when the owner takes the card", async () => {
    const f = await setup();
    await f.tick();
    f.end(f.thread("discovery"));
    await f.tick(3);
    await f.answer(1);
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery"]);
    expect(await f.open()).toEqual([]);
  });

  it.each(["decision", "check"] as const)("ends the sessions on the planner's %s and plans again after the answer without telling the manager", async (kind) => {
    const f = await setup();
    await f.tick();
    await f.savePack();
    f.end(f.thread("discovery"));
    await f.tick(2);
    const planner = f.thread("planner");
    await f.ask(planner, kind);
    f.end(planner);
    await f.tick(3);
    expect(f.archived()).toEqual(["discovery", "planner"]);
    expect(f.roles()).toEqual(["discovery", "planner"]);
    await f.answer(0);
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner", "planner"]);
    expect(f.thread("planner")).not.toBe(planner);
    expect(f.sentTo(MANAGER)).toBe(0);
  });

  /** Three versions rejected: the third refusal opens the version-limit question. */
  async function exhausted() {
    const f = await setup();
    await f.toReview();
    await f.reject();
    await f.savePlan();
    await f.tick(2);
    await f.reject();
    await f.savePlan();
    await f.tick(2);
    await f.reject();
    f.end(f.thread("critic"));
    expect(await f.open()).toHaveLength(1);
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner", "critic"]);
    expect(f.archived()).toEqual(["discovery", "planner", "critic"]);
    expect(f.sentTo(MANAGER)).toBe(0);
    return f;
  }

  it.each([["allows more versions", 0], ["cuts the plan to the minimum", 2]])("plans again when the owner %s", async (_name, option) => {
    const f = await exhausted();
    await f.answer(option);
    await f.tick(3);
    expect(f.roles().at(-1)).toBe("planner");
    await f.savePlan();
    f.end(f.thread("planner"));
    await f.tick(3);
    expect(f.roles().at(-1)).toBe("critic");
    expect(f.planVersion()).toMatchObject({ state: "in_review", version: 4 });
    expect(f.sentTo(MANAGER)).toBe(0);
  });

  it("leaves the version limit of a card with a lead as it was: the hold stays and the lead and manager are told", async () => {
    const f = await setup({ card: false });
    f.triage(f.task.id);
    f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: LEAD_A, presetName: "Lead", title: "Lead", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(f.task.id, LEAD_A);
    for (let version = 1; version <= 3; version++) {
      await f.savePlan(LEAD_A);
      await f.call("setTaskPlanState", { taskId: f.task.id, state: "changes_requested", author: owner });
    }
    const [question] = await f.open();
    expect(question!.options[1]!.label).toContain("The manager splits it");
    await f.answer(1);
    expect(await f.call("getPlanIterationHolds", { projectId: f.tracker.id })).toMatchObject({ holds: [{ taskId: f.task.id }] });
    await vi.waitFor(() => {
      expect(f.sentTo(LEAD_A)).toBeGreaterThan(0);
      expect(f.sentTo(MANAGER)).toBeGreaterThan(0);
    });
  });

  it("asks the new planner to split the card when the owner chooses a split", async () => {
    const f = await exhausted();
    await f.answer(1);
    await f.tick(3);
    expect(f.roles().at(-1)).toBe("planner");
    expect(f.sendBodies(f.thread("planner")).join("\n")).toContain("decompose it instead");
    expect(decomposeCard(f.bb, f.store, { taskId: f.task.id, cards: [subcard("One"), subcard("Two")], callerThread: f.thread("planner") })).toHaveLength(2);
    expect(f.sentTo(MANAGER)).toBe(0);
  });

  it("closes the card when the owner says not to do it", async () => {
    const f = await exhausted();
    await f.answer(3);
    await f.tick(3);
    expect(f.status(f.task)).toBe("canceled");
    expect(f.roles()).toEqual(["discovery", "planner", "critic"]);
    expect(f.sentTo(MANAGER)).toBe(0);
  });
});

describe("Decomposed", () => {
  async function planning(epic = false) {
    const f = await setup();
    const parent = epic ? f.store.tasks.createTask({ projectId: f.tracker.id, title: "Larger goal", type: "epic" }) : null;
    if (parent) f.store.tasks.updateTask(f.task.id, { epicId: parent.id });
    f.store.tasks.updateTask(f.task.id, { description: "Original goal" });
    await f.tick();
    await f.savePack();
    f.end(f.thread("discovery"));
    await f.tick(2);
    return { ...f, parent };
  }
  const split = (f: Awaited<ReturnType<typeof planning>>, cards: unknown = [subcard("One"), subcard("Two", [0])], callerThread = f.thread("planner")) =>
    decomposeCard(f.bb, f.store, { taskId: f.task.id, cards, callerThread });
  const blockers = (f: Awaited<ReturnType<typeof planning>>, taskId: string) =>
    f.db.prepare<[string], { blocking_task_id: string }>("SELECT blocking_task_id FROM task_dependencies WHERE task_id=?").all(taskId).map((row) => row.blocking_task_id).sort();
  const byKey = (f: Awaited<ReturnType<typeof planning>>, key: string) =>
    f.store.tasks.listTasks({ projectId: f.tracker.id }).find((task) => task.key === key)!;

  it("turns the card into an epic of dependent subcards and keeps its criteria in the description", async () => {
    const f = await planning();
    const before = f.card("Before", "todo"), after = f.card("After", "todo");
    f.db.prepare("UPDATE projects SET dod_enabled=1 WHERE id=?").run(f.tracker.id);
    f.store.transaction(() => createDod(f.db, f.store.tasks, f.task.id, ["The whole change ships"], false, "You"));
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?),(?,?)").run(f.task.id, before.id, after.id, f.task.id);
    const [one, two] = split(f).map((key) => byKey(f, key));
    const epic = f.store.tasks.getTask(f.task.id)!;
    expect(epic.type).toBe("epic");
    expect(epic.description).toContain("Original goal");
    expect(epic.description).toContain("The whole change ships");
    expect(readDod(f.db, f.task.id)).toBeNull();
    expect(readDod(f.db, one!.id)?.items.map((item) => item.text)).toEqual(["It works"]);
    expect(one).toMatchObject({ epicId: f.task.id, status: "backlog" });
    expect(two).toMatchObject({ epicId: f.task.id, status: "backlog" });
    expect(blockers(f, one!.id)).toEqual([before.id]);
    expect(blockers(f, two!.id)).toEqual([before.id, one!.id].sort());
    expect(blockers(f, after.id)).toEqual([f.task.id]);
    expect(f.queuedRow()).toBeUndefined();
    f.end(f.thread("planner"));
    await f.tick(3);
    expect(f.roles()).toEqual(["discovery", "planner"]);
    expect(f.archived()).toEqual(["discovery", "planner"]);
  });

  it("puts the subcards of an epic's card into that epic and cancels the original", async () => {
    const f = await planning(true);
    const before = f.card("Before", "todo"), after = f.card("After", "todo");
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?),(?,?)").run(f.task.id, before.id, after.id, f.task.id);
    const keys = split(f);
    const [one, two] = keys.map((key) => byKey(f, key));
    const original = f.store.tasks.getTask(f.task.id)!;
    expect(original.status).toBe("canceled");
    expect(original.description).toContain(`Split into ${keys.join(", ")}.`);
    expect(one).toMatchObject({ epicId: f.parent!.id });
    expect(two).toMatchObject({ epicId: f.parent!.id });
    expect(blockers(f, after.id)).toEqual([one!.id, two!.id].sort());
    expect(blockers(f, two!.id)).toEqual([before.id, one!.id].sort());
    expect(f.queuedRow()).toBeUndefined();
  });

  it("refuses another caller, a bad size, a cycle and a card with subtasks", async () => {
    const f = await planning();
    expect(() => split(f, undefined, f.thread("discovery"))).toThrow(/planner/i);
    expect(() => split(f, [subcard("One")])).toThrow();
    expect(() => split(f, [subcard("1"), subcard("2"), subcard("3"), subcard("4"), subcard("5")])).toThrow();
    expect(() => split(f, [subcard("One", [1]), subcard("Two", [0])])).toThrow(/cycle/i);
    f.store.tasks.createTask({ projectId: f.tracker.id, title: "Part", parentTaskId: f.task.id });
    expect(() => split(f)).toThrow(/subtask/i);
    expect(f.queuedRow()).toBeDefined();
    expect(f.store.tasks.getTask(f.task.id)!.type).not.toBe("epic");
  });
});

describe("development plan defects", () => {
  it.each(["lead", "review"])("returns from %s to a fresh planner and critic", async (reporter) => {
    const f = await setup();
    await f.toReview();
    await f.reject();
    await f.savePlan();
    f.db.prepare("UPDATE task_plan_notes SET state='resolved' WHERE task_id=?").run(f.task.id);
    await f.tick(2);
    await f.approve();
    await f.tick(3);
    const lead = f.thread("lead"), reviewer = "thr_code_review", impl = "thr_implementation";
    f.hosts.set(reviewer, { parent: lead, status: "active" });
    f.hosts.set(impl, { parent: lead, status: "active" });
    for (const [threadId, role] of [[reviewer, "review"], [impl, "impl"]] as const) {
      f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId, title: `${f.task.key} ${role}: work`, presetName: "Agent", liveStatus: "working", linkOrigin: "manual" });
      f.db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id=?").run(role, f.task.id, threadId);
    }
    f.harness.sdk.stub("threads.list", async () => { throw new Error("child listing unavailable"); });
    const stopped: string[] = [];
    f.harness.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => { stopped.push(threadId); f.end(threadId); return { ok: true }; });
    registerPlanDefectTool(f.bb, f.store);
    const call = (caller: string, version = 2) => f.harness.callAgentTool("work_board_report_plan_defect", { key: f.task.key, version, missed: "Missing contract", failure: "The transition fails" }, { threadId: caller } as never);
    // Development often starts with the card left in Planning, and a question of its own may be open.
    if (reporter === "lead") {
      f.store.tasks.updateTask(f.task.id, { status: "planning" });
      await f.ask(lead);
    }
    expect(await call("thr_other")).toMatchObject({ isError: true });
    expect(await call(lead, 1)).toMatchObject({ isError: true });
    const waiting = f.card("Waiting", "todo");
    await f.addLeadless(waiting);
    const told = () => f.sendBodies(MANAGER).filter(body => body.includes("The transition fails"));
    const response = await call(reporter === "lead" ? lead : reviewer);
    expect((response as { isError?: boolean }).isError, JSON.stringify(response)).toBeFalsy();
    expect(stopped.sort()).toEqual([lead, impl].sort());
    expect(f.status(f.task)).toBe("planning");
    expect(f.planVersion()).toEqual({ version: 2, state: "changes_requested" });
    // First in the queue, ahead of the card nobody started, and the manager is told why once.
    expect(f.queued()).toEqual([{ task_id: f.task.id, thread_id: START_QUEUE }, { task_id: waiting.id, thread_id: START_QUEUE }]);
    expect(await call(reporter === "lead" ? lead : reviewer)).toMatchObject({ isError: true });
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain(f.task.key);
    expect(told()[0]).toContain("Missing contract");
    expect(f.store.tasks.listTaskThreads(f.task.id).find(x => x.threadId === lead)).toMatchObject({ historicalLead: true });
    const show = await f.harness.runCli(["show", f.task.key, "--with-plan", "--json"]);
    expect(show.exitCode, show.stderr).toBe(0);
    const data = JSON.parse(show.stdout);
    expect(data.contextPack.pack).toEqual(pack);
    expect(data.defectReport.text).toContain("Missing contract");
    expect(data.defectReport.text).toContain("The transition fails");
    await f.tick(3);
    // The pipeline still waits for an open question's answer before it starts the planner.
    if (reporter === "lead") {
      expect(f.roles().filter(role => role === "planner")).toHaveLength(1);
      await f.answer();
      await f.tick(3);
    }
    expect(f.roles().filter(role => role === "planner")).toHaveLength(2);
    expect(f.queuedRow()).toMatchObject({ thread_id: START_QUEUE });
    expect(f.sendBodies(f.thread("planner")).join("\n")).toContain("--kind defect");
    await f.savePlan();
    f.end(f.thread("planner"));
    await f.tick(3);
    expect(f.planVersion()).toEqual({ version: 3, state: "in_review" });
    expect(f.roles().filter(role => role === "critic")).toHaveLength(2);
    await f.approve();
    expect(f.db.prepare("SELECT defect_comment_id FROM task_triage WHERE task_id=?").get(f.task.id)).toEqual({ defect_comment_id: null });
  });

  it("keeps the plan defect when the reported version is approved again", async () => {
    const f = await setup();
    await f.toReview();
    await f.approve();
    await f.tick(3);
    f.harness.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => { f.end(threadId); return { ok: true }; });
    registerPlanDefectTool(f.bb, f.store);
    await f.harness.callAgentTool("work_board_report_plan_defect", { key: f.task.key, version: 1, missed: "Missing contract", failure: "Transition fails" }, { threadId: f.thread("lead") } as never);
    expect(await f.call("approvePlan", { taskId: f.task.id, author: owner })).toMatchObject({ ok: true });
    expect(f.db.prepare("SELECT defect_comment_id FROM task_triage WHERE task_id=?").get(f.task.id)).toEqual({ defect_comment_id: expect.any(String) });
  });

  it("holds an exhausted plan until the owner's decision and resumes with a new planner", async () => {
    const f = await setup();
    await f.toReview();
    await f.reject();
    await f.savePlan();
    f.db.prepare("UPDATE task_plan_notes SET state='resolved' WHERE task_id=?").run(f.task.id);
    await f.tick(2);
    await f.reject();
    await f.savePlan();
    f.db.prepare("UPDATE task_plan_notes SET state='resolved' WHERE task_id=?").run(f.task.id);
    await f.tick(2);
    await f.approve();
    await f.tick(3);
    const lead = f.thread("lead");
    f.harness.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => { f.end(threadId); return { ok: true }; });
    registerPlanDefectTool(f.bb, f.store);
    const result = await f.harness.callAgentTool("work_board_report_plan_defect", { key: f.task.key, version: 3, missed: "Missing contract", failure: "Transition fails" }, { threadId: lead } as never);
    expect((result as { isError?: boolean }).isError, JSON.stringify(result)).toBeFalsy();
    expect(await f.open()).toHaveLength(1);
    await f.tick(3);
    expect(f.roles().filter(role => role === "planner")).toHaveLength(1);
    expect(f.planVersion()).toEqual({ version: 3, state: "changes_requested" });
    await f.answer();
    await f.tick(3);
    expect(f.roles().filter(role => role === "planner")).toHaveLength(2);
    await f.savePlan();
    expect(f.planVersion()).toEqual({ version: 4, state: "draft" });
  });
});
