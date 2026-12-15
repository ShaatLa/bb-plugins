import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGER, setup as attentionSetup } from "../attention/fixtures";
import { registerTasksCli } from "../cli";
import { initializeTasksSchema } from "../db/schema";
import { gitSyncService } from "../git-sync/service";
import { createPlanStore } from "../plans/store";
import type { PlanAuthor } from "../shared/contract";
import { deliverWithReceipt, historyLimits, receiptPolling } from "../steer";
import { createGitSyncStore } from "../git-sync/store";
import { prLinkSchema, prSnapshotSchema } from "../shared/git-sync";
import { planDebtService } from "./service";
import { dropManagerCopies, openPlanDebt, repairExemptPlanDebt, syncPlanDebt } from "./store";
import { writeExemption } from "../plan-exemption/record";

const owner: PlanAuthor = { kind: "person", threadId: null, name: "Owner" };
const author: PlanAuthor = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" };
const PR = "https://github.com/owner/repo/pull/7";
const HOUR = 3_600_000;

const fixtures: { dispose: () => unknown }[] = [];
const limits = { ...historyLimits };
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => {
  Object.assign(historyLimits, limits); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

function setupDebt() {
  const f = attentionSetup();
  registerTasksCli(f.bb, f.store, { name: "Work Board", version: "test" });
  const { store, db, tracker, threads } = f;
  // Each send is its own request, so a test can tell one message from another.
  threads.sendMode = "inline";
  // Cards enter the work zone while planning is merely optional; `require()` then makes them debtors.
  store.tasks.updateProject(tracker.id, { planning: "optional" });
  const plans = createPlanStore(db, store.tasks);
  const service = planDebtService(f.bb, store.tasks);
  const fault = (status?: number) => Object.assign(new Error("rejected"), status ? { status } : {});
  /** Fails the sends to one thread: a definite rejection, or (no status) an ambiguous loss. */
  const send = threads.sdk.threads.send;
  const failSendsTo = (threadId: string, status?: number, afterLanding?: () => void) => {
    const control = { failing: true, calls: 0, restore: () => { control.failing = false; } };
    f.harness.sdk.stub("threads.send", async (args: { threadId: string }) => {
      if (!control.failing || args.threadId !== threadId) return send(args as never);
      control.calls++;
      // `afterLanding`: the message reaches the thread, the reply is lost.
      if (afterLanding) { await send(args as never); afterLanding(); }
      throw fault(status);
    });
    return control;
  };
  const card = (title: string, status = "in_progress") => store.tasks.createTask({ projectId: tracker.id, title, status });
  const require = () => store.tasks.updateProject(tracker.id, { planning: "required" });
  const executor = (taskId: string, threadId = "thr_worker", parent?: string) => {
    store.tasks.upsertTaskThread({ taskId, threadId, presetName: "Worker", title: "W", liveStatus: "working", linkOrigin: parent ? "discovery" : "manual" });
    threads.threads.set(threadId, { status: "active", ...(parent ? { parent } : {}) });
  };
  const withPlan = (taskId: string, state: "draft" | "in_review" | "approved") => {
    plans.save({ taskId, op: "replace", baseVersion: 0, body: "# Plan\n", summary: "Plan", author });
    if (state === "in_review") plans.submit(taskId, author, null);
    if (state === "approved") plans.setState(taskId, "approved", owner);
  };
  const episodes = (taskId: string) => db.prepare<[string], { id: number; since: string; ended_at: string | null }>("SELECT * FROM plan_debt_episodes WHERE task_id = ? ORDER BY id").all(taskId);
  const open = (taskId: string) => openPlanDebt(db, taskId);
  const age = (hours: number) => db.prepare("UPDATE plan_debt_episodes SET since = ? WHERE ended_at IS NULL").run(new Date(Date.now() - hours * HOUR).toISOString());
  /** The unsent notices `bb work-board show` lists for each card (pending, failed, unknown): a delivered one is listed nowhere, its message is the evidence. */
  const notices = async () => (await Promise.all(store.tasks.listTasks({ projectId: tracker.id }).map(async (task) => ((await cli("show", task.key, "--json")).planDebt?.notices ?? []) as { trigger: string; destination: string; state: string; attempts: number }[]))).flat();
  const to = (threadId: string) => threads.requests.filter((request) => request.threadId === threadId).map((request) => request.text);
  const reminders = (threadId: string) => to(threadId).filter((text) => text.includes("Plan debt"));
  const call = (method: string, input?: unknown) => f.call(method, input);
  const cli = async (...args: string[]) => JSON.parse((await f.harness.runCli(args)).stdout);
  const ask = (taskId: string, extra: Record<string, unknown> = {}) => call("createQuestion", { taskId, kind: "decision", prompt: "Which one?", options: ["A", "B"], mode: "single", ...extra });
  const answer = (question: { id: string; revision: number; options: { id: string }[] }, pick = true) => call("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: pick ? [question.options[0]!.id] : [], authorName: "Owner" });
  const allowRepository = () => call("setGitSyncConfig", { projectId: tracker.id, config: { repositories: ["owner/repo"] } });
  const result = { ...f, plans, service, card, require, executor, withPlan, episodes, open, age, notices, to, reminders, call, cli, ask, answer, allowRepository, failSendsTo };
  fixtures.push(result);
  return result;
}

describe("episodes", () => {
  it("repairs an old open episode with an active exemption while preserving its history and nonexempt debt", () => {
    const f = setupDebt();
    const exempt = f.card("Exempt"), control = f.card("Control");
    f.store.tasks.updateProject(f.tracker.id, { planExemptionPolicy: "manager" });
    f.require();
    const episode = f.episodes(exempt.id)[0]!;
    f.db.prepare("INSERT INTO plan_debt_events (episode_id, trigger, created_at) VALUES (?, '24h', ?)").run(episode.id, new Date().toISOString());
    writeExemption(f.db, exempt.id, { reason: "small change", byThreadId: "thr_manager", at: new Date().toISOString() });
    repairExemptPlanDebt(f.db);
    repairExemptPlanDebt(f.db);
    expect(f.open(exempt.id)).toBeNull();
    expect(f.open(control.id)).not.toBeNull();
    expect(f.episodes(exempt.id)).toHaveLength(1);
    expect(f.db.prepare("SELECT * FROM plan_debt_events WHERE episode_id=?").all(episode.id)).toHaveLength(1);
  });
  it("does not expand a retired episode after the executor lookup returns", async () => {
    const f = setupDebt();
    const task = f.card("Small change");
    f.executor(task.id);
    f.store.tasks.updateProject(f.tracker.id, { planExemptionPolicy: "manager" });
    f.require();
    f.age(25);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const get = f.threads.sdk.threads.get;
    f.harness.sdk.stub("threads.get", async (args: { threadId: string }) => { entered(); await waiting; return get(args as never); });
    const scan = f.service.scan();
    await started;
    const before = f.db.prepare("SELECT * FROM plan_debt_events").all();
    writeExemption(f.db, task.id, { reason: "small change", byThreadId: "thr_manager", at: new Date().toISOString() });
    syncPlanDebt(f.db, task.id);
    release();
    await scan;
    expect(f.db.prepare("SELECT * FROM plan_debt_events").all()).toEqual(before);
    expect(f.db.prepare("SELECT * FROM plan_debt_notices").all()).toEqual([]);
    expect(f.reminders("thr_worker")).toEqual([]);
  });
  it("opens when planning becomes required and closes when the plan is approved", () => {
    const f = setupDebt();
    const task = f.card("Debt");
    expect(f.episodes(task.id)).toEqual([]);
    f.require();
    expect(f.open(task.id)).toMatchObject({ planVersion: null, planState: null });
    f.withPlan(task.id, "draft");
    expect(f.open(task.id)).toMatchObject({ planVersion: 1, planState: "draft" });
    expect(f.episodes(task.id)).toHaveLength(1);
    f.plans.setState(task.id, "approved", owner);
    expect(f.open(task.id)).toBeNull();
    expect(f.episodes(task.id)).toMatchObject([{ ended_at: expect.any(String) }]);
  });

  it("starts a new episode each time approval is lost, even with no scan between the changes", () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.withPlan(task.id, "approved");
    f.require();
    expect(f.episodes(task.id)).toEqual([]);
    f.plans.save({ taskId: task.id, op: "replace", baseVersion: 1, body: "# Plan v2\n", summary: "Edit", author });
    f.plans.setState(task.id, "approved", owner);
    f.plans.save({ taskId: task.id, op: "replace", baseVersion: 2, body: "# Plan v3\n", summary: "Edit", author });
    expect(f.episodes(task.id).map((episode) => episode.ended_at !== null)).toEqual([true, false]);
  });

  it("follows a status change and a type change, and ignores archiving", () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.require();
    f.store.tasks.updateTask(task.id, { status: "todo" });
    expect(f.open(task.id)).toBeNull();
    // The gate would refuse the way back in, so the card re-enters through a project that does not require planning.
    f.store.tasks.updateProject(f.tracker.id, { planning: "optional" });
    f.store.tasks.updateTask(task.id, { status: "in_progress" });
    f.require();
    expect(f.open(task.id)).not.toBeNull();
    f.store.tasks.updateTask(task.id, { type: "epic" });
    expect(f.open(task.id)).toBeNull();
    f.store.tasks.updateTask(task.id, { type: "task" });
    expect(f.open(task.id)).not.toBeNull();
    // Only a closed card can be archived, and a closed card never has debt: archiving and restoring change nothing.
    f.store.tasks.updatePosition(task.id, { status: "done" });
    expect(f.open(task.id)).toBeNull();
    f.store.tasks.setTaskArchived(task.id, true);
    f.store.tasks.setTaskArchived(task.id, false);
    expect(f.open(task.id)).toBeNull();
    expect(f.episodes(task.id).map((episode) => episode.ended_at !== null)).toEqual([true, true, true]);
  });

  it("is never held by a closed card: Done is in the marked zone, yet closes the episode and is not backfilled", () => {
    const f = setupDebt();
    const done = f.card("Shipped", "done"), debt = f.card("Debt");
    f.withPlan(done.id, "draft");
    f.require();
    expect(f.store.tasks.getProject(f.tracker.id)!.statuses!.find((status) => status.id === "done")!.requiresApprovedPlan).toBe(true);
    expect(f.open(done.id)).toBeNull();
    expect(f.open(debt.id)).not.toBeNull();
    f.store.tasks.updatePosition(debt.id, { status: "done" });
    expect(f.open(debt.id)).toBeNull();
    expect(f.episodes(debt.id)).toMatchObject([{ ended_at: expect.any(String) }]);
    f.db.exec("DROP TABLE plan_debt_notices; DROP TABLE plan_debt_events; DROP TABLE plan_debt_episodes; DELETE FROM schema_version WHERE version IN (41, 42, 43);");
    initializeTasksSchema(f.db);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM plan_debt_episodes").get()).toEqual({ n: 0 });
  });

  it("follows the project's planning and its status flags", () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.require();
    expect(f.open(task.id)).not.toBeNull();
    f.store.tasks.updateProject(f.tracker.id, { planning: "optional" });
    expect(f.open(task.id)).toBeNull();
    f.require();
    expect(f.open(task.id)).not.toBeNull();
    const statuses = f.store.tasks.getProject(f.tracker.id)!.statuses!;
    f.store.tasks.updateProject(f.tracker.id, { statuses: statuses.map((status) => (status.id === "in_progress" ? { ...status, requiresApprovedPlan: false } : status)) });
    expect(f.open(task.id)).toBeNull();
    f.store.tasks.updateProject(f.tracker.id, { statuses: statuses.map((status) => (status.id === "in_progress" ? { ...status, requiresApprovedPlan: true } : status)) });
    expect(f.open(task.id)).not.toBeNull();
  });

  it("backfills the debt that exists at install, dated at install", () => {
    const f = setupDebt();
    const debt = f.card("Debt"), fine = f.card("Fine"), early = f.card("Early", "todo");
    f.require();
    f.withPlan(fine.id, "approved");
    f.db.exec("DROP TABLE plan_debt_notices; DROP TABLE plan_debt_events; DROP TABLE plan_debt_episodes; DELETE FROM schema_version WHERE version IN (41, 42, 43);");
    const before = Date.now();
    initializeTasksSchema(f.db);
    expect(f.open(debt.id)!.since >= new Date(before).toISOString()).toBe(true);
    expect(f.open(fine.id)).toBeNull();
    expect(f.open(early.id)).toBeNull();
  });

  it("leaves archived cards out of the repair but still closes an episode they kept open", async () => {
    const f = setupDebt();
    const kept = f.card("Archived with a stale episode"), plain = f.card("Archived"), live = f.card("Live");
    f.require();
    for (const card of [kept, plain]) { f.store.tasks.updatePosition(card.id, { status: "done" }); f.store.tasks.setTaskArchived(card.id, true); }
    f.db.prepare("DELETE FROM plan_debt_episodes WHERE task_id IN (?, ?, ?)").run(kept.id, plain.id, live.id);
    f.db.prepare("INSERT INTO plan_debt_episodes (task_id, since) VALUES (?, ?)").run(kept.id, "2026-01-01T00:00:00.000Z");
    await f.service.scan();
    expect(f.open(kept.id)).toBeNull();
    expect(f.episodes(kept.id)).toMatchObject([{ ended_at: expect.any(String) }]);
    expect(f.episodes(plain.id)).toEqual([]);
    expect(f.open(live.id)).not.toBeNull();
  });

  it("repairs a missed sync on the scan", async () => {
    const f = setupDebt();
    const task = f.card("Debt"), other = f.card("Other");
    f.require();
    f.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(task.id);
    f.db.prepare("DELETE FROM plan_debt_episodes WHERE task_id = ?").run(other.id);
    await f.service.scan();
    expect(f.open(task.id)).toBeNull();
    expect(f.open(other.id)).not.toBeNull();
  });
});

describe("the 24 h reminder", () => {
  it("goes to an active executor once, never to the manager, and not again on the next scan", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    await f.service.scan();
    expect(await f.notices()).toEqual([]);
    f.age(25);
    await f.service.scan();
    await f.service.scan();
    expect(f.reminders("thr_worker")).toHaveLength(1);
    expect(f.reminders(MANAGER)).toEqual([]);
    expect(f.reminders("thr_worker")[0]).toContain("bb work-board plan submit ATT-1");
    // Delivered: nothing is left unsent, and the one message above is the delivery.
    expect(await f.notices()).toEqual([]);
  });

  it("retries the executor's failed delivery without waking an attached helper", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.executor(task.id, "thr_second", "thr_worker");
    f.require();
    f.age(25);
    const failing = f.failSendsTo("thr_worker", 400);
    await f.service.scan();
    const byDestination = async () => Object.fromEntries((await f.notices()).map((row) => [row.destination, [row.state, row.attempts]]));
    expect(await byDestination()).toEqual({ thr_worker: ["failed", 1] });
    failing.restore();
    await f.service.scan();
    expect(await byDestination()).toEqual({});
    expect(failing.calls).toBe(1);
    expect(f.reminders("thr_worker")).toHaveLength(1);
    expect(f.reminders("thr_second")).toEqual([]);
  });

  it("sends one message to a manager that is also an executor", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id, MANAGER);
    f.require();
    f.age(25);
    await f.service.scan();
    expect(f.reminders(MANAGER)).toHaveLength(1);
    expect(f.reminders(MANAGER)[0]).toContain("Submit the plan for review");
  });

  it("drops the unsent retry when the executor has detached", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    f.age(25);
    const failing = f.failSendsTo("thr_worker", 400);
    await f.service.scan();
    f.db.prepare("DELETE FROM task_threads WHERE thread_id = 'thr_worker'").run();
    failing.restore();
    await f.service.scan();
    expect(f.reminders("thr_worker")).toEqual([]);
    expect(await f.notices()).toEqual([]);
    expect(f.reminders(MANAGER)).toEqual([]);
  });

  it("tells only the executors when no manager is set", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.db.prepare("DELETE FROM attention_manager").run();
    f.require();
    f.age(25);
    await f.service.scan();
    expect(f.reminders("thr_worker")).toHaveLength(1);
    expect(f.reminders(MANAGER)).toEqual([]);
  });

  it("sends once when scans overlap", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    f.age(25);
    await Promise.all([f.service.scan(), f.service.scan(), f.service.drain()]);
    expect(f.reminders("thr_worker")).toHaveLength(1);
    expect(f.reminders(MANAGER)).toEqual([]);
  });

  it("reminds again in a new episode", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    f.age(25);
    await f.service.scan();
    f.plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n", summary: "Plan", author });
    f.plans.setState(task.id, "approved", owner);
    f.plans.save({ taskId: task.id, op: "replace", baseVersion: 1, body: "# Plan v2\n", summary: "Edit", author });
    f.age(25);
    await f.service.scan();
    expect(f.reminders("thr_worker")).toHaveLength(2);
  });

  it("stops the unsent rows when the episode closes", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    f.age(25);
    const failing = f.failSendsTo("thr_worker", 400);
    await f.service.scan();
    expect((await f.notices()).find((row) => row.destination === "thr_worker")).toMatchObject({ state: "failed" });
    f.withPlan(task.id, "approved");
    await f.service.scan();
    // The episode is closed: the failed row is not retried (one transport attempt in all) and is no longer listed.
    expect(failing.calls).toBe(1);
    expect(await f.notices()).toEqual([]);
    expect(f.reminders("thr_worker")).toHaveLength(0);
  });

  it("never resends an unknown send: it is searched for, and a late marker settles it as sent after one transport call", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    f.age(25);
    const lost = f.failSendsTo("thr_worker");
    await f.service.scan();
    const [unknown] = (await f.notices()).filter((row) => row.destination === "thr_worker");
    expect(unknown).toMatchObject({ state: "unknown", attempts: 1 });
    // A restart: the row would have been left in `sending`, which is read as unknown too.
    f.db.prepare("UPDATE plan_debt_notices SET state = 'sending' WHERE destination = 'thr_worker'").run();
    await f.service.scan();
    await f.service.scan();
    expect((await f.notices()).find((row) => row.destination === "thr_worker")).toMatchObject({ state: "unknown", attempts: 1 });
    const shown = await f.cli("show", task.key, "--json");
    expect(shown.planDebt.notices).toMatchObject([{ destination: "thr_worker", state: "unknown", attempts: 1, lastError: expect.any(String) }]);
    const marker = f.db.prepare<[], { marker: string }>("SELECT marker FROM plan_debt_notices WHERE destination = 'thr_worker'").get()!.marker;
    f.threads.addRow("thr_worker", `Plan debt\n\n${marker}`);
    await f.service.scan();
    expect(await f.notices()).toEqual([]);
    expect(lost.calls).toBe(1);
    expect((await f.cli("show", task.key, "--json")).planDebt.notices).toEqual([]);
  });
});

describe("a decision answered", () => {
  it("reminds the executor as its own message, apart from the answer to a distinct asker", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    const { question } = await f.ask(task.id, { askedByThread: "thr_asker" });
    await f.answer(question);
    expect(f.reminders("thr_worker")).toHaveLength(1);
    expect(f.reminders("thr_worker")[0]).toContain("a decision was answered on it");
    expect(f.to("thr_asker")).toHaveLength(1);
    expect(f.to("thr_asker")[0]).toContain("**Answer:** A");
    expect(f.reminders("thr_asker")).toEqual([]);
    expect(f.store.tasks.getTask(task.id)!.status).toBe("in_progress");
  });

  it("keeps the answer message unchanged when the asker is the executor", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    const { question } = await f.ask(task.id, { askedByThread: "thr_worker" });
    await f.answer(question);
    const texts = f.to("thr_worker");
    expect(texts).toHaveLength(2);
    expect(texts.filter((text) => text.includes("**Answer:** A") && !text.includes("Plan debt"))).toHaveLength(1);
    expect(f.reminders("thr_worker")).toHaveLength(1);
  });

  it("sends nothing for a check, a withdrawn answer, a cleared answer or an unchanged save", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    // A check is asked before the debt (it is refused during it) and answered once the card owes a plan.
    const check = (await f.ask(task.id, { kind: "check", prompt: "Verified?", options: [] })).question;
    f.require();
    const confirmed = await f.call("answerQuestion", { questionId: check.id, revision: check.revision, selectedOptionIds: [check.options[0].id], authorName: "Owner" });
    expect(f.reminders("thr_worker")).toEqual([]);
    expect(confirmed.question.revision).toBe(check.revision + 1);
    const { question } = await f.ask(task.id);
    const answered = (await f.answer(question)).question;
    expect(f.reminders("thr_worker")).toHaveLength(1);
    const same = await f.answer(answered);
    expect(same.notification).toBe("unchanged");
    const cleared = await f.answer(answered, false);
    expect(cleared.question.answeredBy).toBeNull();
    expect(f.reminders("thr_worker")).toHaveLength(1);
  });

  it("retries a failed answer reminder from its row, for the failed destination only, after the 24 h reminder went out", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    f.age(25);
    await f.service.scan();
    const failing = f.failSendsTo("thr_worker", 400);
    const { question } = await f.ask(task.id);
    await f.answer(question);
    expect((await f.notices()).find((row) => row.trigger.startsWith("answer:"))).toMatchObject({ state: "failed", attempts: 1 });
    failing.restore();
    await f.service.drain();
    expect(await f.notices()).toEqual([]);
    expect(f.reminders("thr_worker")).toHaveLength(2);
  });
});

describe("a PR link", () => {
  it("creates no reminder events or delivery for an actively exempt card", async () => {
    const f = setupDebt();
    const task = f.card("Small change");
    f.executor(task.id);
    f.store.tasks.updateProject(f.tracker.id, { planExemptionPolicy: "manager" });
    f.require();
    writeExemption(f.db, task.id, { reason: "small change", byThreadId: "thr_manager", at: new Date().toISOString() });
    syncPlanDebt(f.db, task.id);
    f.age(25);
    await f.service.scan();
    const { question } = await f.ask(task.id);
    await f.answer(question);
    await f.allowRepository();
    await f.call("linkPr", { taskId: task.id, url: PR, role: "delivers" });
    await f.service.drain();
    expect(f.db.prepare("SELECT * FROM plan_debt_events").all()).toEqual([]);
    expect(f.db.prepare("SELECT * FROM plan_debt_notices").all()).toEqual([]);
    expect(f.reminders("thr_worker")).toEqual([]);
    expect(f.reminders(MANAGER)).toEqual([]);
  });
  it("tells the executor when another caller confirms a link, once", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    await f.allowRepository();
    const first = await f.call("linkPr", { taskId: task.id, url: PR, role: "delivers" });
    expect(first.note).toContain("Plan debt");
    expect(f.reminders("thr_worker")).toHaveLength(1);
    expect(f.reminders("thr_worker")[0]).toContain("a PR was linked to it");
    const again = await f.call("linkPr", { taskId: task.id, url: PR, role: "delivers" });
    expect(again.note).toBeUndefined();
    expect(f.reminders("thr_worker")).toHaveLength(1);
  });

  it("sends nothing for an unconfirmed suggestion, and for a card without debt", async () => {
    const f = setupDebt();
    const task = f.card("Debt"), fine = f.card("Fine");
    f.executor(task.id);
    f.executor(fine.id, "thr_other");
    f.withPlan(fine.id, "approved");
    f.require();
    await f.allowRepository();
    gitSyncService(f.bb, f.store).remember(task.id, PR, "title");
    expect(f.reminders("thr_worker")).toEqual([]);
    await f.call("linkPr", { taskId: fine.id, url: PR, role: "delivers" });
    expect(f.reminders("thr_other")).toEqual([]);
    // Confirming the earlier suggestion is the trigger.
    const confirmed = await f.call("linkPr", { taskId: task.id, url: PR, role: "delivers" });
    expect(confirmed.note).toContain("Plan debt");
    expect(f.reminders("thr_worker")).toHaveLength(1);
  });
});

describe("surfaces", () => {
  it("shows the advisory and the debt on the card, and lists only cards with debt", async () => {
    const f = setupDebt();
    const debt = f.card("Debt"), fine = f.card("Fine");
    f.withPlan(fine.id, "approved");
    f.require();
    const shown = await f.cli("show", debt.key, "--json");
    expect(shown.planDebt).toMatchObject({ planVersion: null, planState: null, notices: [] });
    expect(shown.advisories).toMatchObject([{ kind: "plan-debt", taskKey: debt.key, planVersion: null }]);
    expect((await f.cli("show", fine.key, "--json")).planDebt).toBeNull();
    expect((await f.cli("show", fine.key, "--json")).advisories).toEqual([]);
    const text = (await f.harness.runCli(["show", debt.key])).stdout;
    expect(text).toContain(`Plan debt since ${shown.planDebt.since}: no plan. Submit it for review: bb work-board plan submit ${debt.key} --reviewer`);
    const listed = await f.cli("list", "--plan-debt", "--json");
    expect(listed.tasks.map((task: { key: string }) => task.key)).toEqual([debt.key]);
    expect((await f.cli("list", "--json")).tasks.length).toBeGreaterThan(1);
  });
});

describe("reminder delivery", () => {
  it("does not write a notice when an exemption closes its episode during the host read", async () => {
    const f = setupDebt();
    const task = f.card("Small change");
    f.executor(task.id);
    f.store.tasks.updateProject(f.tracker.id, { planExemptionPolicy: "manager" });
    f.require();
    f.age(25);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const get = f.threads.sdk.threads.get;
    let held = false;
    f.harness.sdk.stub("threads.get", async (args: { threadId: string }) => {
      if (f.db.prepare("SELECT 1 FROM plan_debt_notices LIMIT 1").get()) { held = true; await waiting; }
      return get(args as never);
    });
    const scan = f.service.scan();
    await vi.waitFor(() => expect(held).toBe(true));
    writeExemption(f.db, task.id, { reason: "small change", byThreadId: "thr_manager", at: new Date().toISOString() });
    syncPlanDebt(f.db, task.id);
    release();
    await scan;
    expect(f.threads.sends).toBe(0);
    expect(f.reminders("thr_worker")).toEqual([]);
  });
  it("never lends a closed episode's reminder to a later episode of the same card", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    f.age(25);
    let release!: () => void;
    f.threads.sendGate = new Promise<void>((resolve) => { release = resolve; });
    const scanning = f.service.scan();
    await vi.waitFor(() => expect(f.threads.sends).toBe(1));
    // The first destination is slow: meanwhile the episode closes and a new one opens.
    f.plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n", summary: "Plan", author });
    f.plans.setState(task.id, "approved", owner);
    f.plans.save({ taskId: task.id, op: "replace", baseVersion: 1, body: "# Plan v2\n", summary: "Edit", author });
    f.threads.sendGate = undefined;
    release();
    await scanning;
    expect(f.reminders(MANAGER)).toEqual([]);
    expect(f.episodes(task.id)).toHaveLength(2);
  });

  it("abandons a queued delivery whose guard no longer holds, before any queue update or send", async () => {
    const f = setupDebt();
    let release!: () => void;
    f.threads.sendGate = new Promise<void>((resolve) => { release = resolve; });
    let due = true;
    const first = deliverWithReceipt(f.bb, "thr_worker", "first", "<!-- m1 -->", { fresh: true });
    await vi.waitFor(() => expect(f.threads.sends).toBe(1));
    const second = deliverWithReceipt(f.bb, "thr_worker", "second", "<!-- m2 -->", { fresh: true, guard: () => due });
    due = false;
    f.threads.sendGate = undefined;
    release();
    await first;
    expect(await second).toMatchObject({ outcome: "failed" });
    expect(f.threads.sends).toBe(1);
  });

  it("sends a decision reminder as its own queued message, leaving the answer's intact", async () => {
    const f = setupDebt();
    f.threads.sendMode = "queue";
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    const { question } = await f.ask(task.id, { askedByThread: "thr_worker" });
    await f.answer(question);
    const rows = f.threads.rows.filter((row) => row.threadId === "thr_worker").map((row) => f.threads.text(row));
    expect(rows).toHaveLength(2);
    const answerRow = rows.find((text) => text.includes("**Answer:** A"))!;
    expect(answerRow).not.toContain("Plan debt");
    expect(answerRow).not.toContain("work-board-plan-debt");
    const reminder = rows.find((text) => text.includes("Plan debt"))!;
    expect(reminder).toContain("<!-- work-board-plan-debt:");
    expect(reminder).not.toContain("**Answer:**");
    expect(await f.notices()).toEqual([]);
  });

  it("resumes the marker search of an unknown notice from its saved cursor, with one transport call", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.db.prepare("DELETE FROM attention_manager").run();
    f.require();
    f.age(25);
    historyLimits.passPages = 2;
    // The message lands, the reply is lost, and newer traffic then buries it beyond one search pass.
    const lost = f.failSendsTo("thr_worker", undefined, () => { for (let i = 0; i < 120; i++) f.threads.dispatch(`noise ${i}`, "thr_worker"); });
    await f.service.scan();
    expect((await f.notices())[0]).toMatchObject({ state: "unknown" });
    // The search resumes where the last pass stopped: it takes more than one pass, ends delivered, and never sends again.
    let passes = 0;
    for (; passes < 8 && (await f.notices()).length > 0; passes++) await f.service.scan();
    expect(passes).toBeGreaterThan(1);
    expect(await f.notices()).toEqual([]);
    expect(lost.calls).toBe(1);
  });

  it("keeps an event retryable while an executor lookup fails, and delivers once the lookup works", async () => {
    const f = setupDebt();
    const task = f.card("Debt"), idle = f.card("Idle");
    f.executor(task.id, "thr_one");
    f.executor(task.id, "thr_two", "thr_one");
    f.db.prepare("DELETE FROM attention_manager").run();
    f.require();
    const { question } = await f.ask(task.id);
    const get = f.threads.sdk.threads.get;
    let outage = true;
    f.harness.sdk.stub("threads.get", async (args: { threadId: string }) => { if (outage && args.threadId === "thr_two") throw new Error("host unreachable"); return get(args as never); });
    await f.answer(question);
    // The lookup must finish before the executor can be identified.
    expect(f.reminders("thr_one")).toEqual([]);
    expect(f.reminders("thr_two")).toEqual([]);
    expect((await f.cli("show", task.key, "--json")).planDebt.pendingLookups).toHaveLength(1);
    await f.service.scan();
    expect(f.reminders("thr_one")).toEqual([]);
    outage = false;
    await f.service.scan();
    expect(f.reminders("thr_two")).toEqual([]);
    expect(f.reminders("thr_one")).toHaveLength(1);
    expect((await f.cli("show", task.key, "--json")).planDebt.pendingLookups).toEqual([]);
    expect(idle.id).toBeTruthy();
  });

  it("fixes the recipients at the first expansion: a later manager or worker never receives the event, and the pending lookup is visible", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id, "thr_one");
    f.executor(task.id, "thr_two", "thr_one");
    f.require();
    f.age(25);
    const get = f.threads.sdk.threads.get;
    let outage = true;
    f.harness.sdk.stub("threads.get", async (args: { threadId: string }) => { if (outage && args.threadId === "thr_two") throw new Error("host unreachable"); return get(args as never); });
    await f.service.scan();
    expect(f.reminders(MANAGER)).toEqual([]);
    expect(f.reminders("thr_one")).toEqual([]);
    expect((await f.cli("show", task.key, "--json")).planDebt.pendingLookups).toMatchObject([{ trigger: "24h", threads: ["thr_one", "thr_two"] }]);
    // Between drains the manager is replaced and a new worker attaches.
    f.db.prepare("UPDATE attention_manager SET manager = 'thr_manager2'").run();
    f.db.prepare("DELETE FROM task_threads WHERE task_id=?").run(task.id);
    f.executor(task.id, "thr_new");
    outage = false;
    await f.service.scan();
    expect(f.reminders("thr_two")).toEqual([]);
    expect(f.reminders("thr_manager2")).toEqual([]);
    expect(f.reminders("thr_new")).toEqual([]);
    expect(f.reminders(MANAGER)).toEqual([]);
    expect((await f.cli("show", task.key, "--json")).planDebt.pendingLookups).toEqual([]);
  });

  it("treats a thread the platform reports as gone as inactive, not as a failed lookup", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id, "thr_gone");
    f.db.prepare("DELETE FROM attention_manager").run();
    f.require();
    f.threads.getError = Object.assign(new Error("gone"), { code: "thread_not_found" });
    f.age(25);
    await f.service.scan();
    expect((await f.cli("show", task.key, "--json")).planDebt.pendingLookups).toEqual([]);
    expect(await f.notices()).toEqual([]);
  });
});

describe("answer attachments and PR renames", () => {
  it("does not count an attachment added to an unchanged answer as a new answer", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    const { question } = await f.ask(task.id);
    const answered = (await f.answer(question)).question;
    expect(f.reminders("thr_worker")).toHaveLength(1);
    const attachment = f.store.tasks.createAttachment({ taskId: task.id, fileName: "note.txt", mime: "text/plain", sizeBytes: 1, blobPath: "blobs/note", isImage: false });
    const again = await f.call("answerQuestion", { questionId: answered.id, revision: answered.revision, selectedOptionIds: answered.selectedOptionIds, authorName: "Owner", attachmentIds: [attachment.id] });
    expect(again.question.revision).toBe(answered.revision + 1);
    expect(f.store.tasks.listAttachmentsForComment(again.commentId!)).toHaveLength(1);
    expect(f.reminders("thr_worker")).toHaveLength(1);
  });

  it("keeps a confirmation across a repository rename: a snapshot refresh sends no second reminder", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    await f.allowRepository();
    const first = await f.call("linkPr", { taskId: task.id, url: PR, role: "delivers" });
    expect(first.note).toBe("Plan debt: this card works without an approved plan; a reminder for its executors was recorded.");
    expect(f.reminders("thr_worker")).toHaveLength(1);
    const git = createGitSyncStore(f.db);
    const date = new Date().toISOString();
    const link = prLinkSchema.parse((await f.call("listPrLinks", { taskId: task.id })).links[0].link);
    const snapshot = prSnapshotSchema.parse({ repository: "owner/renamed", number: 7, remoteId: "1", url: "https://github.com/owner/renamed/pull/7", title: "Delivery", state: "open", headSha: "a".repeat(40), mergeSha: null, mergedAt: null, baseBranch: "main", updatedAt: date, observedAt: date, checks: [], requirementsKnown: false, ci: "no_checks", mergeState: null, mergeable: null, review: null, unresolvedThreads: null, coverage: [] });
    git.saveSnapshot(f.tracker.id, link, snapshot);
    expect((await f.call("listPrLinks", { taskId: task.id })).links[0].link).toMatchObject({ repository: "owner/renamed", confirmed: true });
    await f.service.drain();
    expect(f.reminders("thr_worker")).toHaveLength(1);
  });
});

describe("the manager copy of the 24 h reminder before the upgrade", () => {
  /** A card whose 24 h event an older version expanded with the manager as a destination, in the given state. */
  const preUpgrade = (f: ReturnType<typeof setupDebt>, title: string, state: string, options: { executor?: string } = {}) => {
    const task = f.card(title);
    f.executor(task.id, options.executor ?? "thr_worker");
    return { task, state };
  };
  const expandOld = (f: ReturnType<typeof setupDebt>, cards: { task: { id: string }; state: string }[]) => {
    f.require();
    f.age(25);
    for (const { task, state } of cards) {
      f.db.prepare("INSERT INTO plan_debt_events(episode_id, trigger, created_at, expanded, candidates) SELECT id, '24h', ?, 1, '[]' FROM plan_debt_episodes WHERE task_id=?").run(new Date().toISOString(), task.id);
      const episode = f.db.prepare<[string], { id: number }>("SELECT id FROM plan_debt_episodes WHERE task_id=?").get(task.id)!.id;
      f.db.prepare("INSERT INTO plan_debt_notices(episode_id, trigger, destination, marker, state, updated_at) VALUES (?, '24h', ?, ?, ?, ?)").run(episode, MANAGER, `<!-- work-board-plan-debt:${task.id}-${state} -->`, state, new Date().toISOString());
    }
  };
  const managerRows = async (f: ReturnType<typeof setupDebt>) => (await f.notices()).filter((row) => row.destination === MANAGER).map((row) => row.state).sort();

  it("expands a 24 h event after the upgrade with no manager row", async () => {
    const f = setupDebt();
    const task = f.card("Debt");
    f.executor(task.id);
    f.require();
    f.age(25);
    await f.service.scan();
    expect(f.reminders("thr_worker")).toHaveLength(1);
    expect(f.reminders(MANAGER)).toEqual([]);
  });

  it("deletes a pending and a failed manager row, once, with a log line each, and never sends them", async () => {
    const f = setupDebt();
    const cards = [preUpgrade(f, "One", "pending"), preUpgrade(f, "Two", "failed", { executor: "thr_two" })];
    expandOld(f, cards);
    const log: string[] = [];
    expect(dropManagerCopies(f.db, f.store.tasks, (message) => log.push(message))).toBe(2);
    expect(log).toHaveLength(2);
    expect((await managerRows(f))).toEqual([]);
    await f.service.scan();
    expect(f.reminders(MANAGER)).toEqual([]);
    expect(dropManagerCopies(f.db, f.store.tasks, () => {})).toBe(0);
  });

  it("keeps a row whose thread is also one of the card's executors, and delivers it once", async () => {
    const f = setupDebt();
    expandOld(f, [preUpgrade(f, "Shared", "pending", { executor: MANAGER })]);
    expect(dropManagerCopies(f.db, f.store.tasks, () => {})).toBe(0);
    await f.service.scan();
    expect(f.reminders(MANAGER)).toHaveLength(1);
    await f.service.scan();
    expect(f.reminders(MANAGER)).toHaveLength(1);
  });

  it("leaves a sending and an unknown manager row to the settle path: not deleted, not sent again", async () => {
    const f = setupDebt();
    expandOld(f, [preUpgrade(f, "One", "sending"), preUpgrade(f, "Two", "unknown", { executor: "thr_two" })]);
    expect(dropManagerCopies(f.db, f.store.tasks, () => {})).toBe(0);
    await f.service.scan();
    expect((await managerRows(f))).toEqual(["unknown", "unknown"]);
    expect(f.reminders(MANAGER)).toEqual([]);
  });

  it("keeps a row for a manager linked to the card now, and deletes an unlinked former executor's and a never-linked old manager's", async () => {
    const f = setupDebt();
    const linkedManager = preUpgrade(f, "Linked", "pending", { executor: MANAGER });
    const unlinked = preUpgrade(f, "Unlinked", "pending", { executor: "thr_former" });
    const never = preUpgrade(f, "Never", "pending", { executor: "thr_other" });
    expandOld(f, [linkedManager, unlinked, never]);
    // The expansion gave each card a row for MANAGER; the first card's manager is linked now (it was linked after expansion).
    f.db.prepare("DELETE FROM task_threads WHERE task_id=?").run(unlinked.task.id); // thr_former was unlinked since
    const episode = (taskId: string) => f.db.prepare<[string], { id: number }>("SELECT id FROM plan_debt_episodes WHERE task_id=?").get(taskId)!.id;
    f.db.prepare("INSERT INTO plan_debt_notices(episode_id, trigger, destination, marker, state, updated_at) VALUES (?, '24h', 'thr_former', 'm-former', 'pending', ?)").run(episode(unlinked.task.id), new Date().toISOString());
    // The manager changed twice since: the first manager is neither the current nor the previous one.
    f.db.prepare("UPDATE attention_manager SET manager='thr_manager2', previous=?").run(MANAGER);
    f.db.prepare("UPDATE attention_manager SET manager='thr_manager3', previous='thr_manager2'").run();
    const log: string[] = [];
    expect(dropManagerCopies(f.db, f.store.tasks, (message) => log.push(message))).toBe(3);
    expect(log).toHaveLength(3);
    // Kept: the row of the card whose linked thread is that manager.
    const left: { task_id: string; destination: string }[] = [];
    for (const card of f.store.tasks.listTasks({ projectId: f.tracker.id })) for (const row of (await f.cli("show", card.key, "--json")).planDebt?.notices ?? []) left.push({ task_id: card.id, destination: row.destination });
    expect(left).toEqual([{ task_id: linkedManager.task.id, destination: MANAGER }]);
  });
});
