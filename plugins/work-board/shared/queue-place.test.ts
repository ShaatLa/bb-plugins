import { expect, it } from "vitest";
import { readyPlace, readyPlaces } from "./queue-place";

it("numbers ready cards by the same rule as the queue window", () => {
  const entries = [
    { taskId: "a", threadId: null },
    { taskId: "b", threadId: null, waiting: { reason: "blocked" } },
    { taskId: "c", threadId: null, waiting: { reason: "behind_head" } },
    { taskId: "d", threadId: "thr_example", waiting: { reason: "behind_head" } },
  ];
  const numbers = readyPlaces(entries);
  expect([...numbers]).toEqual([["a", 1], ["c", 2]]);
  for (const [id, number] of numbers) expect(readyPlace(entries, id)?.place).toBe(number);
});
