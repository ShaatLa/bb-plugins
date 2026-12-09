import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setup } from "../attention/fixtures";
import { tasksRpcContract } from "../shared/contract";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { readStatusEntry } from "./rpc";

const DAY_FROM = "2026-12-05T10:00:00.000Z";
const DAY_TO = "2026-12-06T10:00:00.000Z";
const at = (iso: string) => vi.setSystemTime(Date.parse(iso));

let fixtures: ReturnType<typeof setup>[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); at("2026-12-01T00:00:00.000Z"); });
afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

function world() {
  const f = setup(undefined, { start: false });
  fixtures.push(f);
  const card = (status = "todo", projectId = f.tracker.id) => f.store.tasks.createTask({ projectId, title: "Example card", status });
  const move = (id: string, status: string, time: string) => { at(time); f.store.tasks.updateTask(id, { status, statusLog: { by: "Owner" } }); };
  const ids = async (input: { from?: string; to?: string; projectId?: string; statuses?: string[] } = {}) => ((await f.call("listStatusTransitions", { from: DAY_FROM, to: DAY_TO, ...input })).taskIds as string[]).sort();
  return { f, card, move, ids };
}

describe("listStatusTransitions", () => {
  it("returns the cards that moved into the chosen status on the day, one entry per card", async () => {
    const { card, move, ids } = world();
    const a = card("in_progress"), b = card("in_progress"), c = card("in_progress");
    move(a.id, "done", "2026-12-05T12:00:00.000Z");
    move(b.id, "in_review", "2026-12-05T12:00:00.000Z");
    move(c.id, "done", "2026-12-04T12:00:00.000Z");
    expect(await ids({ statuses: ["done"] })).toEqual([a.id]);
    expect(await ids({ statuses: ["in_review"] })).toEqual([b.id]);
    // Without a status, any move on the day counts; with several, one match is enough.
    expect(await ids()).toEqual([a.id, b.id].sort());
    expect(await ids({ statuses: ["done", "in_review"] })).toEqual([a.id, b.id].sort());
  });

  it("keeps a card that is in Done now but only moved into another status on the day out of the Done result", async () => {
    const { card, move, ids } = world();
    const a = card("in_progress");
    move(a.id, "done", "2026-12-04T12:00:00.000Z");
    move(a.id, "canceled", "2026-12-05T12:00:00.000Z");
    move(a.id, "done", "2026-12-07T12:00:00.000Z");
    expect(await ids({ statuses: ["done"] })).toEqual([]);
    expect(await ids({ statuses: ["canceled"] })).toEqual([a.id]);
  });

  it("matches a card that moved into Done and was reopened the same day, once", async () => {
    const { card, move, ids, f } = world();
    const a = card("in_progress");
    move(a.id, "done", "2026-12-05T11:00:00.000Z");
    move(a.id, "in_progress", "2026-12-05T13:00:00.000Z");
    expect(f.store.tasks.getTask(a.id)?.status).toBe("in_progress");
    expect(await ids({ statuses: ["done"] })).toEqual([a.id]);
    expect(await ids({ statuses: ["in_progress"] })).toEqual([a.id]);
  });

  it("includes the start of the interval and excludes its end", async () => {
    const { card, move, ids } = world();
    const first = card("todo"), last = card("todo");
    move(first.id, "done", DAY_FROM);
    move(last.id, "done", DAY_TO);
    expect(await ids({ statuses: ["done"] })).toEqual([first.id]);
    expect(await ids({ from: DAY_TO, to: "2026-12-07T10:00:00.000Z", statuses: ["done"] })).toEqual([last.id]);
  });

  it("returns nothing for a day without moves", async () => {
    const { card, move, ids } = world();
    move(card("todo").id, "done", "2026-12-03T12:00:00.000Z");
    expect(await ids({ statuses: ["done"] })).toEqual([]);
    expect(await ids()).toEqual([]);
  });

  it("ignores comments, edits and the update date", async () => {
    const { f, card, ids } = world();
    const a = card("todo");
    at("2026-12-05T12:00:00.000Z");
    f.store.tasks.createComment({ taskId: a.id, kind: "user", authorName: "Owner", body: "Status changed to Done by Owner" });
    f.store.tasks.createComment({ taskId: a.id, kind: "agent", authorName: "Agent", body: "Status: Todo → Done" });
    f.store.tasks.updateTask(a.id, { title: "Renamed example" });
    expect(await ids()).toEqual([]);
    expect(await ids({ statuses: ["done"] })).toEqual([]);
  });

  it("checks the author in the usual entry format", async () => {
    const { f, card, ids } = world();
    const a = card("todo");
    at("2026-12-05T12:00:00.000Z");
    f.store.tasks.createComment({ taskId: a.id, kind: "system", authorName: "Someone", body: "Status changed to Done by Another" });
    expect(await ids()).toEqual([]);
  });

  it("matches a deletion move and skips an archive import entry", async () => {
    const { f, card, ids } = world();
    const a = card("todo"), b = card("todo");
    at("2026-12-05T12:00:00.000Z");
    f.store.tasks.createComment({ taskId: a.id, kind: "system", authorName: "Owner", body: "Status: Old → Done (status deleted)" });
    f.store.tasks.createComment({ taskId: b.id, kind: "system", authorName: "Work Board", body: "Status changed to Done by Work Board (archive import)" });
    expect(await ids({ statuses: ["done"] })).toEqual([a.id]);
    expect(await ids()).toEqual([a.id]);
  });

  it("still counts an automatic move that has a cause", async () => {
    const { f, card, ids } = world();
    const a = card("in_progress");
    at("2026-12-05T12:00:00.000Z");
    f.store.tasks.updateTask(a.id, { status: "done", statusLog: { by: "Work Board", cause: "PR merged" } });
    expect(await ids({ statuses: ["done"] })).toEqual([a.id]);
  });

  it("keeps Done for a real status deletion whose old name holds the arrow", async () => {
    const { f, ids } = world();
    const project = f.store.tasks.createProject({ name: "Arrow", prefix: "ARR", color: "red" });
    f.store.tasks.updateProject(project.id, { statuses: DEFAULT_TASK_STATUSES.map((status) => (status.id === "todo" ? { ...status, name: "Build → QA" } : { ...status })) });
    const a = f.store.tasks.createTask({ projectId: project.id, title: "In the arrow status", status: "todo" });
    const b = f.store.tasks.createTask({ projectId: project.id, title: "Elsewhere", status: "backlog" });
    at("2026-12-05T12:00:00.000Z");
    f.store.tasks.updateProject(project.id, { statuses: DEFAULT_TASK_STATUSES.filter((status) => status.id !== "todo").map((status) => ({ ...status })), statusMoves: { todo: "done" }, authorName: "Owner" });
    expect(f.store.tasks.getTask(a.id)?.status).toBe("done");
    expect(f.store.tasks.listComments(a.id).map((comment) => comment.body)).toContain("Status: Build → QA → Done (status deleted)");
    expect(await ids({ projectId: project.id, statuses: ["done"] })).toEqual([a.id]);
    expect(await ids({ projectId: project.id, statuses: ["backlog"] })).toEqual([]);
    expect(await ids({ projectId: project.id })).toEqual([a.id]);
    expect(b.id).not.toBe(a.id);
  });

  it("counts an old name for any move but not for a destination", async () => {
    const { f, card, ids } = world();
    const a = card("todo");
    at("2026-12-05T12:00:00.000Z");
    f.store.tasks.createComment({ taskId: a.id, kind: "system", authorName: "Owner", body: "Status changed to Shipped by Owner" });
    expect(await ids()).toEqual([a.id]);
    for (const status of ["done", "todo", "in_progress", "in_review", "canceled"]) expect(await ids({ statuses: [status] })).toEqual([]);
  });

  it("resolves each card's status in its own project catalog, with and without a project", async () => {
    const { f, card, move, ids } = world();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
    f.store.tasks.updateProject(other.id, { statuses: [...DEFAULT_TASK_STATUSES, { id: "shipped", name: "Shipped" }] });
    const a = card("in_progress"), b = card("todo", other.id);
    move(a.id, "done", "2026-12-05T12:00:00.000Z");
    move(b.id, "shipped", "2026-12-05T12:00:00.000Z");
    expect(await ids({ statuses: ["done"] })).toEqual([a.id]);
    expect(await ids({ statuses: ["shipped"] })).toEqual([b.id]);
    expect(await ids({ statuses: ["done", "shipped"] })).toEqual([a.id, b.id].sort());
    expect(await ids({ projectId: other.id })).toEqual([b.id]);
    expect(await ids({ projectId: f.tracker.id, statuses: ["shipped"] })).toEqual([]);
  });

  it("skips archived cards", async () => {
    const { f, card, move, ids } = world();
    const a = card("todo");
    move(a.id, "done", "2026-12-05T12:00:00.000Z");
    f.store.tasks.setTaskArchived(a.id, true);
    expect(await ids({ statuses: ["done"] })).toEqual([]);
  });

  it("walks from the cards to their entries through the per-card time index", () => {
    const { f } = world();
    const plan = f.db.prepare("EXPLAIN QUERY PLAN SELECT t.id FROM tasks t CROSS JOIN comments c INDEXED BY idx_comments_task_order ON c.task_id = t.id WHERE c.created_at >= ? AND c.created_at < ?").all(DAY_FROM, DAY_TO).map((row) => (row as { detail: string }).detail).join("\n");
    expect(plan).toMatch(/idx_comments_task_order \(task_id=\? AND created_at>\? AND created_at<\?\)/);
  });
});

describe("readStatusEntry", () => {
  const statuses = [{ id: "done", name: "Done" }, { id: "done_qa", name: "Done (qa)" }, { id: "a", name: "Twin" }, { id: "b", name: "Twin" }];
  it("reads the history format with and without a cause", () => {
    expect(readStatusEntry("Status changed to Done by Owner", "Owner", statuses)).toEqual({ confirmed: true, destination: "done" });
    expect(readStatusEntry("Status changed to Done by Owner (PR merged)", "Owner", statuses)).toEqual({ confirmed: true, destination: "done" });
    expect(readStatusEntry("Status changed to Done (qa) by Owner", "Owner", statuses)).toEqual({ confirmed: true, destination: "done_qa" });
  });
  it("reads a deletion move by the exact destination name, whatever arrows the labels hold", () => {
    const named = [{ id: "done", name: "Done" }, { id: "qa", name: "QA" }, { id: "build_qa", name: "Build → QA" }, { id: "x", name: "X" }];
    expect(readStatusEntry("Status: Old → Done (status deleted)", "Owner", named)).toEqual({ confirmed: true, destination: "done" });
    expect(readStatusEntry("Status: Build → QA → Done (status deleted)", "Owner", named)).toEqual({ confirmed: true, destination: "done" });
    expect(readStatusEntry("Status: Old → Build → QA (status deleted)", "Owner", named)).toEqual({ confirmed: true, destination: null });
    expect(readStatusEntry("Status: Old → Build → QA (status deleted)", "Owner", named.slice(0, 3).filter((status) => status.id !== "qa")).destination).toBe("build_qa");
    expect(readStatusEntry("Status: Old → Gone (status deleted)", "Owner", named)).toEqual({ confirmed: true, destination: null });
    expect(readStatusEntry("Status: Old → Done (qa)", "Owner", named).confirmed).toBe(false);
    expect(readStatusEntry("Status: no arrow (status deleted)", "Owner", named).confirmed).toBe(false);
  });
  it("confirms an entry whose label is not one status of the project, without a destination", () => {
    expect(readStatusEntry("Status changed to Twin by Owner", "Owner", statuses)).toEqual({ confirmed: true, destination: null });
    expect(readStatusEntry("Status changed to Gone by Owner", "Owner", statuses)).toEqual({ confirmed: true, destination: null });
  });
  it("skips only the archive import's own entry, not a move that has another cause or author", () => {
    expect(readStatusEntry("Status changed to Done by Work Board (archive import)", "Work Board", statuses).confirmed).toBe(false);
    expect(readStatusEntry("Status changed to Done by Work Board (PR merged)", "Work Board", statuses)).toEqual({ confirmed: true, destination: "done" });
    expect(readStatusEntry("Status changed to Done by Work Board", "Work Board", statuses).confirmed).toBe(true);
    expect(readStatusEntry("Status changed to Done by Owner (archive import)", "Owner", statuses).confirmed).toBe(true);
  });
  it("refuses a different author and other text", () => {
    expect(readStatusEntry("Status changed to Done by Owner", "Agent", statuses).confirmed).toBe(false);
    expect(readStatusEntry("Moved to Done", "Owner", statuses).confirmed).toBe(false);
  });
});

describe("listStatusTransitions bounds", () => {
  const malformed = ["", "not-a-date", "2026-13-45T00:00:00.000Z", "2026-12-05", "2026-12-05T10:00:00Z", "2026-12-05T10:00:00.000+02:00", "+275760-09-13T00:00:01.000Z", "NaN", "2026-12-05T25:00:00.000Z"];
  it.each(malformed)("refuses %j for either bound with a validation error, never a RangeError", async (value) => {
    const input = tasksRpcContract.listStatusTransitions.input;
    for (const bound of ["from", "to"] as const) {
      let result: ReturnType<typeof input.safeParse> | undefined;
      expect(() => { result = input.safeParse({ from: DAY_FROM, to: DAY_TO, [bound]: value }); }).not.toThrow();
      expect(result!.success).toBe(false);
      expect(JSON.stringify(result!.success ? [] : result!.error.issues)).toContain(`${bound} must be an ISO instant`);
    }
  });
  it("refuses a malformed bound at the call", async () => {
    const { f } = world();
    for (const bound of ["from", "to"]) {
      const error = await f.call("listStatusTransitions", { from: DAY_FROM, to: DAY_TO, [bound]: "2026-13-45T00:00:00.000Z" }).then(() => null, (thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(RangeError);
      expect(String((error as Error).message)).toMatch(/input validation failed/);
    }
  });
  it("accepts instants as toISOString writes them", () => {
    expect(tasksRpcContract.listStatusTransitions.input.safeParse({ from: DAY_FROM, to: DAY_TO }).success).toBe(true);
  });
});
