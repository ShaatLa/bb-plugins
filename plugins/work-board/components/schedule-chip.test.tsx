// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ScheduleChip } from "./schedule-chip";

afterEach(cleanup);
const base = { mode: "spawn_gate" as const, setter: "thr_example", at: "2026-11-29T02:00:00.000Z" };

it("reads Starting, shows a launch problem in the warning color and nothing for a launched start", () => {
  render(<><ScheduleChip start={{ ...base, state: "launching" }} /><ScheduleChip start={{ ...base, state: "refused", error: "over pace" }} /><ScheduleChip start={{ ...base, state: "unknown" }} /><ScheduleChip start={{ ...base, state: "launched", threadId: "thr_launched" }} /></>);
  expect(document.querySelector('[data-schedule-state="launching"]')?.textContent).toBe("Starting");
  const refused = document.querySelector('[data-schedule-state="refused"]')!;
  expect(refused.getAttribute("data-state")).toBe("warning");
  expect(refused.getAttribute("title")).toContain("over pace");
  expect(document.querySelector('[data-schedule-state="unknown"]')?.textContent).toMatch(/unknown/i);
  expect(document.querySelectorAll("[data-schedule-state]")).toHaveLength(3);
});
