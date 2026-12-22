// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { ActiveLimitMenu, ActiveLimitSettings } from "./active-limit";

const state = vi.hoisted(() => ({ limit: 5 as number | null, overLimit: true, pending: 2, go: vi.fn(), origin: null as { path: string; at: string; cause: string } | null, assigned: undefined as string | undefined, unresolved: [] as { taskId: string; key: string; threadId: string; reasonCode: string; reason: string; recovery: string }[] }));
vi.mock("../shell/data", () => ({
  useTasksQuery: () => ({ data: {
    count: 6, limit: state.limit, overLimit: state.overLimit, pending: state.pending, verified: true,
    revision: 1, unresolved: state.unresolved, gateAttempts: [], audit: [], enablement: { allowed: true },
    holders: [{ taskId: "task_example", key: "EXA-1", title: "Example card", reasons: ["lead"], origin: state.origin, ...(state.assigned ? { overLimitAssignedAt: state.assigned } : {}) }],
  } }),
  useTasksRpc: () => ({}),
}));
vi.mock("../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));

afterEach(() => {
  cleanup();
  Object.assign(state, { limit: 5, overLimit: true, pending: 2, origin: null, assigned: undefined, unresolved: [] });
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

it("shows the time of the latest over-limit assignment on its own row under the card, in the popover and in the compact drawer", async () => {
  state.assigned = "2026-01-02T03:04:05.000Z";
  state.origin = { path: "owner-app route (caller unverified): role assigned above the limit, slot taken", at: "2026-01-02T03:04:05.000Z", cause: "assigned over the limit" };
  for (const compact of [false, true]) {
    render(
      <CompactViewportOverrideProvider isCompactViewport={compact}>
        <ActiveLimitMenu projectId="project_example" />
      </CompactViewportOverrideProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
    const dialog = await screen.findByRole("dialog");
    const line = await within(dialog).findByTestId("over-limit-assignment");
    expect(line.textContent).toBe(`Latest over-limit assignment by owner-app route (caller unverified): ${new Date(state.assigned).toLocaleString()}`);
    const row = line.parentElement!;
    // The card's key and title keep a column that may shrink and truncate; the reasons keep their own; the dated line takes the full width of its own wrapped row and wraps its text.
    const [identity, reasons] = [...row.children] as HTMLElement[];
    expect(identity!.textContent).toContain("EXA-1");
    expect(identity!.textContent).toContain("Example card");
    expect(identity!.className).toMatch(/\bmin-w-0\b/);
    expect(identity!.className).toMatch(/\bflex-1\b/);
    expect(identity!.querySelector(".truncate")?.textContent).toContain("EXA-1");
    expect(reasons!.textContent).toBe("lead");
    expect(reasons!.contains(line)).toBe(false);
    expect(identity!.contains(line)).toBe(false);
    expect(row.className).toMatch(/\bflex-wrap\b/);
    expect(line.className).toMatch(/\bbasis-full\b/);
    expect(line.className).toMatch(/\bbreak-words\b/);
    expect(line.className).not.toMatch(/\bshrink-0\b|whitespace-nowrap/);
    expect(within(dialog).getByRole("button", { name: /EXA-1 Example card/ })).toBe(row);
    cleanup();
  }
  state.assigned = undefined;
  state.origin = null;
  render(<ActiveLimitMenu projectId="project_example" />);
  fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
  await within(await screen.findByRole("dialog")).findByText("Path unknown");
  expect(screen.queryByText(/Latest over-limit assignment/)).toBeNull();
});

it("shows unresolved evidence and recovery in menu and settings", async () => {
  state.unresolved = [{ taskId: "task_example", key: "EXA-2", threadId: "thr_example", reasonCode: "focus_unavailable", reason: "Focus unavailable", recovery: "Wait and retry." }];
  render(<ActiveLimitMenu projectId="project_example" />);
  fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
  expect(await screen.findByText(/EXA-2 · thr_example: Focus unavailable. Wait and retry/)).toBeTruthy();
  cleanup();
  render(<ActiveLimitSettings projectId="project_example" />);
  expect(await screen.findByText(/EXA-2 · thr_example: Focus unavailable. Wait and retry/)).toBeTruthy();
});
