import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlanReviewFlow, createStore, registerTasksApi } from "../api";
import { archiveTaskSchema } from "../archive/contract";
import { captureProject, restoreProject } from "../archive/storage";
import { assignManager } from "../attention/manager-claim";
import { closureFixture } from "../closure/fixture";
import { taskCostSpans } from "../costs";
import { endPauses, startManualPause, startSignalPause } from "../pause/store";
import { samplePauses } from "../pause/sample";
import { createPlanStore } from "../plans/store";
import type { PlanAuthor } from "../shared/contract";
import { publicRpcContract } from "../shared/public";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { deliveryHistory } from ".";

const disposers: (() => Promise<unknown>)[] = [];
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
  vi.useRealTimers();
});

const owner: PlanAuthor = { kind: "person", threadId: null, name: "Owner" };
const author: PlanAuthor = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" };
const reviewer: PlanAuthor = { kind: "agent", threadId: "thr_reviewer", name: "agent (thr_reviewer)" };

/** A time in the tested month; `FROM`..`TO` is the period. */
const t = (day: number, hour = 12, month = 10) => `2026-${month}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00.000Z`;
const at = (time: string) => vi.setSystemTime(new Date(time));
const FROM = t(10, 0);
const TO = t(20, 0);

type Card = ReturnType<typeof deliveryHistory>["cards"][number];

function setup() {
  at(t(1));
  const host = createFakePluginHost({
    pluginId: "work-board",
    sdk: { threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }), send: async () => undefined } },
  });
  disposers.push(() => host.harness.dispose());
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  const db = host.bb.storage.database();
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  const card = (status = "backlog", projectId = project.id) => store.tasks.createTask({ projectId, title: "Work", status });
  const move = (taskId: string, status: string, time: string) => {
    at(time);
    store.tasks.updateTask(taskId, { status, statusLog: { by: "Owner" } });
  };
  const system = (taskId: string, body: string, time: string, threadId?: string, authorName = "Work Board") => {
    at(time);
    return store.tasks.createComment({ taskId, kind: "system", authorName, body, ...(threadId ? { threadId } : {}) });
  };
  const attach = (taskId: string, threadId: string, time: string, role?: string) => {
    system(taskId, `Thread attached: @thread:${threadId}`, time, threadId);
    const link = store.tasks.upsertTaskThread({ taskId, threadId, presetName: "Attached", title: threadId, liveStatus: "idle" });
    if (role) db.prepare("UPDATE task_threads SET role = ? WHERE id = ?").run(role, link.id);
    return link;
  };
  const detach = (link: { id: string; taskId: string; threadId: string }, time: string, how: "manual" | "archived" | "released") => {
    system(link.taskId, `Thread detached (${how}): @thread:${link.threadId} (attached x)`, time, link.threadId);
    if (how === "manual") store.tasks.deleteTaskThread(link.id);
    else store.tasks.retireTaskThread(link.id, how);
  };
  const pr = (taskId: string, number: number, snapshot: object | null, extra: { excluded?: boolean; error?: string } = {}) => {
    const identity = `github:github.com:owner/repo#${number}`;
    const link = { repository: "owner/repo", number, url: `https://github.com/owner/repo/pull/${number}`, role: "delivers", excluded: extra.excluded ?? false };
    db.prepare("INSERT INTO task_pr_links (task_id, identity, payload) VALUES (?, ?, ?)").run(taskId, identity, JSON.stringify(link));
    if (snapshot || extra.error)
      db.prepare("INSERT INTO git_pr_snapshots (project_id, identity, payload, error) VALUES (?, ?, ?, ?)").run(store.tasks.getTask(taskId)!.projectId, identity, snapshot && JSON.stringify(snapshot), extra.error ?? null);
  };
  const history = (input: Record<string, unknown> = {}) =>
    host.harness.callRpc("deliveryHistory" as never, { projectId: project.id, from: FROM, to: TO, ...input } as never) as unknown as Promise<ReturnType<typeof deliveryHistory>>;
  const one = async (taskId: string): Promise<Card> => {
    const key = store.tasks.getTask(taskId)!.key;
    const found = (await history()).cards.find((entry) => entry.key === key);
    if (!found) throw new Error(`${key} was not returned`);
    return found;
  };
  const keys = async (input: Record<string, unknown> = {}) => (await history(input)).cards.map((entry) => entry.key);
  return { ...host, store, db, project, card, move, system, attach, detach, pr, history, one, keys };
}

describe("delivery history", () => {
  it("returns a card's times, statuses, sessions, verdicts and PRs", async () => {
    const f = setup();
    f.store.tasks.updateProject(f.project.id, { planning: "optional" });
    const plans = createPlanStore(f.db, f.store.tasks);
    at(t(11, 9));
    const epic = f.store.tasks.createTask({ projectId: f.project.id, title: "Epic", type: "epic" });
    const task = f.store.tasks.createTask({ projectId: f.project.id, title: "Deliver", epicId: epic.id });
    at(t(11, 10));
    plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n", summary: "Plan", author });
    at(t(11, 11));
    plans.setState(task.id, "approved", owner);
    f.move(task.id, "in_progress", t(11, 12));
    f.attach(task.id, "thr_worker", t(11, 12), "executor");
    const review = (verdict: "approve" | "changes", time: string) => {
      at(time);
      f.store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Reviewer", body: verdict, evidence: { kind: "review", head: "a".repeat(40), verdict, thread: "thr_review" } });
    };
    review("changes", t(11, 13));
    f.move(task.id, "in_review", t(11, 14));
    review("approve", t(11, 15));
    f.move(task.id, "done", t(11, 16));
    f.pr(task.id, 7, { state: "merged", mergedAt: t(11, 16) });

    expect(await f.one(task.id)).toEqual({
      key: task.key,
      title: "Deliver",
      type: "task",
      epicKey: epic.key,
      archived: false,
      createdAt: t(11, 9),
      startedAt: t(11, 12),
      closedAt: t(11, 16),
      outcome: "done",
      statuses: [
        { status: null, name: null, from: t(11, 9), to: t(11, 10) },
        { status: "planning", name: "Planning", from: t(11, 10), to: t(11, 12) },
        { status: "in_progress", name: "In Progress", from: t(11, 12), to: t(11, 14) },
        { status: "in_review", name: "In Review", from: t(11, 14), to: t(11, 16) },
        { status: "done", name: "Done", from: t(11, 16), to: null },
      ],
      sessions: [{ threadId: "thr_worker", role: "executor", spans: [{ from: t(11, 12), to: null }] }],
      reviews: [
        { kind: "plan", verdict: "approve", at: t(11, 11), threadId: null, version: 1 },
        { kind: "code", verdict: "changes", at: t(11, 13), threadId: "thr_review", head: "a".repeat(40) },
        { kind: "code", verdict: "approve", at: t(11, 15), threadId: "thr_review", head: "a".repeat(40) },
      ],
      prs: [{ repository: "owner/repo", number: 7, url: "https://github.com/owner/repo/pull/7", role: "delivers", state: "merged", mergedAt: t(11, 16), openedAt: null, additions: null, deletions: null, changedFiles: null }],
      pauses: [],
      gaps: ["initial_status_unknown"],
    });
  });

  it("returns cards closed or in work in the period and no others", async () => {
    const f = setup();
    const closedInside = f.card();
    f.move(closedInside.id, "in_progress", t(2));
    f.move(closedInside.id, "done", t(12));
    const working = f.card();
    f.move(working.id, "in_progress", t(3));
    const canceled = f.card();
    f.move(canceled.id, "canceled", t(13));
    const closedBefore = f.card();
    f.move(closedBefore.id, "in_progress", t(3));
    f.move(closedBefore.id, "done", t(5));
    const startedAfter = f.card();
    f.move(startedAfter.id, "todo", t(4));
    f.move(startedAfter.id, "in_progress", t(22));
    at(t(1));
    f.card();

    expect((await f.keys()).sort()).toEqual([closedInside.key, working.key, canceled.key].sort());
    expect(await f.one(canceled.id)).toMatchObject({ outcome: "canceled", closedAt: t(13), startedAt: null });
    expect(await f.one(working.id)).toMatchObject({ outcome: null, closedAt: null, startedAt: t(3) });
  });

  it("takes the start of work from the project's In progress role", async () => {
    const f = setup();
    f.store.tasks.updateProject(f.project.id, { statuses: [...DEFAULT_TASK_STATUSES, { id: "build", name: "Building" }], workflowPolicy: { inProgressStatus: "build" } as never });
    const task = f.card();
    f.move(task.id, "in_progress", t(11));
    f.move(task.id, "build", t(12));
    expect((await f.one(task.id)).startedAt).toBe(t(12));
  });

  it("pages by card and takes a bb project id", async () => {
    const f = setup();
    const cards = [f.card("in_progress"), f.card("in_progress"), f.card("in_progress")];
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: ReturnType<typeof deliveryHistory> = await f.history({ limit: 1, ...(cursor ? { cursor } : {}) });
      expect(page.cards).toHaveLength(1);
      seen.push(...page.cards.map((entry) => entry.key));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(cards.map((card) => card.key));
    expect(await f.keys({ projectId: "proj_example" })).toEqual(seen);
    await expect(f.history({ projectId: "proj_other" })).rejects.toThrow("Project not found: proj_other");
    await expect(f.history({ from: TO, to: FROM })).rejects.toThrow();
  });

  it("lists every plan verdict once, with or without a review attempt", async () => {
    const f = setup();
    f.store.tasks.updateProject(f.project.id, { planning: "optional" });
    const plans = createPlanStore(f.db, f.store.tasks);
    const flow = createPlanReviewFlow(f.bb, f.store);
    at(t(11, 9));
    const task = f.card();
    const save = (baseVersion: number, time: string) => {
      at(time);
      plans.save({ taskId: task.id, op: "replace", baseVersion, body: `# Plan ${baseVersion}\n`, summary: "Plan", author, editKind: "scope" });
    };
    save(0, t(11, 10));
    at(t(11, 11));
    plans.setState(task.id, "changes_requested", owner);
    save(1, t(11, 12));
    at(t(11, 13));
    plans.submit(task.id, author, "thr_reviewer");
    at(t(11, 14));
    expect(await flow.approve(task.id, reviewer, undefined, 2)).toMatchObject({ ok: true });
    save(2, t(11, 15));
    at(t(11, 16));
    plans.setState(task.id, "approved", owner);

    expect((await f.one(task.id)).reviews).toEqual([
      { kind: "plan", verdict: "changes", at: t(11, 11), threadId: null, version: 1 },
      { kind: "plan", verdict: "approve", at: t(11, 14), threadId: "thr_reviewer", version: 2 },
      { kind: "plan", verdict: "approve", at: t(11, 16), threadId: null, version: 3 },
    ]);
  });

  it("reads every form of a status entry", async () => {
    const f = setup();
    at(t(11, 9));
    const task = f.card();
    f.system(task.id, "Status changed to Todo by Owner", t(11, 10));
    f.system(task.id, "Status changed to In Progress automatically: a worker started", t(11, 11));
    f.system(task.id, "Status changed to In Review · dispatched to Reviewer", t(11, 12));
    f.system(task.id, "Status: In Review → Done (status deleted)", t(11, 13));
    f.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id);
    const card = await f.one(task.id);
    expect(card.statuses.map((segment) => [segment.status, segment.name])).toEqual([
      [null, null], ["todo", "Todo"], ["in_progress", "In Progress"], ["in_review", "In Review"], ["done", "Done"],
    ]);
    // The deletion entry records no move, so without a closure record the closing time is not known.
    expect(card).toMatchObject({ closedAt: null, gaps: ["initial_status_unknown", "status_history_incomplete"] });
  });

  it("keeps start, close and outcome of cards whose statuses were renamed", async () => {
    const f = setup();
    const statuses = (build: string, shipped: string) => [...DEFAULT_TASK_STATUSES, { id: "build", name: build }, { id: "shipped", name: shipped }];
    f.store.tasks.updateProject(f.project.id, { statuses: statuses("Building", "Shipped"), workflowPolicy: { inProgressStatus: "build", closedStatuses: ["done", "canceled", "shipped"] } as never });
    const working = f.card();
    f.move(working.id, "build", t(11));
    const shipped = f.card();
    f.move(shipped.id, "shipped", t(12));
    const passed = f.card();
    f.move(passed.id, "build", t(11));
    f.move(passed.id, "in_review", t(13));
    f.store.tasks.updateProject(f.project.id, { statuses: statuses("Making", "Released") });

    expect(await f.one(working.id)).toMatchObject({ startedAt: t(11), closedAt: null, outcome: null, gaps: ["initial_status_unknown"] });
    expect(await f.one(shipped.id)).toMatchObject({ closedAt: t(12), outcome: "done", gaps: ["initial_status_unknown"] });
    const earlier = await f.one(passed.id);
    expect(earlier.statuses[1]).toEqual({ status: null, name: "Building", from: t(11), to: t(13) });
    expect(earlier.gaps).toEqual(["initial_status_unknown", "status_history_incomplete"]);
  });

  it("returns a card created closed, without a closing time", async () => {
    const f = setup();
    at(t(11));
    const [done, canceled] = [f.card("done"), f.card("canceled")];
    at(t(2));
    f.card("done");

    expect((await f.keys()).sort()).toEqual([done.key, canceled.key].sort());
    expect(await f.one(done.id)).toMatchObject({ outcome: "done", closedAt: null, gaps: ["status_history_incomplete"] });
    expect(await f.one(canceled.id)).toMatchObject({ outcome: "canceled", closedAt: null, gaps: ["status_history_incomplete"] });
  });

  it("does not read a renamed status as the status its name begins with", async () => {
    const f = setup();
    const statuses = (name: string) => [...DEFAULT_TASK_STATUSES, { id: "todo_qa", name }];
    f.store.tasks.updateProject(f.project.id, { statuses: statuses("Todo (QA)") });
    const task = f.card();
    f.move(task.id, "todo_qa", t(11));
    f.move(task.id, "in_review", t(13));
    f.store.tasks.updateProject(f.project.id, { statuses: statuses("Checking") });

    const card = await f.one(task.id);
    expect(card.statuses[1]).toEqual({ status: null, name: "Todo (QA)", from: t(11), to: t(13) });
    expect(card.gaps).toContain("status_history_incomplete");
    expect(await f.keys({ from: t(11, 13), to: t(12) })).toEqual([task.key]);
  });

  it("does not read an archive restore as closing or starting a card", async () => {
    const f = setup();
    at(t(2));
    const done = f.card("done");
    const working = f.card("in_progress");
    const capture = captureProject(f.bb, f.store, f.project.id);
    f.move(done.id, "todo", t(5));
    f.move(working.id, "todo", t(5));
    at(t(12));
    const records = capture.records.map((record) => archiveTaskSchema.parse(record));
    restoreProject(f.bb, f.store, { manifest: capture.manifest, records }, new Map(), true);

    expect(await f.keys()).toEqual([working.key]);
    expect(await f.one(working.id)).toMatchObject({ startedAt: null, gaps: ["initial_status_unknown", "status_history_incomplete"] });
    const early = (await f.history({ from: t(1), to: t(5, 0) })).cards.find((card) => card.key === done.key)!;
    expect(early).toMatchObject({ outcome: "done", closedAt: null });
    expect(early.gaps).toContain("status_history_incomplete");
    expect(early.statuses.at(-1)).toMatchObject({ status: "done", from: t(12) });
  });

  it("does not read a status deletion as closing a card", async () => {
    const f = setup();
    f.store.tasks.updateProject(f.project.id, { statuses: [...DEFAULT_TASK_STATUSES, { id: "shipped", name: "Shipped" }], workflowPolicy: { closedStatuses: ["done", "canceled", "shipped"] } as never });
    const task = f.card();
    f.move(task.id, "shipped", t(2));
    at(t(12));
    f.store.tasks.updateProject(f.project.id, { statuses: [...DEFAULT_TASK_STATUSES], workflowPolicy: {} as never, statusMoves: { shipped: "done" } });

    expect(await f.one(task.id)).toMatchObject({ outcome: "done", closedAt: t(2) });
    // A card closed before closure records were written has only its entries.
    f.db.prepare("DELETE FROM task_closures").run();
    expect(await f.one(task.id)).toMatchObject({ closedAt: null, gaps: ["initial_status_unknown", "status_history_incomplete"] });
  });

  it("keeps a lead made by hand from a parent fallback after its archive", async () => {
    at(t(11, 8));
    const f = await closureFixture();
    disposers.push(() => f.harness.dispose());
    const task = f.card("Parent work");
    f.link(task, "thr_child", { origin: "delegate_existing", spawned: false });
    f.world.threads.set("thr_child", { archivedAt: 1, parentThreadId: "thr_parent" });
    f.world.threads.set("thr_parent", {});
    at(t(11, 9));
    await f.harness.emitThreadEvent("thread.archived", { thread: f.thread("thr_child", { archivedAt: 1, parentThreadId: "thr_parent" }) });
    const read = () => deliveryHistory(f.bb.storage.database(), f.store.tasks, { projectId: "proj_example", from: FROM, to: TO }).cards[0]!;
    const parent = () => read().sessions.find((session) => session.threadId === "thr_parent");
    // A bare fallback stands in for the worker and is no session of the card.
    expect(parent()).toBeUndefined();

    at(t(11, 10));
    await f.harness.callRpc("updateTaskThreadRole", { taskId: task.id, threadId: "thr_parent", role: "lead", expected: { role: null, historicalLead: false } });
    expect(parent()).toEqual({ threadId: "thr_parent", role: "lead", spans: [] });
    at(t(11, 11));
    f.world.threads.set("thr_parent", { archivedAt: 1 });
    await f.harness.emitThreadEvent("thread.archived", { thread: f.thread("thr_parent", { archivedAt: 1 }) });
    expect(f.store.tasks.listRetiredLeads(task.id).map((lead) => lead.threadId)).toEqual(["thr_parent"]);
    expect(parent()).toEqual({ threadId: "thr_parent", role: "lead", spans: [] });
    expect(read().gaps).toContain("session_times_incomplete");
  });

  it("times a parent fallback from its dispatch to the card", async () => {
    at(t(11, 8));
    const f = await closureFixture();
    disposers.push(() => f.harness.dispose());
    f.harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
    const task = f.card("Parent work");
    const other = f.card("Other work");
    f.link(task, "thr_child", { origin: "delegate_existing", spawned: false });
    f.world.threads.set("thr_child", { archivedAt: 1, parentThreadId: "thr_parent" });
    f.world.threads.set("thr_parent", {});
    at(t(11, 9));
    await f.harness.emitThreadEvent("thread.archived", { thread: f.thread("thr_child", { archivedAt: 1, parentThreadId: "thr_parent" }) });
    expect(f.origin(task.id, "thr_parent")).toMatchObject({ link_origin: "parent" });
    at(t(11, 10));
    await f.harness.callRpc("delegateToThread", { taskId: other.id, threadId: "thr_parent" });
    at(t(11, 12));
    await f.harness.callRpc("delegateToThread", { taskId: task.id, threadId: "thr_parent" });

    const { cards } = deliveryHistory(f.bb.storage.database(), f.store.tasks, { projectId: "proj_example", from: FROM, to: TO });
    const spans = (key: string) => cards.find((card) => card.key === key)!.sessions.find((session) => session.threadId === "thr_parent")!.spans;
    expect(spans("EXA-1")).toEqual([{ from: t(11, 12), to: null }]);
    expect(spans("EXA-2")).toEqual([{ from: t(11, 10), to: t(11, 12) }]);
  });

  it("gives a session's time back to a card it is dispatched to again", async () => {
    at(t(11, 8));
    const f = await closureFixture();
    disposers.push(() => f.harness.dispose());
    f.harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
    f.world.threads.set("thr_worker", {});
    const [a, b] = [f.card("First work"), f.card("Other work")];
    for (const [task, hour] of [[a, 9], [b, 10], [a, 12]] as const) {
      at(t(11, hour));
      await f.harness.callRpc("delegateToThread", { taskId: task.id, threadId: "thr_worker" });
    }

    const { cards } = deliveryHistory(f.bb.storage.database(), f.store.tasks, { projectId: "proj_example", from: FROM, to: TO });
    expect(cards.map((card) => card.sessions.flatMap((session) => session.spans))).toEqual([
      [{ from: t(11, 9), to: t(11, 10) }, { from: t(11, 12), to: null }],
      [{ from: t(11, 10), to: t(11, 12) }],
    ]);
  });

  it("returns a card whose status before the first change is unknown", async () => {
    const f = setup();
    at(t(11));
    const task = f.card("in_progress");
    f.move(task.id, "in_review", t(22));
    expect(await f.one(task.id)).toMatchObject({ startedAt: null, gaps: ["initial_status_unknown"] });
  });

  it("marks a session whose start has neither an end line nor a link", async () => {
    const f = setup();
    at(t(11));
    const task = f.card("in_progress");
    f.system(task.id, "Thread attached: @thread:thr_lost", t(11, 13), "thr_lost");
    f.db.prepare("UPDATE task_threads SET role = 'executor'").run();
    expect(await f.one(task.id)).toMatchObject({ sessions: [{ threadId: "thr_lost", spans: [{ from: t(11, 13), to: null }] }], gaps: ["session_times_incomplete", "role_unknown"] });
  });

  it("keeps the roles of detached sessions on an archived card", async () => {
    const f = setup();
    at(t(11, 9));
    const task = f.card("in_progress");
    const archived = f.attach(task.id, "thr_archived", t(11, 10), "review");
    const lead = f.attach(task.id, "thr_lead", t(11, 11), "lead");
    const manual = f.attach(task.id, "thr_manual", t(11, 12), "executor");
    const released = f.attach(task.id, "thr_released", t(11, 12), "critic");
    f.db.prepare("UPDATE task_threads SET historical_lead = 1 WHERE thread_id = 'thr_lead'").run();
    // A lead made by hand from a parent fallback: closing the card deletes its link in the database, past the store.
    f.attach(task.id, "thr_parent", t(11, 12), "lead");
    f.db.prepare("UPDATE task_threads SET preset_name = 'Parent thread' WHERE thread_id = 'thr_parent'").run();
    f.detach(archived, t(11, 13), "archived");
    f.detach(lead, t(11, 14), "released");
    f.detach(manual, t(11, 15), "manual");
    f.detach(released, t(11, 15), "released");
    f.move(task.id, "done", t(11, 16));
    expect(f.store.tasks.listTaskThreads(task.id)).toEqual([]);
    f.db.prepare("UPDATE tasks SET archived_at = ? WHERE id = ?").run(t(11, 17), task.id);

    const card = await f.one(task.id);
    expect(card.archived).toBe(true);
    expect(Object.fromEntries(card.sessions.map((session) => [session.threadId, session.role]))).toEqual({
      thr_archived: "review", thr_lead: "lead", thr_manual: "executor", thr_released: "critic", thr_parent: "lead",
    });
    expect(card.gaps).not.toContain("role_unknown");
  });

  it("keeps the last role of a session, through a reattachment and a cleared role", async () => {
    at(t(11, 9));
    const f = await closureFixture();
    disposers.push(() => f.harness.dispose());
    const task = f.card("Work");
    const link = () => f.link(task, "thr_worker", { origin: "manual", spawned: false });
    const setRole = (role: string) => f.bb.storage.database().prepare("UPDATE task_threads SET role = ? WHERE thread_id = 'thr_worker'").run(role);
    const detach = () => f.store.tasks.deleteTaskThread(f.store.tasks.getTaskThreadByThreadId(task.id, "thr_worker")!.id);
    const role = () => deliveryHistory(f.bb.storage.database(), f.store.tasks, { projectId: "proj_example", from: FROM, to: TO }).cards[0]!.sessions.find((session) => session.threadId === "thr_worker")!.role;
    f.world.threads.set("thr_worker", {});
    link();
    setRole("planner");
    detach();
    link();
    setRole("executor");
    at(t(11, 13));
    await f.harness.callRpc("updateTaskThreadRole", { taskId: task.id, threadId: "thr_worker", role: null, expected: { role: "executor", historicalLead: false } });
    expect(f.store.tasks.getTaskThreadByThreadId(task.id, "thr_worker")!.role).toBeNull();
    expect(role()).toBe("executor");
    detach();
    expect(role()).toBe("executor");
  });

  it("keeps the role of an imported retired lead, unless a newer role is saved", async () => {
    const f = setup();
    at(t(11, 9));
    const task = f.card("in_progress");
    f.detach(f.attach(task.id, "thr_lead", t(11, 10), "lead"), t(11, 11), "released");
    const capture = captureProject(f.bb, f.store, f.project.id);
    const restore = (retiredAt: string) => {
      const records = capture.records.map((record) => archiveTaskSchema.parse(record));
      for (const lead of records.flatMap((record) => record.retiredLeads ?? [])) lead.retiredAt = retiredAt;
      f.db.prepare("DELETE FROM task_retired_leads").run();
      restoreProject(f.bb, f.store, { manifest: capture.manifest, records }, new Map(), true);
    };
    const role = async () => (await f.one(task.id)).sessions.find((session) => session.threadId === "thr_lead")!.role;
    const reattach = (time: string, as?: string) => f.detach(f.attach(task.id, "thr_lead", time, as), time, "manual");

    f.db.prepare("DELETE FROM task_session_roles").run();
    restore(t(11, 11));
    expect(await role()).toBe("lead");
    const link = f.attach(task.id, "thr_lead", t(11, 12));
    expect(f.store.tasks.listRetiredLeads(task.id)).toEqual([]);
    expect(await role()).toBe("lead");
    f.detach(link, t(11, 13), "manual");
    expect(await role()).toBe("lead");

    reattach(t(11, 14), "executor");
    restore("2000-01-01T00:00:00.000Z");
    expect(f.store.tasks.listRetiredLeads(task.id)).toHaveLength(1);
    expect(await role()).toBe("executor");
    restore("2100-01-01T00:00:00.000Z");
    expect(await role()).toBe("lead");

    // An archive may leave the milliseconds out: times are compared as times, not as text.
    f.db.prepare("UPDATE task_session_roles SET role = 'executor', saved_at = '2100-01-02T12:00:00.500Z'").run();
    restore("2100-01-02T12:00:00Z");
    expect(await role()).toBe("executor");
    restore("2100-01-02T12:00:01Z");
    expect(await role()).toBe("lead");
  });

  it("keeps the role of a session whose link an import gives to another session", async () => {
    const f = setup();
    at(t(11, 9));
    const task = f.card("in_progress");
    f.attach(task.id, "thr_first", t(11, 10), "planner");
    const capture = captureProject(f.bb, f.store, f.project.id);
    const records = capture.records.map((record) => archiveTaskSchema.parse(record));
    Object.assign(records[0]!.threads[0]!, { threadId: "thr_next", role: "executor" });
    restoreProject(f.bb, f.store, { manifest: capture.manifest, records }, new Map(), true);

    expect(f.store.tasks.listTaskThreads(task.id).map((link) => [link.threadId, link.role])).toEqual([["thr_next", "executor"]]);
    expect(Object.fromEntries((await f.one(task.id)).sessions.map((session) => [session.threadId, session.role]))).toEqual({ thr_first: "planner", thr_next: "executor" });
  });

  it("names the managers of the period, for every board of a bb project", async () => {
    const f = setup();
    const second = f.store.tasks.createProject({ name: "Second", prefix: "SEC", color: "blue", linkedBbProjectId: "proj_example" });
    const appoint = (trackerId: string, manager: string | null, time: string) => {
      at(time);
      assignManager(f.bb, trackerId, manager);
    };
    appoint(f.project.id, "thr_old", t(2));
    appoint(f.project.id, "thr_first", t(5));
    appoint(f.project.id, "thr_second", t(15));
    appoint(second.id, "thr_other", t(12));
    appoint(f.project.id, "thr_late", t(25));

    const first = { trackerId: f.project.id, threadId: "thr_first", from: t(5), to: t(15) };
    const next = { trackerId: f.project.id, threadId: "thr_second", from: t(15), to: t(25) };
    expect((await f.history()).managers).toEqual([first, next]);
    expect((await f.history({ projectId: "proj_example" })).managers).toEqual([first, next, { trackerId: second.id, threadId: "thr_other", from: t(12), to: null }]);
  });

  it("returns a stretch with an unknown manager as such", async () => {
    const f = setup();
    const insert = f.db.prepare("INSERT INTO manager_history (tracker_id, thread_id, candidates, started_at, ended_at) VALUES (?, ?, ?, ?, ?)");
    insert.run(f.project.id, null, JSON.stringify(["thr_a", "thr_b"]), t(11, 10), t(11, 12));
    insert.run(f.project.id, "thr_c", null, t(11, 12), null);
    const unknown = { trackerId: f.project.id, threadId: null, candidates: ["thr_a", "thr_b"], from: t(11, 10), to: t(11, 12) };
    const known = { trackerId: f.project.id, threadId: "thr_c", from: t(11, 12), to: null };
    const managers = async (from: string, to: string) => (await f.history({ from, to })).managers;

    expect(await managers(t(11, 8), t(11, 10))).toEqual([]);
    expect(await managers("2026-10-11T11:15:00Z", "2026-10-11T11:45:00Z")).toEqual([unknown]);
    expect(await managers(t(11, 12), t(11, 14))).toEqual([known]);
    expect(await managers("2026-10-11T11:30:00Z", "2026-10-11T12:30:00Z")).toEqual([unknown, known]);
  });

  it("marks a PR without a current state and leaves an excluded one out", async () => {
    const f = setup();
    at(t(11));
    const task = f.card("in_progress");
    f.pr(task.id, 1, null);
    f.pr(task.id, 2, { state: "open", mergedAt: null }, { excluded: true });
    f.pr(task.id, 3, { state: "open", mergedAt: null }, { error: "refresh failed" });
    const card = await f.one(task.id);
    expect(card.prs.map((pr) => [pr.number, pr.state])).toEqual([[1, null], [3, "open"]]);
    expect(card.gaps).toEqual(["pr_state_unknown"]);
  });

  it("returns a PR's open time and size, and null while they are not known", async () => {
    const f = setup();
    at(t(11));
    const task = f.card("in_progress");
    f.pr(task.id, 1, { state: "open", mergedAt: null, openedAt: t(10), additions: 12, deletions: 0, changedFiles: 3 });
    // Saved before the fields were read.
    f.pr(task.id, 2, { state: "merged", mergedAt: t(11) });
    f.pr(task.id, 3, null);

    expect((await f.one(task.id)).prs.map((pr) => [pr.number, pr.openedAt, pr.additions, pr.deletions, pr.changedFiles])).toEqual([
      [1, t(10), 12, 0, 3],
      [2, null, null, null, null],
      [3, null, null, null, null],
    ]);
  });

  it("returns each pause with its reason, while it runs and after it ends", async () => {
    const f = setup();
    at(t(11, 8));
    const task = f.card("in_progress");
    const quiet = f.card("in_progress");
    const signal = (kind: "background" | "held" | "owner_question", reason: string, hour: number, applied = true) => {
      at(t(11, hour));
      f.db.transaction(() => startSignalPause(f.db, task.id, kind, `thr_${hour}`, reason, applied))();
    };
    at(t(11, 9));
    startManualPause(f.db, task.id, "Lunch", 24 * 3_600_000, "owner");
    signal("owner_question", "waiting on owner question q_example", 10);
    signal("owner_question", "waiting on Oracle question q_other", 11);
    signal("background", "background work", 12);
    signal("held", "waiting on EXA-9", 13);
    // Only logged: it never paused the card.
    signal("held", "waiting on EXA-8", 14, false);
    const pauses = (to: string | null) => [
      { reason: "manual", from: t(11, 9), to },
      { reason: "owner_question", from: t(11, 10), to },
      { reason: "other", from: t(11, 11), to },
      { reason: "other", from: t(11, 12), to },
      { reason: "other", from: t(11, 13), to },
    ];

    expect((await f.one(task.id)).pauses).toEqual(pauses(null));
    at(t(11, 15));
    f.db.transaction(() => {
      for (const kind of ["manual", "owner_question", "background", "held"]) endPauses(f.db, task.id, "resume", "owner", { signal: kind });
    })();
    expect((await f.one(task.id)).pauses).toEqual(pauses(t(11, 15)));
    expect((await f.one(quiet.id)).pauses).toEqual([]);
  });

  it("keeps a pause after the pause journal is cleaned", async () => {
    const f = setup();
    at(t(11, 9));
    const task = f.card("in_progress");
    startManualPause(f.db, task.id, "Lunch", 3_600_000, "owner");
    at(t(11, 10));
    f.db.transaction(() => endPauses(f.db, task.id, "resume", "owner"))();
    // 91 days later.
    at("2027-01-10T12:00:00.000Z");
    samplePauses(f.bb);

    expect(f.db.prepare("SELECT count(*) AS n FROM pause_log WHERE task_id = ?").get(task.id)).toEqual({ n: 0 });
    expect((await f.one(task.id)).pauses).toEqual([{ reason: "manual", from: t(11, 9), to: t(11, 10) }]);
  });

  it("describes a reply of an older Work Board, without pauses and PR size", () => {
    const card = { key: "EXA-1", title: "Work", type: "task", epicKey: null, archived: false, createdAt: t(11), startedAt: null, closedAt: null, outcome: null, statuses: [], sessions: [], reviews: [], gaps: [],
      prs: [{ repository: "owner/repo", number: 1, url: "https://github.com/owner/repo/pull/1", role: "delivers", state: "open", mergedAt: null }] };
    expect(publicRpcContract.deliveryHistory.output.shape.cards.parse([card])).toEqual([card]);
  });

  it("splits one session's time between cards without overlap, across projects and pages", async () => {
    const f = setup();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
    at(t(11, 8));
    const [a, b, c] = [f.card("in_progress"), f.card("in_progress"), f.card("in_progress", other.id)];
    const links = [f.attach(a.id, "thr_shared", t(11, 9)), f.attach(b.id, "thr_shared", t(11, 10)), f.attach(c.id, "thr_shared", t(11, 11))];
    for (const card of [a, b]) f.system(card.id, "Thread attached: @thread:thr_shared", t(11, 12), "thr_shared");
    for (const link of links) f.detach(link, t(11, 14), "manual");

    for (const limit of [200, 1]) {
      const spans: { from: number; to: number }[] = [];
      for (const projectId of [f.project.id, other.id]) {
        let cursor: string | null = null;
        do {
          const page: ReturnType<typeof deliveryHistory> = await f.history({ projectId, limit, ...(cursor ? { cursor } : {}) });
          spans.push(...page.cards.flatMap((card) => card.sessions.flatMap((session) => session.spans.map((span) => ({ from: Date.parse(span.from), to: Date.parse(span.to!) })))));
          cursor = page.nextCursor;
        } while (cursor);
      }
      spans.sort((x, y) => x.from - y.from);
      for (let i = 1; i < spans.length; i++) expect(spans[i]!.from).toBeGreaterThanOrEqual(spans[i - 1]!.to);
      expect(spans.reduce((sum, span) => sum + span.to - span.from, 0)).toBe(5 * 3_600_000);
    }
  });

  it("times a dispatched session until its archive at close", async () => {
    at(t(11, 9));
    const f = await closureFixture();
    disposers.push(() => f.harness.dispose());
    const task = f.card();
    const preset = f.store.tasks.createPreset({ name: "Worker", providerId: "claude-code", modelId: "m", reasoningLevel: "high", serviceTier: null, permissionMode: "full", environmentKind: "project-default", baseBranch: null, machineId: null, instructions: "", builtin: false });
    f.harness.sdk.stub("threads.spawn", async () => ({ id: "thr_spawned" }));
    at(t(11, 10));
    await f.harness.callRpc("delegate", { taskId: task.id, presetId: preset.id });
    at(t(11, 12));
    await f.close(task);
    at(t(12));

    const [card] = deliveryHistory(f.bb.storage.database(), f.store.tasks, { projectId: "proj_example", from: FROM, to: TO }).cards;
    expect(card!.sessions).toEqual([{ threadId: "thr_spawned", role: null, spans: [{ from: t(11, 10), to: t(11, 12) }] }]);
    expect(card!.gaps).toContain("role_unknown");
    expect(card!.gaps).not.toContain("session_times_incomplete");
    expect(taskCostSpans(f.bb.storage.database(), task.id).spans).toEqual([{ threadId: "thr_spawned", from: Date.parse(t(11, 10)), to: Date.parse(t(11, 12)) }]);
  });
});
