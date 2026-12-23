import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BB_PROJECT, GATE, LEAD_A, MANAGER, autoFixture, resetAuto, restoreAuto } from "../queue/auto-fixture";
import { autoCardBlock, unassignedCandidateSkip } from "../queue/auto-eligibility";
import { dispatchProject } from "../queue/auto-dispatch";
import { fixtures } from "../schedule/fixture";
import { writeExemption, planExemptionActive } from "../plan-exemption/record";
import { PLAN_EXEMPTION_AUTHORIZE_TOOL } from "../plan-exemption/service";
import { registerPlanExemptionAuthorizeTool } from "../plan-exemption/tool";
import { registerProjectSettingAuthorizeTool } from "../config/manager-settings-tool";
import { AUTHORIZE_SETTING_TOOL } from "../config/manager-settings";
import { computeOccupancy } from "../active-limit/occupancy";
import { registerTriageTool, TRIAGE_TOOL } from "./tool";

beforeEach(() => resetAuto());
afterEach(async () => {
  restoreAuto();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

const REVIEWER = "thr_reviewer";
const PLAN = "# Plan\n\n## Steps\nDo it.\n";
const answer = (result: unknown) => (typeof result === "string" ? result : (result as { content: { text: string }[] }).content[0]!.text);

/** A project with triage on, automatic dispatch active and plans required, or as `planning` says. */
async function setup(planning: "off" | "optional" | "required" = "required") {
  const f = autoFixture();
  registerTriageTool(f.bb, f.store);
  registerProjectSettingAuthorizeTool(f.bb, f.store);
  registerPlanExemptionAuthorizeTool(f.bb, f.store);
  f.hosts.set(REVIEWER, { parent: null });
  if (planning !== "off") f.store.tasks.updateProject(f.tracker.id, { planning });
  f.store.tasks.updateProject(f.tracker.id, { planExemptionPolicy: "manager" });
  f.auto(true);
  const run = async (argv: string[], threadId = MANAGER) => f.harness.runCli(argv, { threadId });
  const ok = async (argv: string[], threadId?: string) => {
    const result = await run(argv, threadId);
    expect(result, result.stderr + result.stdout).toMatchObject({ exitCode: 0 });
    return result.stdout;
  };
  const authorizeTriageOff = (threadId = MANAGER) => f.harness.callAgentTool(AUTHORIZE_SETTING_TOOL, { project: f.tracker.prefix, key: "triage", value: "off" }, { threadId } as never);
  const setTriage = async (value: "on" | "off") => {
    const reference = value === "off" ? /--authorization (\S+)/.exec(answer(await authorizeTriageOff()))![1]! : undefined;
    return ok(["config", "set", "triage", value, "--project", f.tracker.prefix, ...(reference ? ["--authorization", reference] : [])]);
  };
  await setTriage("on");
  const triage = async (key: string, route: "fast_track" | "planning", extra: Record<string, unknown> = {}, caller = MANAGER) =>
    f.harness.callAgentTool(TRIAGE_TOOL, { key, route, reason: "Small, well understood", ...extra }, { threadId: caller } as never);
  const triaged = async (key: string, route: "fast_track" | "planning", extra: Record<string, unknown> = {}) => {
    const result = await triage(key, route, extra);
    expect((result as { isError?: boolean }).isError, answer(result)).toBeFalsy();
  };
  const refused = async (key: string, route: "fast_track" | "planning", why: RegExp, extra: Record<string, unknown> = {}, caller = MANAGER) => {
    const before = snapshot(key);
    const result = await triage(key, route, extra, caller);
    expect(result).toMatchObject({ isError: true });
    expect(answer(result)).toMatch(why);
    expect(snapshot(key)).toEqual(before);
  };
  const id = (key: string) => f.store.tasks.getTaskByKey(key)!.id;
  const rows = (sql: string, ...args: unknown[]) => f.db.prepare(sql).all(...(args as never[])) as Record<string, unknown>[];
  const snapshot = (key: string) => ({
    record: rows("SELECT route, critical FROM task_triage WHERE task_id=?", id(key)),
    exemption: rows("SELECT reason FROM task_plan_exemptions WHERE task_id=?", id(key)),
    queued: rows("SELECT thread_id FROM task_queue WHERE task_id=?", id(key)),
    comments: f.store.tasks.listComments(id(key)).length,
  });
  const comments = (key: string) => f.store.tasks.listComments(id(key)).filter((comment) => comment.kind === "system").map((comment) => comment.body);
  const status = (key: string) => f.store.tasks.getTask(id(key))!.status;
  const attachLead = (key: string, threadId = LEAD_A) => f.gateCall("taskThreadsAttach", { taskId: id(key), threadId, role: "lead" });
  return { ...f, run, ok, setTriage, authorizeTriageOff, triage, triaged, refused, id, rows, snapshot, comments, status, attachLead };
}

describe("triage", () => {
  it("records both routes with the queue entry, the exemption and the history, and leaves the current state alone", async () => {
    const f = await setup();
    const fast = f.card("Fix a typo", "todo"), planned = f.card("Add a feature", "backlog" as never);
    f.db.prepare("UPDATE tasks SET progress_note='Initial state', progress_kind='ready', progress_updated_at='2000-01-01T00:00:00.000Z', progress_updated_by='Lead' WHERE id=?").run(fast.id);
    const before = f.store.tasks.getTask(fast.id)!;
    await f.triaged(fast.key, "fast_track");
    await f.triaged(planned.key, "planning", { critical: true });

    expect(f.snapshot(fast.key)).toMatchObject({ record: [{ route: "fast_track", critical: 0 }], exemption: [{ reason: "Small, well understood" }], queued: [{ thread_id: "start" }] });
    expect(f.snapshot(planned.key)).toMatchObject({ record: [{ route: "planning", critical: 1 }], exemption: [], queued: [{ thread_id: "start" }] });
    expect(f.comments(fast.key)).toContain(`Triage: ${fast.key} → Fast Track by @thread:${MANAGER}: Small, well understood; plan exemption recorded`);
    expect(f.comments(planned.key)).toContain(`Triage: ${planned.key} → Planning (critical) by @thread:${MANAGER}: Small, well understood`);
    const after = f.store.tasks.getTask(fast.id)!;
    expect(before.progressKind).toBe("ready");
    expect([after.progressNote, after.progressKind, after.progressUpdatedAt, after.status]).toEqual([before.progressNote, "ready", before.progressUpdatedAt, "todo"]);

    const list = await f.ok(["queue", "list", "--all", "--project", f.tracker.prefix]);
    expect(list).toContain(`${fast.key} · Fix a typo (todo) [fast track]`);
    expect(list).toContain(`${planned.key} · Add a feature (backlog) [planning]`);
    const { entries } = (await f.call("projectQueueList", { projectId: f.tracker.id })) as { entries: { route?: string }[] };
    expect(entries.map((entry) => entry.route)).toEqual(["fast_track", "planning"]);
  });

  it("moves a card to the other route, removing the exemption", async () => {
    const f = await setup();
    const card = f.card("Changed my mind", "todo");
    await f.triaged(card.key, "fast_track");
    await f.triaged(card.key, "planning");
    expect(f.snapshot(card.key)).toMatchObject({ record: [{ route: "planning" }], exemption: [], queued: [{ thread_id: "start" }] });
    expect(f.comments(card.key).at(-1)).toContain("plan exemption cleared");
  });

  it("refuses what it must and changes nothing", async () => {
    const f = await setup();
    const card = f.card("Example", "todo");
    await f.refused(card.key, "fast_track", /only the manager/, {}, LEAD_A);
    await f.refused(card.key, "fast_track", /critical card takes the planning route/, { critical: true });
    await f.refused(card.key, "planning", /needs a reason/, { reason: "  " });

    await f.setTriage("off");
    await f.refused(card.key, "planning", /triage is off/);
    await f.setTriage("on");

    f.auto(false);
    await f.refused(card.key, "planning", /automatic dispatch is not active/);
    f.auto(true);

    const started = f.card("Started", "todo");
    f.db.prepare("UPDATE tasks SET status='in_progress' WHERE id=?").run(started.id);
    await f.refused(started.key, "planning", /already started/);
    const led = f.card("Led", "todo");
    f.store.tasks.upsertTaskThread({ taskId: led.id, threadId: LEAD_A, title: "Lead", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(led.id);
    await f.refused(led.key, "planning", /already has a lead/);
    const waiting = f.card("Queued for a lead", "todo");
    await f.addLead(waiting, LEAD_A);
    await f.refused(waiting.key, "planning", /is queued for thr_lead_a/);

    f.store.tasks.updateProject(f.tracker.id, { planExemptionPolicy: "off" });
    await f.refused(card.key, "fast_track", /plan exemptions are off/);

    const approved = f.card("Approved", "todo");
    f.db.prepare("INSERT INTO task_plans(task_id,format,version,body,state,updated_at,author_kind,author_name) VALUES (?,'markdown',1,'Plan','approved',?,'agent','Agent')").run(approved.id, new Date().toISOString());
    await f.refused(approved.key, "planning", /already has an approved plan/);
  });

  it("lets any agent turn triage on, and only the manager's authorization turns it off", async () => {
    const f = await setup();
    const set = (value: string, threadId: string) => f.run(["config", "set", "triage", value, "--project", f.tracker.prefix], threadId);
    const enabled = async () => (await f.ok(["config", "get", "triage", "--project", f.tracker.prefix])).trim();

    const refused = await set("off", REVIEWER);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain("triage is turned off by the project manager. The manager prepares a one-use authorization");
    expect(refused.stderr + refused.stdout).not.toContain("owner uses");
    expect(await f.authorizeTriageOff(REVIEWER)).toMatchObject({ isError: true });
    expect(await enabled()).toContain("on");

    await f.setTriage("off");
    expect(await enabled()).toContain("off");
    expect((await set("on", REVIEWER)).exitCode).toBe(0);
    expect(await enabled()).toContain("on");
  });

  it("refuses Fast Track while the project has no usable development status", async () => {
    const f = await setup();
    const card = f.card("Example", "todo");
    f.store.tasks.updateProject(f.tracker.id, { statuses: [{ id: "backlog", name: "Backlog" }, { id: "todo", name: "Todo" }, { id: "done", name: "Done" }, { id: "canceled", name: "Canceled" }] as never, workflowPolicy: { planningStatus: null, inProgressStatus: null, reviewStatus: null, testingStatus: null } as never });
    await f.refused(card.key, "fast_track", /no usable open development status/);
    expect(f.snapshot(card.key)).toMatchObject({ record: [], exemption: [], queued: [] });
  });

  it("takes a Fast Track card to In progress when that column comes before Planning", async () => {
    const f = await setup();
    const card = f.card("Example", "todo");
    const statuses = f.store.tasks.getProject(f.tracker.id)!.statuses!;
    const planning = statuses.find((status) => status.id === "planning")!, rest = statuses.filter((status) => status !== planning);
    rest.splice(rest.findIndex((status) => status.id === "in_progress") + 1, 0, planning);
    f.store.tasks.updateProject(f.tracker.id, { statuses: rest });
    f.db.prepare("UPDATE tasks SET status='planning' WHERE id=?").run(card.id);
    await f.triaged(card.key, "fast_track");
    expect(await f.attachLead(card.key)).not.toMatchObject({ ok: false });
    expect(f.status(card.key)).toBe("in_progress");
  });

  it("keeps a critical card out of work until the owner approves, also with Todo and Planning after In progress", async () => {
    const f = await setup("optional");
    const card = f.card("Risky change", "todo");
    const statuses = f.store.tasks.getProject(f.tracker.id)!.statuses!;
    const early = statuses.filter((status) => status.id === "todo" || status.id === "planning"), rest = statuses.filter((status) => !early.includes(status));
    rest.splice(rest.findIndex((status) => status.id === "in_progress") + 1, 0, ...early);
    f.store.tasks.updateProject(f.tracker.id, { planning: "optional", statuses: rest, workflowPolicy: { ...f.store.tasks.getProject(f.tracker.id)!.workflowPolicy, planningStatus: "planning" } as never });
    await f.triaged(card.key, "planning", { critical: true });
    const move = () => f.run(["update", card.key, "--status", "in_progress"]);
    expect((await move()).stderr).toContain("only after the owner approves");
    expect(await f.attachLead(card.key)).not.toMatchObject({ ok: false });
    expect(f.status(card.key)).toBe("planning");
    expect((await move()).stderr).toContain("only after the owner approves");
    expect(f.status(card.key)).toBe("planning");
  });

  it("keeps a critical card out of work from a marked status and into a work column listed before In progress", async () => {
    const f = await setup("optional");
    const statuses = f.store.tasks.getProject(f.tracker.id)!.statuses!.map((status) => (status.id === "todo" ? { ...status, requiresApprovedPlan: true } : status));
    const review = statuses.find((status) => status.id === "in_review")!, rest = statuses.filter((status) => status !== review);
    rest.splice(rest.findIndex((status) => status.id === "in_progress"), 0, review);
    f.store.tasks.updateProject(f.tracker.id, { statuses: rest });
    const card = f.card("Risky change", "todo");
    await f.triaged(card.key, "planning", { critical: true });
    const refused = async (to: string) => {
      const before = f.status(card.key);
      const result = await f.run(["update", card.key, "--status", to]);
      expect(result.stderr, to).toContain("only after the owner approves");
      expect(f.status(card.key)).toBe(before);
    };
    for (const to of ["in_progress", "in_review", "done"]) await refused(to);
    await f.attachLead(card.key);
    expect(f.status(card.key)).toBe("planning");
    await f.call("saveTaskPlan", { taskId: card.id, baseVersion: 0, op: "replace", body: PLAN, summary: "First plan", author: { kind: "agent", threadId: LEAD_A, name: "Lead" } });
    await f.ok(["plan", "submit", card.key, "--reviewer", REVIEWER], LEAD_A);
    await f.ok(["plan", "approve", card.key, "--version", "1"], REVIEWER);
    for (const to of ["in_progress", "in_review", "done"]) await refused(to);
    // A card already in a work column gets no pass either; canceling stays open.
    f.db.prepare("UPDATE tasks SET status='in_review' WHERE id=?").run(card.id);
    await refused("in_progress");
    await f.ok(["update", card.key, "--title", "Renamed"]);
    await f.ok(["update", card.key, "--status", "canceled"]);
  });

  it("drops the route when the card moves to another tracker, keeping the triage comment", async () => {
    const f = await setup();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
    await f.ok(["config", "set", "triage", "on", "--project", other.prefix]);
    const card = f.card("Moved", "todo");
    await f.triaged(card.key, "planning", { critical: true });
    await f.call("moveTaskToProject", { taskId: card.id, projectId: other.id });
    expect(f.rows("SELECT * FROM task_triage WHERE task_id=?", card.id)).toEqual([]);
    expect(f.store.tasks.listComments(card.id).some((comment) => comment.body.startsWith("Triage: "))).toBe(true);
  });

  it("refuses the planning route while planning is off", async () => {
    const f = await setup("off");
    await f.refused(f.card("Example", "todo").key, "planning", /planning is off/);
  });
});

describe("triage routes", () => {
  it("prints the route line in preflight and show", async () => {
    const f = await setup();
    const fast = f.card("Fix a typo", "todo"), planned = f.card("Add a feature", "todo");
    await f.triaged(fast.key, "fast_track");
    await f.triaged(planned.key, "planning");
    for (const command of [["preflight", fast.key], ["show", fast.key, "--brief"]])
      expect(await f.ok(command)).toMatch(/Triage\s+Fast Track: no plan; launch the executor directly/);
    for (const command of [["preflight", planned.key], ["show", planned.key, "--brief"]])
      expect(await f.ok(command)).toMatch(/Triage\s+Planning: write the plan/);
    await f.setTriage("off");
    expect(await f.ok(["preflight", fast.key])).not.toContain("Triage");
    expect(await f.ok(["show", fast.key, "--brief"])).not.toContain("Triage");
  });

  it("is started by the auto-dispatcher and the lead's attach takes each card to its stage", async () => {
    const f = await setup();
    f.world.capability = "present";
    f.limit(null);
    f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
    let seq = 0;
    f.world.startV2 = async (input) => {
      const taskId = f.id(input.args[input.args.indexOf("--card") + 1]!);
      const reserved = (await f.gateCall("activeCards.reserve.v1", { attemptId: `att_${input.workBoardLaunchId}`, taskId, bbProjectId: BB_PROJECT, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId })) as { attemptId: string; reservationId: string };
      const threadId = `thr_auto_${++seq}`;
      f.hosts.set(threadId, { project: input.projectId, parent: input.parentThreadId, status: "idle" });
      await f.gateCall("activeCards.settle.v1", { attemptId: reserved.attemptId, reservationId: reserved.reservationId, outcome: "child_confirmed", threadId });
      return { outcome: "success", result: { dryRun: false, threadId } };
    };
    const fast = f.card("Fix a typo", "todo"), planned = f.card("Add a feature", "todo");
    await f.triaged(fast.key, "fast_track");
    await f.triaged(planned.key, "planning");
    for (let pass = 0; pass < 3 && f.launches().length < 2; pass++) await dispatchProject(f.bb, f.store, f.tracker.id);

    expect(f.launches().map((start) => start.args[start.args.indexOf("--card") + 1])).toEqual([fast.key, planned.key]);
    expect([f.status(fast.key), f.status(planned.key)]).toEqual(["in_progress", "planning"]);
    expect(f.comments(fast.key)).toContain(`Triage route on ${fast.key}: Fast Track; the card goes to development`);
    expect(f.comments(planned.key)).toContain(`Triage route on ${planned.key}: Planning; the card goes to planning`);
    expect(f.queued()).toEqual([]);
  });

  it("keeps a planning card in planning when the queue start reaches its lead", async () => {
    const f = await setup("optional");
    const planned = f.card("Add a feature", "todo");
    await f.triaged(planned.key, "planning");
    await f.call("queueRemove", { taskId: planned.id, actor: MANAGER });
    await f.addLead(planned, LEAD_A);
    await f.call("delegateToThread", { taskId: planned.id, threadId: LEAD_A });
    expect(f.status(planned.key)).toBe("planning");
  });

  it("behaves as before with triage off", async () => {
    const f = await setup();
    const fromTodo = f.card("From Todo", "todo"), fromBacklog = f.card("From Backlog", "backlog" as never);
    await f.triaged(fromTodo.key, "fast_track");
    await f.triaged(fromBacklog.key, "fast_track");
    await f.setTriage("off");
    await f.attachLead(fromTodo.key);
    await f.attachLead(fromBacklog.key, "thr_lead_b");
    expect([f.status(fromTodo.key), f.status(fromBacklog.key)]).toEqual(["todo", "planning"]);
    expect(f.comments(fromTodo.key).filter((body) => body.startsWith("Triage route"))).toEqual([]);
  });

  it("does not let an exemption recorded without triage change where a lead takes the card", async () => {
    const f = await setup();
    const card = f.card("Exempt only", "backlog" as never);
    writeExemption(f.db, card.id, { reason: "small", byThreadId: MANAGER, at: new Date().toISOString() });
    await f.attachLead(card.key);
    expect(f.status(card.key)).toBe("planning");
  });
});

describe("critical card", () => {
  it("takes no plan exemption, and the manager's re-triage to Fast Track still works", async () => {
    const f = await setup();
    const card = f.card("Risky change", "todo");
    await f.triaged(card.key, "planning", { critical: true });
    const authorization = await f.harness.callAgentTool(PLAN_EXEMPTION_AUTHORIZE_TOOL, { key: card.key, enabled: true, reason: "small" }, { threadId: MANAGER } as never);
    expect(authorization).toMatchObject({ isError: true });
    expect(answer(authorization)).toContain("is critical");

    // A record that is already there does not act either.
    writeExemption(f.db, card.id, { reason: "small", byThreadId: MANAGER, at: new Date().toISOString() });
    const project = () => f.store.tasks.getProject(f.tracker.id)!;
    expect(planExemptionActive(f.db, f.store.tasks.getTask(card.id)!, project())).toBe(false);
    expect((await f.run(["update", card.key, "--status", "in_progress"])).exitCode).not.toBe(0);

    await f.triaged(card.key, "fast_track");
    expect(f.snapshot(card.key)).toMatchObject({ record: [{ route: "fast_track", critical: 0 }] });
    expect(planExemptionActive(f.db, f.store.tasks.getTask(card.id)!, project())).toBe(true);
  });

  it("frees its idle lead's slot while the plan waits for the owner", async () => {
    const f = await setup();
    const card = f.card("Risky change", "todo");
    await f.triaged(card.key, "planning", { critical: true });
    await f.attachLead(card.key);
    await f.call("saveTaskPlan", { taskId: card.id, baseVersion: 0, op: "replace", body: PLAN, summary: "First plan", author: { kind: "agent", threadId: LEAD_A, name: "Lead" } });
    await f.ok(["plan", "submit", card.key, "--reviewer", REVIEWER], LEAD_A);
    const holders = () => computeOccupancy(f.db, f.tracker.id).holders.map((holder) => holder.taskId);
    expect(holders()).toContain(card.id);
    await f.ok(["plan", "approve", card.key, "--version", "1"], REVIEWER);
    expect(holders()).not.toContain(card.id);
  });

  it("waits for the owner after the reviewer approves, also where planning is optional", async () => {
    const f = await setup("optional");
    const card = f.card("Risky change", "todo");
    await f.triaged(card.key, "planning", { critical: true });
    await f.call("saveTaskPlan", { taskId: card.id, baseVersion: 0, op: "replace", body: PLAN, summary: "First plan", author: { kind: "agent", threadId: LEAD_A, name: "Lead" } });
    await f.ok(["plan", "submit", card.key, "--reviewer", REVIEWER], LEAD_A);
    const move = () => f.run(["update", card.key, "--status", "in_progress"]);
    expect((await move()).exitCode).not.toBe(0);

    const approved = await f.ok(["plan", "approve", card.key, "--version", "1"], REVIEWER);
    expect(approved).toContain("owner approval is pending");
    expect(approved).not.toContain("plan v1 approved");
    const plan = () => f.rows("SELECT state, reviewer_kind, approved_version FROM task_plans WHERE task_id=?", card.id)[0]!;
    expect(plan()).toEqual({ state: "in_review", reviewer_kind: "owner", approved_version: null });
    expect(f.rows("SELECT reviewer_kind, outcome FROM task_plan_reviews WHERE task_id=? ORDER BY id", card.id)).toEqual([{ reviewer_kind: "thread", outcome: "approved" }, { reviewer_kind: "owner", outcome: "pending" }]);
    expect(f.sendBodies(LEAD_A).join("\n")).toContain("owner approval is pending");
    const counts = async () => ((await f.call("questionCounts", { taskIds: [card.id] })) as { counts: { waitingOnOwner: boolean; unanswered: number; planApproval: boolean }[] }).counts[0]!;
    expect(await counts()).toMatchObject({ waitingOnOwner: true, unanswered: 1, planApproval: true });
    expect(autoCardBlock(f.db, f.store.tasks, card.id)).toBe("the card waits for an owner decision");
    expect(unassignedCandidateSkip(f.db, card.id)).toBe("the card waits for an owner decision");
    // With planning off the owner cannot approve, so nothing advertises or holds for it.
    f.store.tasks.updateProject(f.tracker.id, { planning: "off" });
    expect(await counts()).toMatchObject({ waitingOnOwner: false, unanswered: 0, planApproval: false });
    expect(unassignedCandidateSkip(f.db, card.id)).toBeNull();
    f.store.tasks.updateProject(f.tracker.id, { planning: "optional" });
    const refused = await move();
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain("only after the owner approves");

    await f.call("approvePlan", { taskId: card.id, author: { kind: "person", threadId: null, name: "Owner" } });
    expect(plan().state).toBe("approved");
    expect(f.sendBodies(LEAD_A).join("\n")).toContain("plan v1 approved by the owner");
    expect(f.sendBodies(REVIEWER).join("\n")).not.toContain("approved by the owner");
    expect(await counts()).toMatchObject({ waitingOnOwner: false, unanswered: 0, planApproval: false });
    expect((await move()).exitCode).toBe(0);
  });

  it("is approved by the reviewer alone when the card is not critical", async () => {
    const f = await setup("optional");
    const card = f.card("Ordinary change", "todo");
    await f.triaged(card.key, "planning");
    await f.call("saveTaskPlan", { taskId: card.id, baseVersion: 0, op: "replace", body: PLAN, summary: "First plan", author: { kind: "agent", threadId: LEAD_A, name: "Lead" } });
    await f.ok(["plan", "submit", card.key, "--reviewer", REVIEWER], LEAD_A);
    expect(await f.ok(["plan", "approve", card.key, "--version", "1"], REVIEWER)).toContain("plan v1 approved");
  });
});
