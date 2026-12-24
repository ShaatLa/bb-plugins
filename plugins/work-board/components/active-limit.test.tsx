// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { ActiveLimitMenu, ActiveLimitSettings } from "./active-limit";

type Auto = { enabled: boolean; min: number | null; max: number | null; change: { at: string; from: number; to: number; forecast: number; share: number; usual: number; nextAt: string } | null };
const state = vi.hoisted(() => ({ auto: { enabled: false, min: null, max: null, change: null } as Auto, call: vi.fn(async (_method: string, _input: unknown) => ({ status: "saved" })), limit: 5 as number | null, overLimit: true, pending: 2, go: vi.fn(), origin: null as { path: string; at: string; cause: string } | null, assigned: undefined as string | undefined, unresolved: [] as { taskId: string; key: string; threadId: string; reasonCode: string; reason: string; recovery: string }[], audit: [] as { id: number; at: string; outcome: string; taskKey: string | null; path: string; cause: string }[] }));
vi.mock("../shell/data", () => ({
  useTasksQuery: () => ({ data: {
    count: 6, limit: state.limit, overLimit: state.overLimit, pending: state.pending, verified: true,
    revision: 1, unresolved: state.unresolved, gateAttempts: [], audit: state.audit, enablement: { allowed: true },
    auto: state.auto,
    holders: [{ taskId: "task_example", key: "EXA-1", title: "Example card", reasons: ["lead"], origin: state.origin, ...(state.assigned ? { overLimitAssignedAt: state.assigned } : {}) }],
  }, refresh: async () => undefined }),
  useTasksRpc: () => ({ call: state.call }),
}));
vi.mock("../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));

afterEach(() => {
  cleanup();
  Object.assign(state, { auto: { enabled: false, min: null, max: null, change: null }, limit: 5, overLimit: true, pending: 2, origin: null, assigned: undefined, unresolved: [], audit: [] });
  vi.unstubAllEnvs();
  state.go.mockClear();
  state.call.mockClear();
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
    expect(await within(dialog).findByRole("spinbutton", { name: "Cards" })).toBeTruthy();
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

const openMenu = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
  return screen.findByRole("dialog");
};
const change = (from: number, to: number, forecast: number, share: number) => ({ at: new Date().toISOString(), from, to, forecast, share, usual: 22, nextAt: new Date().toISOString() });

it("shows only the chosen mode's fields and saves the mode when the other one is picked", async () => {
  render(<ActiveLimitMenu projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).getByRole("spinbutton", { name: "Cards" })).toBeTruthy();
  expect(within(dialog).queryByRole("spinbutton", { name: "Lower bound" })).toBeNull();
  fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Automatic" }), { button: 0 });
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("updateActiveCardAuto", { projectId: "project_example", key: "activeCardLimitAuto", value: "on" }));
});

it("asks for both bounds before anything changes, and saves each bound on blur or Enter", async () => {
  state.auto = { enabled: true, min: 3, max: null, change: null };
  render(<ActiveLimitSettings projectId="project_example" />);
  expect(screen.queryByRole("spinbutton", { name: "Cards" })).toBeNull();
  expect(screen.getByTestId("auto-limit-reason").textContent).toBe("Set both bounds to start.No automatic change yet.");
  const [lower, upper] = [screen.getByRole("spinbutton", { name: "Lower bound" }), screen.getByRole("spinbutton", { name: "Upper bound" })] as HTMLInputElement[];
  expect([lower!.value, upper!.value]).toEqual(["3", ""]);
  fireEvent.change(upper!, { target: { value: "2" } });
  fireEvent.blur(upper!);
  expect(screen.getByRole("alert").textContent).toBe("The lower bound must not be above the upper one.");
  expect(state.call).not.toHaveBeenCalled();
  fireEvent.change(upper!, { target: { value: "10" } });
  fireEvent.keyDown(upper!, { key: "Enter" });
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("updateActiveCardAuto", { projectId: "project_example", key: "activeCardLimitMax", value: 10 }));
});

it("says when and why the limit was last lowered or raised, with an arrow on the trigger", async () => {
  Object.assign(state, { limit: 7, overLimit: false, pending: 0, auto: { enabled: true, min: 3, max: 10, change: change(8, 7, 112, 45) } });
  render(<ActiveLimitMenu projectId="project_example" />);
  expect(screen.getByRole("button", { name: /Active cards:/ }).textContent).toBe("6 of 7 ↓");
  const reason = within(await openMenu()).getByTestId("auto-limit-reason").textContent;
  expect(reason).toContain("Lowered from 8 to 7 at ");
  expect(reason).toContain("this project used 45% of the spend in the last 7 days. Its usual share is 22%");
  expect(reason).toContain("Next change not before ");
  cleanup();
  Object.assign(state, { limit: 8, auto: { enabled: true, min: 3, max: 10, change: change(7, 8, 82, 14) } });
  render(<ActiveLimitMenu projectId="project_example" />);
  expect(screen.getByRole("button", { name: /Active cards:/ }).textContent).toBe("6 of 8 ↑");
  expect(within(await openMenu()).getByTestId("auto-limit-reason").textContent).toContain("18% of the subscriptions would be left at the reset, and this project used 14% of the spend in the last 7 days, within its usual 22%.");
});

it("shows an automatic change and its log entry at the same time, in the viewer's time zone", () => {
  vi.stubEnv("TZ", "Asia/Tokyo");
  const changed = change(8, 7, 112, 45);
  Object.assign(state, { auto: { enabled: true, min: 3, max: 10, change: changed }, audit: [{ id: 1, at: changed.at, outcome: "limit_changed", taskKey: null, path: "automatic limit", cause: "limit 8 → 7" }] });
  render(<ActiveLimitSettings projectId="project_example" />);
  const entry = within(screen.getByRole("list", { name: "Admission log" })).getByRole("listitem").textContent!;
  const clock = /at (\d\d:\d\d)\./.exec(screen.getByTestId("auto-limit-reason").textContent!)![1]!;
  expect(entry).toContain(` ${clock} · limit_changed`);
  expect(clock).not.toBe(changed.at.slice(11, 16));
});


it("shows decimal shares when their rounded values coincide", () => {
  Object.assign(state, { auto: { enabled: true, min: 1, max: 10, change: { ...change(3, 2, 112, 22.4), usual: 22.1 } } });
  render(<ActiveLimitSettings projectId="project_example" />);
  expect(screen.getByTestId("auto-limit-reason").textContent).toContain("used 22.4% of the spend in the last 7 days. Its usual share is 22.1%");
});
