// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { ActiveLimitMenu } from "./active-limit";

const state = vi.hoisted(() => ({ limit: 5 as number | null, overLimit: true, pending: 2, go: vi.fn(), origin: null as { path: string; at: string; cause: string } | null }));
vi.mock("../shell/data", () => ({
  useTasksQuery: () => ({ data: {
    count: 6, limit: state.limit, overLimit: state.overLimit, pending: state.pending, verified: true,
    revision: 1, enablement: { allowed: true },
    holders: [{ taskId: "task_example", key: "EXA-1", title: "Example card", reasons: ["lead"], origin: state.origin }],
  } }),
  useTasksRpc: () => ({}),
}));
vi.mock("../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));

afterEach(() => {
  cleanup();
  Object.assign(state, { limit: 5, overLimit: true, pending: 2, origin: null });
  state.go.mockClear();
});

it("shows count, limit and pending starts, and opens an active card like the queue menu", async () => {
  for (const compact of [false, true]) {
    state.go.mockClear();
    render(
      <CompactViewportOverrideProvider isCompactViewport={compact}>
        <ActiveLimitMenu projectId="project_example" />
      </CompactViewportOverrideProvider>,
    );
    expect(screen.getByText("Active cards")).toBeTruthy();
    const trigger = screen.getByRole("button", { name: "Active cards: 6 of 5 active (2 starting)" });
    expect(trigger.textContent).toBe("6 of 5 (2 starting)");
    expect(trigger.getAttribute("data-state")).toBe("closed");
    expect(trigger.querySelector('[data-state="warning"]')?.textContent).toBe("6 of 5 (2 starting)");
    fireEvent.click(trigger);
    await waitFor(() => expect(trigger.getAttribute("data-state")).toBe("open"));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("spinbutton", { name: "Active card limit" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Turn off" })).toBeNull();
    expect(await within(dialog).findByText("Path unknown")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /EXA-1 Example card/ }));
    expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-1" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(trigger.getAttribute("data-state")).toBe("closed");
    cleanup();
  }
});

it("shows only the count when the limit is off", () => {
  Object.assign(state, { limit: null, overLimit: false, pending: 0 });
  for (const compact of [false, true]) {
    render(
      <CompactViewportOverrideProvider isCompactViewport={compact}>
        <ActiveLimitMenu projectId="project_example" />
      </CompactViewportOverrideProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Active cards: 6 active" });
    expect(trigger.textContent).toBe("6");
    expect(trigger.getAttribute("data-state")).toBe("closed");
    expect(trigger.querySelector('[data-state="warning"]')).toBeNull();
    cleanup();
  }
});

it("shows where a held slot came from in both layouts", async () => {
  state.origin = { path: "turn started", at: "2026-01-02T03:04:05.000Z", cause: "a pause ended and the card took its slot back without a new admission" };
  for (const compact of [false, true]) {
    render(
      <CompactViewportOverrideProvider isCompactViewport={compact}>
        <ActiveLimitMenu projectId="project_example" />
      </CompactViewportOverrideProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/Slot taken: turn started/)).toBeTruthy();
    expect(within(dialog).queryByText("Path unknown")).toBeNull();
    cleanup();
  }
});
