import { describe, expect, it, vi } from "vitest";
import type { TaskStatus } from "../../shared/contract.js";
import {
  applyBoardMove,
  dropIndexForLayout,
  dropIndexForPointer,
  dropNeighborsForIndex,
  placeByRank,
  restoreByNeighbors,
  updateDragState,
  visibleBoardStatuses,
} from "./drop-position.js";
import { cardLayout } from "./card-window.js";

describe("visibleBoardStatuses", () => {
  const columns = (canceled: number): Record<TaskStatus, unknown[]> => ({
    backlog: [],
    todo: ["t1"],
    in_progress: [],
    in_review: [],
    done: [],
    canceled: Array.from({ length: canceled }, (_, index) => `c${index}`),
  });

  it("hides the Canceled column while it is empty", () => {
    expect(visibleBoardStatuses(columns(0), "canceled")).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
    ]);
  });

  it("shows Canceled once it holds cards", () => {
    expect(visibleBoardStatuses(columns(2), "canceled")).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
      "canceled",
    ]);
  });

  it("keeps Canceled in its configured position", () => {
    expect(visibleBoardStatuses({ backlog: [], canceled: ["c1"], in_testing: [], done: [] }, "canceled")).toEqual([
      "backlog", "canceled", "in_testing", "done",
    ]);
  });
});

describe("dropNeighborsForIndex", () => {
  const column = ["a", "b", "c"];

  it("returns both neighbors for a drop between cards in another column", () => {
    expect(dropNeighborsForIndex(column, "dragged", 1)).toEqual({
      beforeTaskId: "a",
      afterTaskId: "b",
    });
  });

  it("returns only an after neighbor at the top of a column", () => {
    expect(dropNeighborsForIndex(column, "dragged", 0)).toEqual({
      beforeTaskId: null,
      afterTaskId: "a",
    });
  });

  it("returns only a before neighbor at the bottom of a column", () => {
    expect(dropNeighborsForIndex(column, "dragged", 3)).toEqual({
      beforeTaskId: "c",
      afterTaskId: null,
    });
  });

  it("returns no neighbors for an empty column", () => {
    expect(dropNeighborsForIndex([], "dragged", 0)).toEqual({
      beforeTaskId: null,
      afterTaskId: null,
    });
  });

  it("excludes the dragged card on a same-column reorder", () => {
    expect(dropNeighborsForIndex(column, "a", 1)).toEqual({
      beforeTaskId: "b",
      afterTaskId: "c",
    });
  });

  it("clamps out-of-range indexes into the column", () => {
    expect(dropNeighborsForIndex(column, "dragged", 99)).toEqual({
      beforeTaskId: "c",
      afterTaskId: null,
    });
    expect(dropNeighborsForIndex(column, "dragged", -1)).toEqual({
      beforeTaskId: null,
      afterTaskId: "a",
    });
  });
});

describe("dropIndexForPointer", () => {
  const centers = [10, 30, 50];

  it("maps a pointer above every card to the top slot", () => {
    expect(dropIndexForPointer(centers, 5)).toBe(0);
  });

  it("maps a pointer between card centers to the slot between them", () => {
    expect(dropIndexForPointer(centers, 20)).toBe(1);
    expect(dropIndexForPointer(centers, 40)).toBe(2);
  });

  it("maps a pointer below every card to the end slot", () => {
    expect(dropIndexForPointer(centers, 100)).toBe(3);
  });

  it("returns 0 for an empty column", () => {
    expect(dropIndexForPointer([], 42)).toBe(0);
  });
});

describe("dropIndexForLayout", () => {
  it("uses variable-height card centers and excludes the dragged card at boundaries", () => {
    const layout = cardLayout(["a", "b", "c"], new Map([["a", 40], ["b", 100], ["c", 20]]));
    expect(dropIndexForLayout(layout, 20, "elsewhere")).toBe(0);
    expect(dropIndexForLayout(layout, 20.01, "elsewhere")).toBe(1);
    expect(dropIndexForLayout(layout, 98, "elsewhere")).toBe(1);
    expect(dropIndexForLayout(layout, 98.01, "elsewhere")).toBe(2);
    expect(dropIndexForLayout(layout, 160, "b")).toBe(1);
    expect(dropIndexForLayout(layout, 166.01, "b")).toBe(2);
    expect(dropIndexForLayout(layout, 999, "c")).toBe(2);
  });

  it("reads logarithmically many card positions in a large column", () => {
    const layout = cardLayout(Array.from({ length: 327 }, (_, index) => String(index)), new Map());
    let reads = 0;
    const positions = new Proxy(layout.offsets, { get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    } });
    expect(dropIndexForLayout({ ...layout, offsets: positions }, 10_000, "170")).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(9);
  });
});

it("retains the same drag state when the pointer and drop position are unchanged", () => {
  const current = { x: 10, y: 20, overStatus: "todo" as TaskStatus, dropIndex: 2 };
  const setDrag = vi.fn();
  expect(updateDragState(current, { ...current }, setDrag)).toBe(current);
  expect(setDrag).not.toHaveBeenCalled();
  expect(updateDragState(current, { ...current, x: 11 }, setDrag)).not.toBe(current);
  expect(updateDragState(current, { ...current, dropIndex: 3 }, setDrag)).not.toBe(current);
  expect(updateDragState(null, current, setDrag)).toBe(current);
  expect(setDrag).toHaveBeenCalledTimes(3);
});

describe("applyBoardMove", () => {
  const task = (id: string, status: TaskStatus) => ({ id, status });
  const columns = () => ({
    backlog: [task("a", "backlog"), task("b", "backlog")],
    todo: [task("c", "todo")],
    in_progress: [],
    in_review: [],
    done: [],
    canceled: [],
  });

  it("moves a card across columns and updates its status", () => {
    const next = applyBoardMove(columns(), "a", "todo", 1);
    expect(next.backlog.map((t) => t.id)).toEqual(["b"]);
    expect(next.todo.map((t) => t.id)).toEqual(["c", "a"]);
    expect(next.todo[1]).toEqual({ id: "a", status: "todo" });
  });

  it("reorders within a column using the dragged-excluded index", () => {
    const next = applyBoardMove(columns(), "a", "backlog", 1);
    expect(next.backlog.map((t) => t.id)).toEqual(["b", "a"]);
  });

  it("leaves the board unchanged for an unknown task", () => {
    const next = applyBoardMove(columns(), "nope", "todo", 0);
    expect(next.backlog.map((t) => t.id)).toEqual(["a", "b"]);
    expect(next.todo.map((t) => t.id)).toEqual(["c"]);
  });
});


it("keeps configured custom columns and moves cards into and out of them", () => {
  const columns = { backlog: [{ id: "a", status: "backlog" }], in_testing: [], todo: [], in_progress: [], in_review: [], done: [], canceled: [] };
  expect(visibleBoardStatuses(columns, "canceled")).toEqual(["backlog", "in_testing", "todo", "in_progress", "in_review", "done"]);
  const moved = applyBoardMove(columns, "a", "in_testing", 0);
  expect(moved.in_testing).toEqual([{ id: "a", status: "in_testing" }]);
  expect(applyBoardMove(moved, "a", "done", 0).in_testing).toEqual([]);
});

describe("dropNeighborsForIndex with skipped cards", () => {
  it("lets the nearest usable card stand in for a sub-task shown on its own", () => {
    const ids = ["a", "sub1", "b", "sub2"];
    const skipped = new Set(["sub1", "sub2"]);
    expect(dropNeighborsForIndex(ids, "x", 2, skipped)).toEqual({ beforeTaskId: "a", afterTaskId: "b" });
    expect(dropNeighborsForIndex(ids, "x", 4, skipped)).toEqual({ beforeTaskId: "b", afterTaskId: null });
    expect(dropNeighborsForIndex(ids, "x", 0, skipped)).toEqual({ beforeTaskId: null, afterTaskId: "a" });
    expect(dropNeighborsForIndex(ids, "x", 2)).toEqual({ beforeTaskId: "sub1", afterTaskId: "b" });
  });
});

describe("placement after a refused or late move", () => {
  const card = (id: string, status: string, position: number) => ({ id, status, position });
  const ids = (columns: Record<string, { id: string }[]>, status: string) => columns[status]!.map((entry) => entry.id);

  it("restores a refused reorder by its neighbours resolved without the dragged card", () => {
    // A, B, C, D with C dragged to the front: the confirmed neighbours of C are B and D.
    const dragged = { todo: [card("c", "todo", 300), card("a", "todo", 100), card("b", "todo", 200), card("d", "todo", 400)] };
    expect(ids(restoreByNeighbors(dragged, "c", { status: "todo", index: 2, previousId: "b", nextId: "d" }), "todo")).toEqual(["a", "b", "c", "d"]);
  });

  it("falls back to the previous neighbour, then to the saved index clamped to the remaining cards", () => {
    const columns = { todo: [card("a", "todo", 100), card("b", "todo", 200), card("c", "todo", 300)] };
    expect(ids(restoreByNeighbors(columns, "c", { status: "todo", index: 0, previousId: "a", nextId: "gone" }), "todo")).toEqual(["a", "c", "b"]);
    expect(ids(restoreByNeighbors(columns, "a", { status: "todo", index: 9, previousId: "gone" }), "todo")).toEqual(["b", "c", "a"]);
  });

  it("places a card by the saved rank among every card of the column and in the server's order", () => {
    const columns = { in_progress: [card("t", "in_progress", 10)], canceled: [card("a", "canceled", 100), card("b", "canceled", 200)] };
    const placed = placeByRank(columns, "t", "canceled", 1124);
    expect(ids(placed, "canceled")).toEqual(["a", "b", "t"]);
    expect(placed.canceled!.at(-1)).toMatchObject({ status: "canceled", position: 1124 });
    expect(ids(placed, "in_progress")).toEqual([]);
    expect(ids(placeByRank(columns, "t", "canceled", 150), "canceled")).toEqual(["a", "t", "b"]);
    // Equal ranks fall back to the id, as the server orders them.
    expect(ids(placeByRank(columns, "t", "canceled", 100), "canceled")).toEqual(["a", "t", "b"]);
  });

  it("never duplicates the card and leaves a card the columns do not hold out", () => {
    const columns = { todo: [card("a", "todo", 100)], done: [card("t", "done", 5)] };
    const placed = placeByRank(columns, "t", "done", 5);
    expect(ids(placed, "done")).toEqual(["t"]);
    expect(Object.values(placed).flat().filter((entry) => entry.id === "t")).toHaveLength(1);
    expect(placeByRank(columns, "missing", "todo", 1)).toEqual(columns);
  });

  it("brings back a card a publication left out from its fallback row, and prefers the row the columns hold", () => {
    const columns = { todo: [card("a", "todo", 100)], canceled: [card("b", "canceled", 200)] };
    const row = { ...card("t", "in_progress", 10), title: "confirmed row" };
    const restored = placeByRank(columns, "t", "canceled", 150, row);
    expect(ids(restored, "canceled")).toEqual(["t", "b"]);
    expect(restored.canceled![0]).toMatchObject({ status: "canceled", position: 150, title: "confirmed row" });
    expect(ids(restoreByNeighbors(columns, "t", { status: "todo", index: 9, previousId: "a" }, row), "todo")).toEqual(["a", "t"]);
    const held = { ...columns, in_progress: [{ ...card("t", "in_progress", 10), title: "fresh row" }] };
    expect(placeByRank(held, "t", "canceled", 150, row).canceled![0]).toMatchObject({ title: "fresh row" });
    expect(Object.values(placeByRank(held, "t", "canceled", 150, row)).flat().filter((entry) => entry.id === "t")).toHaveLength(1);
  });
});
