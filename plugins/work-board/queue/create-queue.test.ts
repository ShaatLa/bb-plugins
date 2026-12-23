import { afterEach, beforeEach, expect, it } from "vitest";
import { fixtures } from "../schedule/fixture";
import { setTriageEnabled } from "../triage/store";
import { setQueueMode } from "./store";
import { startQueueWaiting } from "./start-queue";
import { autoFixture, resetAuto, restoreAuto } from "./auto-fixture";

beforeEach(resetAuto);
afterEach(async () => { restoreAuto(); await Promise.all(fixtures.splice(0).map(f => f.dispose())); });

it("creates at the end for an ordinary session, with dependencies before dispatch", async () => {
  const f = autoFixture();
  const blocker = f.card("First predecessor", "todo"), second = f.card("Second predecessor", "todo");
  await f.addLeadless(f.task);
  f.auto(true);
  const result = await f.run(["create", "--project", f.tracker.prefix, "--title", "Queued", "--queue", "--blocked-by", blocker.key, "--blocked-by", second.key, "--json"]);
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  const card = JSON.parse(result.stdout).task;
  const queue = await f.call("projectQueueList", { projectId: f.tracker.id });
  expect(queue.entries.map((entry: any) => [entry.taskId, entry.threadId])).toEqual([[f.task.id, null], [card.id, null]]);
  expect((await f.run(["queue", "move", card.key, "--position", "1"])).stderr).toMatch(/Only the project's manager/);
  expect((await f.run(["queue", "remove", card.key])).stderr).toMatch(/Only the project's manager/);
  expect(f.db.prepare("SELECT count(*) AS n FROM task_dependencies WHERE task_id=?").get(card.id)).toEqual({ n: 2 });
  await f.call("queueRemove", { taskId: f.task.id, actor: "owner" });
  expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("blocked");
  await f.dispatch();
  expect(f.launches()).toHaveLength(0);
  f.store.tasks.updateTask(blocker.id, { status: "done" });
  expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("blocked");
  f.store.tasks.updateTask(second.id, { status: "done" });
  expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).not.toBe("blocked");
});

it("rolls back the card, number, links and queue on errors, and explains triage", async () => {
  const f = autoFixture();
  const predecessor = f.card("Predecessor", "todo");
  const snapshot = () => ({ cards: f.store.tasks.listTasks({ projectId: f.tracker.id }).length, next: f.store.tasks.getProject(f.tracker.id)!.nextTaskNumber, comments: f.store.tasks.listComments(predecessor.id).length, queue: f.queued().length });
  const before = snapshot();
  const create = (extra: string[]) => f.run(["create", "--project", f.tracker.prefix, "--title", "Rejected", "--queue", ...extra]);
  const missing = await create(["--blocked-by", predecessor.key, "--blocked-by", "ATT-99999"]);
  expect(missing.exitCode).not.toBe(0);
  expect(snapshot()).toEqual(before);
  setQueueMode(f.db, f.tracker.id, "off");
  expect((await create(["--blocked-by", predecessor.key])).stderr).toMatch(/queue is off/);
  expect(snapshot()).toEqual(before);
  setQueueMode(f.db, f.tracker.id, "on");
  setTriageEnabled(f.db, f.tracker.id, true);
  expect((await create([])).stderr).toMatch(/triage.*manager/i);
  expect(snapshot()).toEqual(before);
});

it("creates dependencies without requesting a queue entry", async () => {
  const f = autoFixture();
  const blocker = f.card("Predecessor", "todo");
  const result = await f.run(["create", "--project", f.tracker.prefix, "--title", "Dependent", "--blocked-by", blocker.key, "--json"]);
  expect(result.exitCode).toBe(0);
  const card = JSON.parse(result.stdout).task;
  expect(f.db.prepare("SELECT count(*) AS n FROM task_dependencies WHERE task_id=?").get(card.id)).toEqual({ n: 1 });
  expect(f.queued()).toHaveLength(0);
});
