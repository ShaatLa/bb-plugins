// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ActiveLimitMenu } from "./active-limit";

const state = vi.hoisted(() => ({ limit: 5 as number | null, overLimit: true, pending: 2, go: vi.fn() }));
vi.mock("../shell/data", () => ({
  useTasksQuery: () => ({ data: {
    count: 6, limit: state.limit, overLimit: state.overLimit, pending: state.pending, verified: true,
    revision: 1, enablement: { allowed: true },
    holders: [{ taskId: "task_example", key: "EXA-1", title: "Example card", reasons: ["lead"] }],
  } }),
  useTasksRpc: () => ({}),
}));
vi.mock("../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));

afterEach(() => {
  cleanup();
  Object.assign(state, { limit: 5, overLimit: true, pending: 2 });
  state.go.mockClear();
});

it("shows count, limit and pending starts, and opens an active card like the queue menu", async () => {
  render(<ActiveLimitMenu projectId="project_example" />);
  expect(screen.getByText("Active cards")).toBeTruthy();
  const trigger = screen.getByRole("button", { name: "Active cards: 6 of 5 active (2 starting)" });
  expect(trigger.textContent).toBe("6 of 5 (2 starting)");
  expect(trigger.classList.contains("text-warning")).toBe(true);
  fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByRole("spinbutton", { name: "Active card limit" })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Turn off" })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: /EXA-1 Example card/ }));
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-1" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("shows only the count when the limit is off", () => {
  Object.assign(state, { limit: null, overLimit: false, pending: 0 });
  render(<ActiveLimitMenu projectId="project_example" />);
  const trigger = screen.getByRole("button", { name: "Active cards: 6 active" });
  expect(trigger.textContent).toBe("6");
  expect(trigger.classList.contains("text-warning")).toBe(false);
});
