import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MANAGER } from "../attention/fixtures";
import { initializeTasksSchema, MIGRATIONS } from "../db/schema";
import { fixture, fixtures } from "../schedule/fixture";
import { receiptPolling } from "../steer";
import { sweepQueueStarts } from "./executor-start";
import { drainStartReminders, stayOf, sweepStartQueues } from "./start-queue";
import { registerQueue } from "./index";
import { currentStay } from "./store";

const LEAD_A = "thr_lead_a", LEAD_B = "thr_lead_b";
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof fixture>;
const addLead = (f: F, task: { id: string }, thread: string, extra: { position?: number; actor?: string } = {}) =>
  f.call("queueAdd", { taskId: task.id, threadId: thread, actor: extra.actor ?? "owner", ...(extra.position ? { position: extra.position } : {}) });
const addLeadless = (f: F, task: { id: string }, extra: { position?: number; actor?: string } = {}) =>
  f.call("queueAdd", { taskId: task.id, start: true, actor: extra.actor ?? MANAGER, ...(extra.position ? { position: extra.position } : {}) });
const order = async (f: F) => (await f.call("projectQueueList", { projectId: f.tracker.id })).entries.map((entry: { key: string; threadId: string | null; position: number }) => `${entry.position}:${entry.key}:${entry.threadId ?? "-"}`);
const keysInOrder = async (f: F) => (await f.call("projectQueueList", { projectId: f.tracker.id })).entries.map((entry: { key: string }) => entry.key);
const startThread = (f: F, task: { id: string }, actor = MANAGER) => f.call("startNow", { taskId: task.id, launch: { kind: "thread" }, actor });
const logRows = (f: F, taskId?: string) => f.db.prepare<[string | null, string | null], { task_id: string; thread_id: string; action: string; cause: string | null; old_position: number | null; new_position: number | null; lane_head_departure: number | null }>(
  "SELECT task_id, thread_id, action, cause, old_position, new_position, lane_head_departure FROM task_queue_log WHERE (? IS NULL OR task_id=?) AND action<>'mode' ORDER BY id").all(taskId ?? null, taskId ?? null);
const toManager = (f: F) => f.threads.requests.filter((request) => request.threadId === MANAGER && request.text.includes("'s queue and can start"));
/** Real launches only: the builder's dry run happens while a start is prepared, before anything is claimed. */
const launches = (f: F) => f.world.starts.filter((start) => !start.dryRun);
/** Starts `begin` with the next thread read held, and returns once that read is the one waiting: what the test changes next happens during the start's own await. */
async function held<T>(f: F, begin: () => Promise<T>): Promise<{ result: Promise<T>; release: () => void }> {
  let release!: () => void;
  f.threads.getGateOnce = new Promise<void>((resolve) => { release = resolve; });
  const result = begin();
  result.catch(() => undefined);
  await vi.waitFor(() => expect(f.threads.getGateOnce).toBeUndefined());
  return { result, release };
}
const sentTo = (f: F, threadId: string) => f.threads.requests.filter((request) => request.threadId === threadId);

describe("one queue per project", () => {
  it("keeps every lead's cards and the cards with no lead in one order with project-wide ranks", async () => {
    const f = fixture();
    const [a1, b1, s1, a2, b2] = ["A1", "B1", "S1", "A2", "B2"].map((title) => f.card(title, "todo"));
    await addLead(f, a1!, LEAD_A); await addLead(f, b1!, LEAD_B); await addLeadless(f, s1!); await addLead(f, a2!, LEAD_A); await addLead(f, b2!, LEAD_B);
    expect(await order(f)).toEqual([`1:${a1!.key}:${LEAD_A}`, `2:${b1!.key}:${LEAD_B}`, `3:${s1!.key}:-`, `4:${a2!.key}:${LEAD_A}`, `5:${b2!.key}:${LEAD_B}`]);
    // The legacy groups are read-only views of the same rows: per lead, in the project's order, with project-wide ranks.
    const groups = (await f.call("queueList", { projectId: f.tracker.id })).queues;
    const view = (queue: { kind: string; threadId: string | null; entries: { key: string; position: number }[] }) => [queue.kind, queue.threadId, queue.entries.map((entry) => `${entry.position}:${entry.key}`)];
    expect(groups.map(view)).toEqual(expect.arrayContaining([["executor", LEAD_A, [`1:${a1!.key}`, `4:${a2!.key}`]], ["executor", LEAD_B, [`2:${b1!.key}`, `5:${b2!.key}`]], ["start", null, [`3:${s1!.key}`]]]));
    expect((await f.call("queueList", { threadId: LEAD_A })).queues.map(view)).toEqual([["executor", LEAD_A, [`1:${a1!.key}`, `4:${a2!.key}`]]]);
    expect((await f.call("queueList", { projectId: f.tracker.id, start: true })).queues.map(view)).toEqual([["start", null, [`3:${s1!.key}`]]]);
    // Waiting text comes from the lead's own cards: a2 waits behind a1, whatever its rank.
    const entries = (await f.call("projectQueueList", { projectId: f.tracker.id })).entries;
    expect(entries.find((entry: { key: string }) => entry.key === a2!.key).waiting).toMatchObject({ reason: "behind_head", detail: `waiting behind ${a1!.key}` });
    expect(entries.find((entry: { key: string }) => entry.key === b2!.key).waiting).toMatchObject({ reason: "behind_head", detail: `waiting behind ${b1!.key}` });
    const meta = (await f.call("listTaskCardMeta", { taskIds: [a2!.id, b1!.id, s1!.id] })).metadata;
    const queueOf = (id: string) => meta.find((item: { taskId: string }) => item.taskId === id).queue;
    expect(queueOf(a2!.id)).toMatchObject({ kind: "executor", threadId: LEAD_A, position: 4, lanePosition: 2 });
    expect(queueOf(b1!.id)).toMatchObject({ kind: "executor", threadId: LEAD_B, position: 2, lanePosition: 1 });
    expect(queueOf(s1!.id)).toMatchObject({ kind: "start", threadId: null, position: 3 });
  });

  it("keeps projects apart", async () => {
    const f = fixture();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
    const [a, b] = [f.card("A", "todo"), f.store.tasks.createTask({ projectId: other.id, title: "B", status: "todo" })];
    await addLead(f, a, LEAD_A); await addLead(f, b, LEAD_A, { actor: "owner" });
    expect(await order(f)).toEqual([`1:${a.key}:${LEAD_A}`]);
    expect((await f.call("projectQueueList", { projectId: other.id })).entries.map((entry: { key: string; position: number }) => `${entry.position}:${entry.key}`)).toEqual([`1:${b.key}`]);
    await f.call("queueRemove", { taskId: a.id, actor: "owner" });
    expect((await f.call("projectQueueList", { projectId: other.id })).entries).toHaveLength(1);
    await expect(f.call("projectQueueList", { projectId: "01HZZZZZZZZZZZZZZZZZZZZZZZ" })).rejects.toThrow(/Project not found/);
  });

  it("lets a lead only append, and reorder its own cards among the ranks it already holds", async () => {
    const f = fixture();
    const [a1, b1, a2, s1, a3] = ["A1", "B1", "A2", "S1", "A3"].map((title) => f.card(title, "todo"));
    await addLead(f, a1!, LEAD_A); await addLead(f, b1!, LEAD_B); await addLead(f, a2!, LEAD_A); await addLeadless(f, s1!);
    // An explicit position that would insert before an existing row is refused for a lead; the end is allowed.
    await expect(addLead(f, a3!, LEAD_A, { actor: LEAD_A, position: 1 })).rejects.toThrow(/Only the project's manager or the owner can put a card ahead/);
    await expect(addLead(f, a3!, LEAD_A, { actor: LEAD_A, position: 3 })).rejects.toThrow(/ahead/);
    await addLead(f, a3!, LEAD_A, { actor: LEAD_A, position: 99 });
    expect(await keysInOrder(f)).toEqual([a1!.key, b1!.key, a2!.key, s1!.key, a3!.key]);
    // A rank held by another destination is refused.
    await expect(f.call("queueMove", { taskId: a3!.id, position: 2, actor: LEAD_A })).rejects.toThrow(/held by thr_lead_b/);
    await expect(f.call("queueMove", { taskId: a3!.id, position: 4, actor: LEAD_A })).rejects.toThrow(/held by no lead/);
    // Its own slots (1, 3, 5) can be reordered; every other row keeps its rank.
    await f.call("queueMove", { taskId: a3!.id, position: 1, actor: LEAD_A });
    expect(await keysInOrder(f)).toEqual([a3!.key, b1!.key, a1!.key, s1!.key, a2!.key]);
    await f.call("queueMove", { taskId: a3!.id, position: 3, actor: LEAD_A });
    expect(await keysInOrder(f)).toEqual([a1!.key, b1!.key, a3!.key, s1!.key, a2!.key]);
    // It cannot touch another lead's or an unassigned card; it may remove its own.
    await expect(f.call("queueMove", { taskId: b1!.id, position: 1, actor: LEAD_A })).rejects.toThrow(/Only the lead thr_lead_b/);
    await expect(f.call("queueRemove", { taskId: s1!.id, actor: LEAD_A })).rejects.toThrow(/Only the project's manager/);
    await f.call("queueRemove", { taskId: a3!.id, actor: LEAD_A });
    expect(await keysInOrder(f)).toEqual([a1!.key, b1!.key, s1!.key, a2!.key]);
  });

  it("lets the manager and the owner place a card at any rank across destinations", async () => {
    const f = fixture();
    const [a1, b1, a2, s1] = ["A1", "B1", "A2", "S1"].map((title) => f.card(title, "todo"));
    await addLead(f, a1!, LEAD_A); await addLead(f, b1!, LEAD_B); await addLead(f, a2!, LEAD_A); await addLeadless(f, s1!);
    await f.call("queueMove", { taskId: s1!.id, position: 1, actor: MANAGER });
    expect(await keysInOrder(f)).toEqual([s1!.key, a1!.key, b1!.key, a2!.key]);
    await f.call("queueMove", { taskId: b1!.id, position: 1, actor: "owner" });
    expect(await keysInOrder(f)).toEqual([b1!.key, s1!.key, a1!.key, a2!.key]);
    await addLead(f, f.card("A3", "todo"), LEAD_A, { actor: MANAGER, position: 2 });
    expect((await keysInOrder(f))[1]).toMatch(/^ATT-/);
    expect(await f.call("queueMove", { taskId: a2!.id, position: 99, actor: MANAGER })).toMatchObject({ position: 5, kind: "executor", threadId: LEAD_A });
  });

  it("attributes every log row to the destination of its own card with project-wide ranks, and marks a lane head's departure", async () => {
    const f = fixture();
    const [b1, a1, a2, s1] = [f.card("B1", "todo"), f.card("A1", "in_progress"), f.card("A2", "todo"), f.card("S1", "todo")];
    await addLead(f, b1, LEAD_B); await addLead(f, a1, LEAD_A); await addLead(f, a2, LEAD_A); await addLeadless(f, s1);
    f.db.prepare("DELETE FROM task_queue_log").run();
    await f.call("queueMove", { taskId: s1.id, position: 1, actor: MANAGER });
    expect(logRows(f).map((row) => [row.task_id === s1.id ? "S1" : row.task_id === b1.id ? "B1" : row.task_id === a1.id ? "A1" : "A2", row.thread_id, row.action, row.old_position, row.new_position])).toEqual([
      ["S1", "start", "move", 4, 1], ["B1", LEAD_B, "move", 1, 2], ["A1", LEAD_A, "move", 2, 3], ["A2", LEAD_A, "move", 3, 4],
    ]);
    // The lead's first card (at project rank 3) reaches review: a departure of its lane head, with the shifts of others logged under their own destinations.
    f.db.prepare("DELETE FROM task_queue_log").run();
    f.store.tasks.updateTask(a1.id, { status: "in_review", statusLog: { by: "Owner" } });
    expect(logRows(f).map((row) => [row.task_id === a1.id ? "A1" : row.task_id === a2.id ? "A2" : "other", row.thread_id, row.action, row.cause, row.old_position, row.new_position, row.lane_head_departure])).toEqual([
      ["A2", LEAD_A, "advance", "shift", 4, 3, null], ["A1", LEAD_A, "remove", "review", 3, null, 1],
    ]);
    // A removal of a card that is not its destination's first is not a head departure; other destinations' shifts keep their own thread.
    f.db.prepare("DELETE FROM task_queue_log").run();
    await f.call("queueRemove", { taskId: s1.id, actor: MANAGER });
    expect(logRows(f).map((row) => [row.thread_id, row.action, row.old_position, row.new_position, row.lane_head_departure])).toEqual([
      [LEAD_B, "advance", 2, 1, null], [LEAD_A, "advance", 3, 2, null], ["start", "remove", 1, null, 1],
    ]);
    await f.call("queueAdd", { taskId: a1.id, threadId: LEAD_A, actor: "owner" }).catch(() => undefined);
    f.db.prepare("DELETE FROM task_queue_log").run();
    await f.call("queueRemove", { taskId: a2.id, actor: "owner" });
    expect(logRows(f, a2.id)).toEqual([expect.objectContaining({ thread_id: LEAD_A, action: "remove", lane_head_departure: 1 })]);
  });

  it("names the card that left the lead's first place as the reason the next card can start, even from a project rank above one", async () => {
    const f = fixture();
    const [b1, a1, a2] = [f.card("B1", "todo"), f.card("A1", "in_progress"), f.card("A2", "todo")];
    await addLead(f, b1, LEAD_B); await addLead(f, a1, LEAD_A); await addLead(f, a2, LEAD_A);
    f.store.tasks.updateTask(a1.id, { status: "in_review", statusLog: { by: "Owner" } });
    await sweepStartQueues(f.bb); await sweepStartQueues(f.bb);
    const text = toManager(f).map((request) => request.text);
    expect(text.filter((line) => line.includes(`${a2.key}](`))).toHaveLength(1);
    expect(text.find((line) => line.includes(`${a2.key}](`))).toContain(`can start: ${a1.key} reached review and its predecessors are Done`);
    expect(text.find((line) => line.includes(`${b1.key}](`))).not.toContain("reached review");
  });

  it("refuses a status change into work for a waiting card with a hint that names the lead's front card and its project rank", async () => {
    const f = fixture();
    const [b1, a1, a2] = [f.card("B1", "todo"), f.card("A1", "todo"), f.card("A2", "todo")];
    await addLead(f, b1, LEAD_B); await addLead(f, a1, LEAD_A); await addLead(f, a2, LEAD_A);
    expect(() => f.store.tasks.updateTask(a2.id, { status: "in_progress", statusLog: { by: "Owner" } })).toThrow(new RegExp(`${a2.key} is queued behind ${a1.key} for thr_lead_a[\\s\\S]*queue move ${a2.key} --position 2 `));
    // Several leads can have an active card at once: the second lead's current card starts at rank two while the first lead's card is in work.
    f.store.tasks.updateTask(b1.id, { status: "in_progress", statusLog: { by: "Owner" } });
    f.store.tasks.updateTask(a1.id, { status: "in_progress", statusLog: { by: "Owner" } });
    expect(await keysInOrder(f)).toEqual([b1.key, a1.key, a2.key]);
    // Putting a waiting card ahead of the same lead's card in work keeps the existing refusal.
    await expect(f.call("queueMove", { taskId: a2.id, position: 2, actor: "owner" })).rejects.toThrow(/behind another card of the same lead/);
  });

  it("works with the queue off, as before", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    f.db.prepare("INSERT INTO queue_modes(project_id, mode, changed_at) VALUES (?, 'off', ?)").run(f.tracker.id, new Date().toISOString());
    await expect(addLead(f, a, LEAD_A)).rejects.toThrow(/the queue is off/);
  });
});

describe("the public queue commands", () => {
  const run = (f: F, args: string[], thread = "owner-cli") => { Object.assign(process.env, { BB_THREAD_ID: thread }); return f.harness.runCli(args); };

  it("adds with --thread and --start, lists in every form, moves and removes on the one queue", async () => {
    const f = fixture();
    const p = f.tracker.prefix;
    const [a1, b1, s1, a2] = ["A1", "B1", "S1", "A2"].map((title) => f.card(title, "todo"));
    expect((await run(f, ["queue", "add", a1!.key, "--thread", LEAD_A, "--project", p], MANAGER)).stdout).toContain(`${a1!.key} is #1 in the project queue for ${LEAD_A}`);
    expect((await run(f, ["queue", "add", b1!.key, "--thread", LEAD_B], MANAGER)).exitCode).toBe(0);
    expect((await run(f, ["queue", "add", s1!.key, "--start"], MANAGER)).stdout).toContain(`${s1!.key} is #3 in the project queue, no lead`);
    expect((await run(f, ["queue", "add", a2!.key, "--thread", LEAD_A], LEAD_A)).stdout).toContain("#4");
    expect((await run(f, ["queue", "add", a2!.key, "--thread", LEAD_A, "--start"], MANAGER)).exitCode).not.toBe(0);
    // The project-wide list: one list, a lead on each card, nullable for none.
    const all = JSON.parse((await run(f, ["queue", "list", "--all", "--project", p, "--json"])).stdout);
    expect(Object.keys(all)).toEqual(["entries"]);
    expect(all.entries.map((entry: { key: string; threadId: string | null; position: number }) => [entry.position, entry.key, entry.threadId])).toEqual([[1, a1!.key, LEAD_A], [2, b1!.key, LEAD_B], [3, s1!.key, null], [4, a2!.key, LEAD_A]]);
    expect((await run(f, ["queue", "list", "--all", "--project", p])).stdout).toMatch(/#3 .* no lead/);
    expect((await run(f, ["queue", "list", "--all"])).exitCode).not.toBe(0);
    expect((await run(f, ["queue", "list", "--all", "--project", p, "--thread", LEAD_A])).exitCode).not.toBe(0);
    expect((await run(f, ["queue", "list", "--all", "--project", p, "--start"])).exitCode).not.toBe(0);
    // The older forms keep their `{ queues }` shape.
    const own = JSON.parse((await run(f, ["queue", "list", "--json"], LEAD_A)).stdout);
    expect(Object.keys(own)).toEqual(["queues"]);
    expect(own.queues[0].entries.map((entry: { key: string; position: number }) => [entry.key, entry.position])).toEqual([[a1!.key, 1], [a2!.key, 4]]);
    expect((await run(f, ["queue", "list"], LEAD_A)).stdout).toContain(`Current #1  ${a1!.key}`);
    const filtered = JSON.parse((await run(f, ["queue", "list", "--project", p, "--json"], LEAD_B)).stdout);
    expect(filtered.queues).toHaveLength(1);
    expect(filtered.queues[0].threadId).toBe(LEAD_B);
    const leadless = JSON.parse((await run(f, ["queue", "list", "--start", "--project", p, "--json"])).stdout);
    expect(leadless.queues.map((queue: { kind: string; entries: { key: string }[] }) => [queue.kind, queue.entries.map((entry) => entry.key)])).toEqual([["start", [s1!.key]]]);
    // Move and remove address the project-wide rank.
    expect((await run(f, ["queue", "move", s1!.key, "--position", "1"], MANAGER)).stdout).toContain(`${s1!.key} is #1 in the project queue, no lead`);
    expect(await keysInOrder(f)).toEqual([s1!.key, a1!.key, b1!.key, a2!.key]);
    expect((await run(f, ["queue", "remove", s1!.key], MANAGER)).stdout).toBe(`${s1!.key} left the project queue`);
    expect((await run(f, ["queue", "remove", a2!.key], LEAD_A)).stdout).toContain(`left the project queue (it was queued for ${LEAD_A})`);
    expect(await keysInOrder(f)).toEqual([a1!.key, b1!.key]);
  });
});

describe("the manual start of a queued card", () => {
  it("sends a card with a lead to that lead, at any project rank, and starts a card with no lead in a new session", async () => {
    const f = fixture();
    const [b1, s1, a1] = [f.card("B1", "todo"), f.card("S1", "todo"), f.card("A1", "todo")];
    await addLead(f, b1, LEAD_B); await addLeadless(f, s1); await addLead(f, a1, LEAD_A);
    // A1 is third in the project, yet it is its lead's current card: another lead's rank does not block it.
    expect(await startThread(f, a1)).toMatchObject({ queueStart: { state: "sent", threadId: LEAD_A } });
    expect(sentTo(f, LEAD_A)).toHaveLength(1);
    expect(sentTo(f, LEAD_B)).toHaveLength(0);
    expect(f.store.tasks.getTask(a1.id)!.status).toBe("in_progress");
    expect(f.world.starts).toHaveLength(0);
    // The card with no lead is not first in the project, and a named card need not be: it goes through the builder, never to a lead.
    const sends = f.threads.sends;
    const launched = await f.call("startNow", { taskId: s1.id, launch: f.gate, actor: "thr_setter" });
    expect(launched.scheduledStart).toMatchObject({ state: "launched", manual: true });
    expect(f.world.starts.length).toBeGreaterThan(0);
    expect(f.threads.sends).toBe(sends);
    expect(f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM queue_starts").get()!.n).toBe(1);
    // A card with a lead takes no builder arguments, and a card with no lead no `thread` start.
    await expect(f.call("startNow", { taskId: b1.id, launch: { kind: "gate", args: ["--role", "impl"] }, actor: MANAGER })).rejects.toThrow(/queued for thr_lead_b: the session already exists/);
    await expect(startThread(f, f.card("Free", "todo"))).rejects.toThrow(/not queued for a lead/);
  });

  it("refuses a lead's waiting card, and sends nothing when only the global order changes", async () => {
    const f = fixture();
    const [a1, b1, a2] = [f.card("A1", "todo"), f.card("B1", "todo"), f.card("A2", "todo")];
    await addLead(f, a1, LEAD_A); await addLead(f, b1, LEAD_B); await addLead(f, a2, LEAD_A);
    await expect(startThread(f, a2)).rejects.toThrow(new RegExp(`${a2.key} is queued behind ${a1.key} for ${LEAD_A}; bring it to the front of that lead's cards first \\(bb work-board queue move ${a2.key} --position 1\\)`));
    expect(f.threads.sends).toBe(0);
    // An ordinary reorder across destinations changes ranks but not who the current card is, so the start goes through once.
    await f.call("queueMove", { taskId: b1.id, position: 3, actor: MANAGER });
    await f.call("queueMove", { taskId: a1.id, position: 2, actor: MANAGER });
    expect(await keysInOrder(f)).toEqual([a2.key, a1.key, b1.key]);
    await expect(startThread(f, a2)).resolves.toMatchObject({ queueStart: { state: "sent" } });
    expect(sentTo(f, LEAD_A)).toHaveLength(1);
    // Opening a slot (the lead's current card leaving) or changing the order sends nothing by itself.
    f.store.tasks.updateTask(a2.id, { status: "in_review", statusLog: { by: "Owner" } });
    await sweepStartQueues(f.bb); await sweepQueueStarts(f.bb, f.store);
    expect(sentTo(f, LEAD_A)).toHaveLength(1);
  });

  it("starts a card only once when two starts race, whichever route", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await addLead(f, a, LEAD_A);
    const results = await Promise.allSettled([startThread(f, a), startThread(f, a)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(sentTo(f, LEAD_A)).toHaveLength(1);
    const b = f.card("B", "todo");
    await addLeadless(f, b);
    const second = await Promise.allSettled([f.call("startNow", { taskId: b.id, launch: f.gate, actor: "thr_setter" }), f.call("startNow", { taskId: b.id, launch: f.gate, actor: "thr_setter" })]);
    expect(second.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  it("rejects a start whose card was removed and added again for another destination while it was prepared, in both directions, and sends nothing", async () => {
    const f = fixture();
    // Lead -> no lead: the session read is awaited before the claim.
    const a = f.card("A", "todo");
    await addLead(f, a, LEAD_A);
    let racing = await held(f, () => startThread(f, a));
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await addLeadless(f, a);
    racing.release();
    await expect(racing.result).rejects.toThrow(/not queued for a lead/);
    expect(sentTo(f, LEAD_A)).toHaveLength(0);
    expect(f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM queue_starts").get()!.n).toBe(0);
    // Lead -> another lead: the same card is a new stay with another destination.
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await addLead(f, a, LEAD_A);
    racing = await held(f, () => startThread(f, a));
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await addLead(f, a, LEAD_B);
    racing.release();
    await expect(racing.result).rejects.toThrow(/changed in the queue while the start was prepared/);
    expect(sentTo(f, LEAD_A).concat(sentTo(f, LEAD_B))).toHaveLength(0);
    // No lead -> lead: the builder start is not launched for a card that was queued for a lead meanwhile.
    const s = f.card("S", "todo");
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await addLeadless(f, s);
    const builder = await held(f, () => f.call("startNow", { taskId: s.id, launch: f.gate, actor: "thr_setter" }));
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    await addLead(f, s, LEAD_A);
    builder.release();
    await expect(builder.result).rejects.toThrow(/changed while checking the queue/);
    expect(launches(f)).toHaveLength(0);
    expect(f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM scheduled_starts").get()!.n).toBe(0);
    // A card that was in no queue when the start was chosen is not started on that choice once it has been queued for a lead.
    const free = f.card("Free", "todo");
    const unqueued = await held(f, () => f.call("startNow", { taskId: free.id, launch: f.gate, actor: "thr_setter" }));
    await addLead(f, free, LEAD_B);
    unqueued.release();
    await expect(unqueued.result).rejects.toThrow(/was queued while the start was prepared/);
    expect(launches(f)).toHaveLength(0);
  });

  it("keeps an unknown start unresolved across a restart and across a change of destination, and sends nothing more", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await addLead(f, a, LEAD_A);
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, a)).rejects.toThrow(/unknown outcome/);
    f.threads.sendLandsThenThrows = false;
    const oldStay = currentStay(f.db, a.id)!.stay;
    // The same card, removed and queued with no lead, cannot be started by the builder while the first start is unresolved.
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await addLeadless(f, a);
    await expect(f.call("startNow", { taskId: a.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(/to thr_lead_a has an unknown outcome/);
    expect(launches(f)).toHaveLength(0);
    // And a new queue stay for a lead refuses a second send until the old attempt is resolved; the old receipt keeps its old stay.
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await addLead(f, a, LEAD_B);
    const sends = f.threads.sends;
    await expect(startThread(f, a)).rejects.toThrow(/unknown outcome/);
    expect(f.threads.sends).toBe(sends);
    expect(f.db.prepare<[], { stay: string; state: string }>("SELECT stay, state FROM queue_starts").all()).toEqual([{ stay: oldStay, state: "unknown" }]);
    await sweepQueueStarts(f.bb, f.store);
    expect(f.db.prepare<[], { state: string }>("SELECT state FROM queue_starts").all()).toEqual([{ state: "sent" }]);
    expect(f.threads.sends).toBe(sends);
  });
});

describe("upgrading a queue of leads and a start queue", () => {
  it("renumbers every project's rows into one order by old position, and keeps stays, receipts and starts", async () => {
    const f = fixture();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
    const card = (title: string, status = "todo", projectId = f.tracker.id) => f.store.tasks.createTask({ projectId, title, status });
    const a1 = card("A1", "in_progress"), a2 = card("A2"), a3 = card("A3"), b1 = card("B1"), b2 = card("B2"), c1 = card("C1"), s1 = card("S1"), s2 = card("S2");
    const x1 = card("X1", "todo", other.id), y1 = card("Y1", "todo", other.id);
    // The data as the previous version left it: per-queue positions, ties across queues, and an order that does not follow the added time.
    {
      const insert = f.db.prepare("INSERT INTO task_queue(task_id, project_id, thread_id, position, added_by, added_at) VALUES (?,?,?,?,?,?)");
      const rows: [typeof a1, string, string, number, string][] = [
        [a1, f.tracker.id, LEAD_A, 1, "2026-01-01T00:00:05.000Z"], [a2, f.tracker.id, LEAD_A, 2, "2026-01-01T00:00:01.000Z"], [a3, f.tracker.id, LEAD_A, 3, "2026-01-01T00:00:00.500Z"],
        [b1, f.tracker.id, LEAD_B, 1, "2026-01-01T00:00:04.000Z"], [b2, f.tracker.id, LEAD_B, 2, "2026-01-01T00:00:02.000Z"],
        [c1, f.tracker.id, "thr_lead_c", 1, "2026-01-01T00:00:07.000Z"], [s1, f.tracker.id, "start", 1, "2026-01-01T00:00:03.000Z"], [s2, f.tracker.id, "start", 2, "2026-01-01T00:00:02.000Z"],
        [x1, other.id, LEAD_A, 1, "2026-01-01T00:00:06.000Z"], [y1, other.id, "start", 1, "2026-01-01T00:00:06.000Z"],
      ];
      for (const [task, projectId, thread, position, at] of rows) {
        insert.run(task.id, projectId, thread, position, "owner", at);
        f.db.prepare("INSERT INTO task_queue_log(change_id, at, project_id, thread_id, task_id, action, actor, old_position, new_position) VALUES (?,?,?,?,?, 'add', 'owner', NULL, ?)").run(`stay_${task.title}`, at, projectId, thread, task.id, position);
      }
    }
    // A legacy removal of a lead's first card (position 1 in its own queue, no flag), a reminder receipt and two receipts of starts to sessions.
    const gone = card("Gone", "in_review");
    f.db.prepare("INSERT INTO task_queue_log(change_id, at, project_id, thread_id, task_id, action, actor, cause, old_position) VALUES ('legacy_remove', ?, ?, 'thr_lead_c', ?, 'remove', 'owner', 'review', 1)").run("2026-01-01T00:00:09.000Z", f.tracker.id, gone.id);
    f.db.prepare("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state) VALUES ('rem_old', ?, ?, ?, 'stay_S1', 'ready', '{}', 'owner', ?, 'sent')").run(f.tracker.id, s1.id, s1.key, "2026-01-01T00:00:10.000Z");
    const startRow = (id: string, task: typeof a1, stay: string, thread: string, state: string) => f.db.prepare("INSERT INTO queue_starts(id,task_id,project_id,stay,thread_id,state,marker,actor,attempted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, task.id, f.tracker.id, stay, thread, state, `<!-- m:${id} -->`, "owner", "2026-01-01T00:00:11.000Z", "2026-01-01T00:00:11.000Z", "2026-01-01T00:00:11.000Z");
    startRow("qs_sending", a2, "stay_A2", LEAD_A, "sending");
    startRow("qs_unknown", b1, "stay_B1", LEAD_B, "unknown");
    const snapshot = () => ({
      members: f.db.prepare("SELECT task_id, project_id, thread_id, added_by, added_at FROM task_queue ORDER BY task_id").all(),
      stays: [a1, a2, a3, b1, b2, c1, s1, s2, x1, y1].map((task) => currentStay(f.db, task.id)),
      reminders: f.db.prepare("SELECT * FROM task_start_reminders ORDER BY reminder_id").all(),
      starts: f.db.prepare("SELECT * FROM queue_starts ORDER BY id").all(),
      log: f.db.prepare("SELECT * FROM task_queue_log ORDER BY id").all().map((row) => ({ ...(row as object), lane_head_departure: undefined })),
    });
    const before = snapshot();
    // Back to the previous schema: the version row, the index and the column of this change are gone.
    // The dispatcher's migration came after it and is undone first: its table, its columns and its index.
    // The two queue migrations are before the Oracle and report migrations; the migrations that follow stay applied.
    const dispatchVersion = MIGRATIONS.findIndex((migration) => typeof migration === "string" && migration.includes("CREATE TABLE queue_auto_dispatch")) + 1;
    const queueVersion = dispatchVersion - 1;
    expect(queueVersion).toBeGreaterThan(0);
    f.db.prepare("DELETE FROM schema_version WHERE version>=? AND version<=?").run(queueVersion, dispatchVersion);
    f.db.exec("DROP INDEX queue_starts_open_hold; DROP TABLE queue_auto_dispatch; ALTER TABLE queue_starts DROP COLUMN origin; ALTER TABLE queue_starts DROP COLUMN hold; ALTER TABLE queue_starts DROP COLUMN queued_message_id; ALTER TABLE queue_starts DROP COLUMN request_id; ALTER TABLE queue_starts DROP COLUMN turn_id; ALTER TABLE queue_starts DROP COLUMN acked_at; ALTER TABLE queue_starts DROP COLUMN checked_at");
    f.db.exec("DROP INDEX idx_task_queue_project_order; ALTER TABLE task_queue_log DROP COLUMN lane_head_departure; ALTER TABLE scheduled_starts DROP COLUMN queue_stay");
    initializeTasksSchema(f.db);
    initializeTasksSchema(f.db);
    expect(f.db.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM schema_version WHERE version=?").get(queueVersion)!.n).toBe(1);
    expect(f.db.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM schema_version WHERE version=?").get(dispatchVersion)!.n).toBe(1);
    expect(f.db.prepare<[], { name: string }>("PRAGMA index_info(idx_task_queue_project_order)").all().map((column) => column.name)).toEqual(["project_id", "position"]);
    const after = snapshot();
    // Nothing but the ranks changed; nothing was written to the history.
    expect(after.members).toEqual(before.members);
    expect(after.stays).toEqual(before.stays);
    expect(after.reminders).toEqual(before.reminders);
    expect(after.starts).toEqual(before.starts);
    expect(after.log).toEqual(before.log);
    expect(f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM task_queue_log WHERE lane_head_departure IS NOT NULL").get()!.n).toBe(0);
    // Old queues interleave by old position, then added time, destination and id; each keeps its own internal order.
    expect(await keysInOrder(f)).toEqual([s1.key, b1.key, a1.key, c1.key, a2.key, s2.key, b2.key, a3.key]);
    expect((await f.call("projectQueueList", { projectId: other.id })).entries.map((entry: { key: string; threadId: string | null; position: number }) => [entry.position, entry.key, entry.threadId])).toEqual([[1, y1.key, null], [2, x1.key, LEAD_A]]);
    const ranks = f.db.prepare<[], { project_id: string; ranks: string }>("SELECT project_id, group_concat(position) AS ranks FROM (SELECT * FROM task_queue ORDER BY project_id, position) GROUP BY project_id").all();
    expect(ranks.map((row) => row.ranks).sort()).toEqual(["1,2", "1,2,3,4,5,6,7,8"]);
    const lane = (thread: string) => f.db.prepare<[string, string], { task_id: string }>("SELECT task_id FROM task_queue WHERE project_id=? AND thread_id=? ORDER BY position").all(f.tracker.id, thread).map((row) => row.task_id);
    expect(lane(LEAD_A)).toEqual([a1.id, a2.id, a3.id]);
    expect(lane(LEAD_B)).toEqual([b1.id, b2.id]);
    expect(lane("start")).toEqual([s1.id, s2.id]);
    // The reminder receipt for the old stay still stands: no second reminder for S1 in the same stay.
    expect(stayOf(f.db, s1.id)).toBe("stay_S1");
    await sweepStartQueues(f.bb);
    await drainStartReminders(f.bb);
    expect(f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM task_start_reminders WHERE task_id IN (SELECT task_id FROM task_queue WHERE thread_id='start') AND state<>'canceled'").get()!.n).toBe(1);
    // A lead's removed first card (a legacy row without the flag) still names the reason the next card can start.
    const reminder = f.db.prepare<[string], { detail: string }>("SELECT detail FROM task_start_reminders WHERE task_id=?").get(c1.id);
    expect(JSON.parse(reminder!.detail).previous).toEqual({ key: gone.key, how: "reached review" });
    // The unknown start still blocks its card, and a second send is refused.
    const sends = f.threads.sends;
    await expect(startThread(f, b1)).rejects.toThrow(/unknown outcome/);
    expect(f.threads.sends).toBe(sends);
    // New writes after the upgrade work on the one order, with the new log fields; the old rows keep their per-queue ranks.
    const a4 = card("A4");
    expect((await addLead(f, a4, LEAD_A, { actor: LEAD_A })).position).toBe(9);
    await f.call("queueRemove", { taskId: a1.id, actor: MANAGER });
    expect(logRows(f, a1.id).at(-1)).toMatchObject({ thread_id: LEAD_A, action: "remove", old_position: 3, new_position: null, lane_head_departure: 1 });
    expect(await keysInOrder(f)).toEqual([s1.key, b1.key, c1.key, a2.key, s2.key, b2.key, a3.key, a4.key]);
  });

  it("starts a fresh install with the same order columns", async () => {
    const f = fixture();
    expect(f.db.prepare<[], { name: string }>("PRAGMA table_info(task_queue_log)").all().map((column) => column.name)).toContain("lane_head_departure");
    expect(f.db.prepare<[], { name: string }>("PRAGMA index_list(task_queue)").all().map((index) => index.name)).toContain("idx_task_queue_project_order");
    expect(f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM schema_version").get()!.n).toBe(MIGRATIONS.length);
  });
});

/** Pauses the next thread read that satisfies `when`, and says when it is waiting: the start is held after its claim, before anything is sent or launched. */
function pauseRead(f: F, when: (threadId: string) => boolean): { reached: () => boolean; release: () => void } {
  let release!: () => void, reached = false, armed = true;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (armed && when(threadId)) { armed = false; reached = true; await gate; }
    return makeThreadResponse({ id: threadId, status: "idle" });
  });
  return { reached: () => reached, release };
}
const claimedRows = (f: F) => f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM queue_starts").get()!.n;
const startState = (f: F) => f.db.prepare<[], { state: string; error: string | null }>("SELECT state, error FROM queue_starts ORDER BY rowid DESC LIMIT 1").get();
const queuedFor = (f: F, taskId: string) => f.db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_queue WHERE task_id=?").get(taskId)?.thread_id;

describe("a start paused after its claim and before the transport", () => {
  it.each([["another lead", LEAD_B], ["no lead", null]] as const)("sends nothing to the old lead when the card is removed and queued for %s, and leaves the replacement row alone", async (_name, destination) => {
    const f = fixture();
    const a = f.card("A", "todo");
    await addLead(f, a, LEAD_A);
    // The claim exists (`sending`) when the delivery's own thread read is held: the second read of the start.
    const pause = pauseRead(f, () => claimedRows(f) === 1);
    const racing = startThread(f, a);
    racing.catch(() => undefined);
    await vi.waitFor(() => expect(pause.reached()).toBe(true));
    expect(startState(f)).toMatchObject({ state: "sending" });
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    if (destination) await addLead(f, a, destination); else await addLeadless(f, a);
    pause.release();
    await expect(racing).rejects.toThrow(/changed in the queue.*before it was sent|was not started/);
    expect(sentTo(f, LEAD_A)).toHaveLength(0);
    expect(f.threads.sends).toBe(0);
    expect(startState(f)).toMatchObject({ state: "failed" });
    expect(f.store.tasks.getTask(a.id)!.status).toBe("todo");
    expect(queuedFor(f, a.id)).toBe(destination ?? "start");
    // The failed attempt blocks nothing: the new stay can be started on its own.
    if (destination) await expect(startThread(f, a)).resolves.toMatchObject({ queueStart: { state: "sent", threadId: destination } });
  });

  it("refuses to launch a leadless card that was queued for a lead after its claim, and never removes that row", async () => {
    const f = fixture();
    const s = f.card("S", "todo");
    await addLeadless(f, s);
    const pause = pauseRead(f, () => f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM scheduled_starts WHERE state='launching'").get()!.n === 1);
    const racing = f.call("startNow", { taskId: s.id, launch: f.gate, actor: "thr_setter" });
    await vi.waitFor(() => expect(pause.reached()).toBe(true));
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    await addLead(f, s, LEAD_A);
    pause.release();
    const answer = await racing;
    expect(answer.scheduledStart.state).toBe("refused");
    expect(answer.scheduledStart.error).toMatch(/changed in the queue while the start was prepared; nothing was started/);
    expect(launches(f)).toHaveLength(0);
    expect(queuedFor(f, s.id)).toBe(LEAD_A);
  });

  it.each([["queued for a lead", LEAD_A], ["queued with no lead", null]] as const)("keeps a replacement row when a launch that may already have spawned finishes late, for a card %s", async (_name, destination) => {
    const f = fixture();
    const s = f.card("S", "todo");
    await addLeadless(f, s);
    let release!: () => void, inside = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // The transport is entered (the spawn may have happened) when the stay changes.
    f.world.start = async (input) => { if (input.dryRun) return { dryRun: true }; inside = true; await gate; return { dryRun: false, threadId: "thr_launched" }; };
    const racing = f.call("startNow", { taskId: s.id, launch: f.gate, actor: "thr_setter" });
    await vi.waitFor(() => expect(inside).toBe(true));
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    if (destination) await addLead(f, s, destination); else await addLeadless(f, s);
    const replacement = currentStay(f.db, s.id)!.stay;
    release();
    expect((await racing).scheduledStart).toMatchObject({ state: "launched", threadId: "thr_launched" });
    // The outcome belongs to the stay it was chosen in: the replacement row, its stay, the card's status and its links are untouched, for a lead and for none.
    expect(queuedFor(f, s.id)).toBe(destination ?? "start");
    expect(currentStay(f.db, s.id)!.stay).toBe(replacement);
    expect(logRows(f, s.id).filter((row) => row.action === "remove").map((row) => row.cause)).toEqual([null]);
    expect(f.store.tasks.getTask(s.id)!.status).toBe("todo");
    expect(f.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=?").get(s.id)!.n).toBe(0);
    await f.sweep();
    expect(queuedFor(f, s.id)).toBe(destination ?? "start");
    expect(f.store.tasks.getTask(s.id)!.status).toBe("todo");
    expect(f.store.tasks.listComments(s.id).some((comment) => comment.body.includes("thr_launched") && comment.body.includes("not attached or moved"))).toBe(true);
  });

  it("ends the claimed stay when the launch finishes with the card still in it", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await addLead(f, a, LEAD_A);
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await addLeadless(f, a);
    const stay = currentStay(f.db, a.id)!.stay;
    await f.call("startNow", { taskId: a.id, launch: f.gate, actor: "thr_setter" });
    expect(f.db.prepare<[], { queue_stay: string | null }>("SELECT queue_stay FROM scheduled_starts").get()!.queue_stay).toBe(stay);
    // A card that was in no queue when the start was claimed records an empty stay, not null.
    const free = f.card("Free", "todo");
    await f.call("startNow", { taskId: free.id, launch: f.gate, actor: "thr_setter" });
    expect(f.db.prepare<[string], { queue_stay: string | null }>("SELECT queue_stay FROM scheduled_starts WHERE task_id=?").get(free.id)!.queue_stay).toBe("");
  });
});

describe("ranks that shift when a card leaves for any reason", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const published = (f: F, taskId: string) => f.harness.realtimeSignals.filter((signal) => signal.channel === "tasks:changed" && (signal.payload as { taskId: string }).taskId === taskId).length;

  it("refreshes the cards of other leads behind a lifecycle removal", async () => {
    const f = fixture();
    const stop = registerQueue(f.bb, f.store);
    onTestFinished(stop);
    const [a1, b1, b2, s1] = [f.card("A1", "in_progress"), f.card("B1", "todo"), f.card("B2", "todo"), f.card("S1", "todo")];
    await addLead(f, a1, LEAD_A); await addLead(f, b1, LEAD_B); await addLead(f, b2, LEAD_B); await addLeadless(f, s1);
    f.harness.realtimeSignals.length = 0;
    // A closed or reviewed card, an archived session and a launch all leave through the same write.
    f.store.tasks.updateTask(a1.id, { status: "in_review", statusLog: { by: "Owner" } });
    await settle();
    for (const task of [a1, b1, b2, s1]) expect(published(f, task.id)).toBeGreaterThan(0);
    expect(await order(f)).toEqual([`1:${b1.key}:${LEAD_B}`, `2:${b2.key}:${LEAD_B}`, `3:${s1.key}:-`]);
    // A session that is archived takes its cards away: the other lead's and the leadless cards move up and are told.
    f.harness.realtimeSignals.length = 0;
    const { dropThreadQueues } = await import("./store");
    dropThreadQueues(f.db, LEAD_B, "thread archived");
    await settle();
    expect(published(f, s1.id)).toBeGreaterThan(0);
    expect((await f.call("listTaskCardMeta", { taskIds: [s1.id] })).metadata[0].queue).toMatchObject({ position: 1 });
    // The sweeps the registration started finish before the fixture is disposed.
    await sweepStartQueues(f.bb);
    await sweepQueueStarts(f.bb, f.store);
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
});

describe("an agent or preset launch whose card changed stay", () => {
  const addAgentProject = (f: F) => { f.world.installed = false; };

  it("does not spawn when the card is requeued while the environment is read after the claim, and keeps the replacement row", async () => {
    const f = fixture();
    addAgentProject(f);
    const s = f.card("S", "todo");
    await addLeadless(f, s);
    // A preset with a managed worktree reads the default machine twice: before the dispatch, and again inside it, after the claim.
    f.store.tasks.updatePreset(f.preset.id, { environmentKind: "new-worktree" });
    let reads = 0, reached = false, release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.harness.sdk.stub("system.config", async () => { reads++; if (reads === 2) { reached = true; await gate; } return { primaryHostId: "host_example" }; });
    await f.schedule("+10m", f.viaPreset, MANAGER, s.id);
    f.due(undefined, s.id);
    const sweeping = f.sweep();
    await vi.waitFor(() => expect(reached).toBe(true));
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    await addLead(f, s, LEAD_A);
    release();
    await sweeping;
    expect(f.world.spawned).toHaveLength(0);
    expect(f.start(s.id)).toMatchObject({ state: "refused" });
    expect(f.start(s.id)!.error).toMatch(/changed in the queue while the start was prepared; nothing was started/);
    expect(queuedFor(f, s.id)).toBe(LEAD_A);
    expect(f.store.tasks.getTask(s.id)!.status).toBe("todo");
  });

  it("neither attaches nor moves a session that was spawned for a stay the card left, and keeps the replacement row", async () => {
    const f = fixture();
    addAgentProject(f);
    const s = f.card("S", "todo");
    await addLeadless(f, s);
    let reached = false, release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.harness.sdk.stub("threads.spawn", async (args: { prompt: string }) => { f.world.spawned.push({ prompt: args.prompt }); reached = true; await gate; return { id: "thr_spawned_late" }; });
    const racing = f.call("startNow", { taskId: s.id, launch: f.viaAgent, actor: "thr_setter" });
    await vi.waitFor(() => expect(reached).toBe(true));
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    await addLead(f, s, LEAD_A);
    const replacement = currentStay(f.db, s.id)!.stay;
    release();
    expect((await racing).scheduledStart).toMatchObject({ state: "launched", threadId: "thr_spawned_late" });
    await f.sweep();
    expect(queuedFor(f, s.id)).toBe(LEAD_A);
    expect(currentStay(f.db, s.id)!.stay).toBe(replacement);
    expect(f.store.tasks.getTask(s.id)!.status).toBe("todo");
    expect(f.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=?").get(s.id)!.n).toBe(0);
    expect(f.store.tasks.listComments(s.id).some((comment) => comment.body.includes("thr_spawned_late") && comment.body.includes("not attached or moved"))).toBe(true);
  });

  it("keeps the replacement row when an unknown launch is resolved as launched after the card was requeued", async () => {
    const f = fixture();
    const s = f.card("S", "todo");
    await addLeadless(f, s);
    f.world.start = async (input) => { if (input.dryRun) return { dryRun: true }; throw new Error("socket closed"); };
    await expect(f.call("startNow", { taskId: s.id, launch: f.gate, actor: "thr_setter" })).resolves.toMatchObject({ scheduledStart: { state: "unknown" } });
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    await addLead(f, s, LEAD_B);
    const replacement = currentStay(f.db, s.id)!.stay;
    await f.call("resolveScheduledStart", { taskId: s.id, launchedThreadId: "thr_found", actor: "thr_setter" });
    await f.sweep();
    expect(queuedFor(f, s.id)).toBe(LEAD_B);
    expect(currentStay(f.db, s.id)!.stay).toBe(replacement);
    expect(f.store.tasks.getTask(s.id)!.status).toBe("todo");
    expect(f.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=?").get(s.id)!.n).toBe(0);
  });
});

describe("a launched session whose attachment read is held while the card changes stay", () => {
  const attachedFlag = (f: F, taskId: string) => f.db.prepare<[string], { attached: number }>("SELECT attached FROM scheduled_starts WHERE task_id=?").get(taskId)!.attached;
  const linkCount = (f: F, taskId: string) => f.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=?").get(taskId)!.n;
  const startedHere = (f: F, taskId: string) => f.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM scheduled_starts WHERE task_id=? AND state IN ('launched','unknown')").get(taskId)!.n === 1;

  it.each([true, false])("does not settle twice when a sweep wins (remove replacement: %s)", async (removeReplacement) => {
    const f = fixture();
    const s = f.card("S", "todo");
    await addLeadless(f, s);
    f.world.start = async (input) => input.dryRun ? { dryRun: true } : { dryRun: false, threadId: "thr_launched" };
    const pause = pauseRead(f, (threadId) => threadId === "thr_launched" && startedHere(f, s.id));
    const racing = f.call("startNow", { taskId: s.id, launch: f.gate, actor: "thr_setter" });
    await vi.waitFor(() => expect(pause.reached()).toBe(true));
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    await addLead(f, s, LEAD_B);
    const replacement = currentStay(f.db, s.id);
    await f.sweep();
    expect(attachedFlag(f, s.id)).toBe(1);
    if (removeReplacement) await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    pause.release();
    await racing;
    expect(linkCount(f, s.id)).toBe(0);
    expect(f.store.tasks.getTask(s.id)!.status).toBe("todo");
    expect(currentStay(f.db, s.id)).toEqual(removeReplacement ? undefined : replacement);
    expect(f.store.tasks.listComments(s.id).filter((comment) => comment.body.includes("thr_launched") && comment.body.includes("not attached or moved"))).toHaveLength(1);
  });

  it.each([["another lead", LEAD_B], ["no lead", null]] as const)("settles a Spawn Gate success without linking the session or removing the replacement row (card queued for %s)", async (_name, destination) => {
    const f = fixture();
    const s = f.card("S", "todo");
    await addLeadless(f, s);
    f.world.start = async (input) => (input.dryRun ? { dryRun: true } : { dryRun: false, threadId: "thr_launched" });
    // The start is launched and its stay still matches when the attachment read is entered: the outer guard has passed.
    const pause = pauseRead(f, (threadId) => threadId === "thr_launched" && startedHere(f, s.id));
    const racing = f.call("startNow", { taskId: s.id, launch: f.gate, actor: "thr_setter" });
    await vi.waitFor(() => expect(pause.reached()).toBe(true));
    expect(attachedFlag(f, s.id)).toBe(0);
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    if (destination) await addLead(f, s, destination); else await addLeadless(f, s);
    const replacement = currentStay(f.db, s.id)!.stay;
    pause.release();
    expect((await racing).scheduledStart).toMatchObject({ state: "launched", threadId: "thr_launched" });
    // The historical result is settled, and nothing of it reaches the new stay.
    expect(attachedFlag(f, s.id)).toBe(1);
    expect(linkCount(f, s.id)).toBe(0);
    expect(queuedFor(f, s.id)).toBe(destination ?? "start");
    expect(currentStay(f.db, s.id)!.stay).toBe(replacement);
    expect(f.store.tasks.getTask(s.id)!.status).toBe("todo");
    expect(f.store.tasks.listComments(s.id).filter((comment) => comment.body.includes("thr_launched") && comment.body.includes("not attached or moved"))).toHaveLength(1);
    // A later sweep neither retries the attachment nor repeats the comment.
    await f.sweep();
    expect(linkCount(f, s.id)).toBe(0);
    expect(queuedFor(f, s.id)).toBe(destination ?? "start");
    expect(f.store.tasks.listComments(s.id).filter((comment) => comment.body.includes("thr_launched") && comment.body.includes("not attached or moved"))).toHaveLength(1);
  });

  it.each([["another lead", LEAD_B], ["no lead", null]] as const)("settles a start resolved as launched without linking the session or removing the replacement row (card queued for %s)", async (_name, destination) => {
    const f = fixture();
    const s = f.card("S", "todo");
    await addLeadless(f, s);
    f.world.start = async (input) => { if (input.dryRun) return { dryRun: true }; throw new Error("socket closed"); };
    await expect(f.call("startNow", { taskId: s.id, launch: f.gate, actor: "thr_setter" })).resolves.toMatchObject({ scheduledStart: { state: "unknown" } });
    const pause = pauseRead(f, (threadId) => threadId === "thr_found");
    const resolving = f.call("resolveScheduledStart", { taskId: s.id, launchedThreadId: "thr_found", actor: "thr_setter" });
    await vi.waitFor(() => expect(pause.reached()).toBe(true));
    expect(attachedFlag(f, s.id)).toBe(0);
    await f.call("queueRemove", { taskId: s.id, actor: MANAGER });
    if (destination) await addLead(f, s, destination); else await addLeadless(f, s);
    const replacement = currentStay(f.db, s.id)!.stay;
    pause.release();
    expect((await resolving).scheduledStart).toMatchObject({ state: "launched", threadId: "thr_found" });
    expect(attachedFlag(f, s.id)).toBe(1);
    expect(linkCount(f, s.id)).toBe(0);
    expect(queuedFor(f, s.id)).toBe(destination ?? "start");
    expect(currentStay(f.db, s.id)!.stay).toBe(replacement);
    expect(f.store.tasks.getTask(s.id)!.status).toBe("todo");
    expect(f.store.tasks.listComments(s.id).filter((comment) => comment.body.includes("thr_found") && comment.body.includes("not attached or moved"))).toHaveLength(1);
    await f.sweep();
    expect(linkCount(f, s.id)).toBe(0);
    expect(f.store.tasks.listComments(s.id).filter((comment) => comment.body.includes("thr_found") && comment.body.includes("not attached or moved"))).toHaveLength(1);
  });
});
