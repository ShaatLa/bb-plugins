// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { ActiveLimitMenu } from "./active-limit";

type Reason = { text: string; until?: string };
type Cap = { started: number; cap: number | null; datePaused: number };
type Auto = { enabled: boolean; min: number | null; max: number | null; slotsCut: number; check: { at: string; revision: number; subscriptions: Reason; slots: Reason | null } | null };
type Holder = {
  taskId: string; key: string; title: string; reasons: string[];
  origin: { path: string; at: string; cause: string } | null;
  overLimitAssignedAt?: string;
  reservation?: "reserved" | "unknown"; reservationId?: string;
  turnClaim?: { dispatchKey: string; claimedAt: string };
};
type GateAttempt = {
  attemptId: string; reservationId: string; taskId: string; key: string;
  state: "reserved" | "unknown" | "attachment_pending"; slot: "new" | "existing" | "exempt";
  threadId: string | null; pendingReason: string | null; createdAt: string;
};
const defaultHolders = (): Holder[] => [{
  taskId: "task_example", key: "EXA-1", title: "Example card", reasons: ["lead"], origin: null,
}];
const state = vi.hoisted(() => ({
  auto: { enabled: false, min: null, max: null, slotsCut: 0, check: null } as Auto,
  call: vi.fn(async (_method: string, _input: unknown) => ({ status: "saved" }) as unknown),
  limit: 5 as number | null, overLimit: true, pending: 2, go: vi.fn(),
  origin: null as { path: string; at: string; cause: string } | null,
  assigned: undefined as string | undefined,
  holders: null as Holder[] | null,
  unresolved: [] as { taskId: string; key: string; threadId: string; reasonCode: string; reason: string; recovery: string }[],
  gateAttempts: [] as GateAttempt[],
  mode: "finish_first",
  startCap: { started: 6, cap: 10, datePaused: 0 } as Cap,
}));
vi.mock("../shell/data", () => ({
  useTasksQuery: () => ({ data: {
    count: 6, limit: state.limit, overLimit: state.overLimit, pending: state.pending, verified: true,
    revision: 1, unresolved: state.unresolved, gateAttempts: state.gateAttempts, enablement: { allowed: true },
    auto: state.auto, freedSlotMode: state.mode, startCap: state.startCap,
    holders: state.holders ?? [{ ...defaultHolders()[0]!, origin: state.origin, ...(state.assigned ? { overLimitAssignedAt: state.assigned } : {}) }],
  }, refresh: async () => undefined }),
  useTasksRpc: () => ({ call: state.call }),
}));
vi.mock("../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));

afterEach(() => {
  cleanup();
  Object.assign(state, { auto: { enabled: false, min: null, max: null, slotsCut: 0, check: null }, limit: 5, overLimit: true, pending: 2, origin: null, assigned: undefined, holders: null, unresolved: [], gateAttempts: [], mode: "finish_first", startCap: { started: 6, cap: 10, datePaused: 0 } });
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

it("shows the started count, the freed-slot mode and the rule that gave each slot", async () => {
  for (const [mode, started, hint] of [["finish_first", 12, "Order: Urgent → Last step → Started → New."], ["start_more", 14, "Order: Urgent → Started (oldest first) → New."]] as const) {
    Object.assign(state, { mode, startCap: { started, cap: 14, datePaused: 5 }, origin: { path: "queue start", at: "2026-01-02T03:04:05.000Z", cause: "Last step: slot reserved (Finish first)" } });
    render(<ActiveLimitMenu projectId="project_example" />);
    fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(started < 14 ? "12 of 14 started (2× limit). 5 paused until a date not counted." : "14 of 14 started (2× limit): new starts wait until a card finishes; urgent still starts.");
    expect(within(dialog).getByText("Last step")).toBeTruthy();
    expect(within(dialog).getByTestId("freed-slot-hint").textContent).toBe(`${hint} New starts stop at 14 started (2× limit; urgent exempt).`);
    const other = within(dialog).getByRole("tab", { name: mode === "finish_first" ? "Start more" : "Finish first" });
    fireEvent.mouseDown(other, { button: 0, ctrlKey: false });
    expect(state.call).toHaveBeenLastCalledWith("config.set", { projectId: "project_example", key: "freedSlotMode", value: mode === "finish_first" ? "start_more" : "finish_first" });
    cleanup();
  }
});

it("shows no started cap with the limit off", async () => {
  Object.assign(state, { limit: null, overLimit: false, pending: 0, startCap: { started: 3, cap: null, datePaused: 0 } });
  render(<ActiveLimitMenu projectId="project_example" />);
  fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
  expect((await screen.findByRole("dialog")).textContent).not.toContain("started (2× limit");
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
    expect(await within(dialog).findByText(/^turn started, /)).toBeTruthy();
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

it("shows unresolved evidence and recovery in the menu", async () => {
  state.unresolved = [{ taskId: "task_example", key: "EXA-2", threadId: "thr_example", reasonCode: "focus_unavailable", reason: "Focus unavailable", recovery: "Wait and retry." }];
  render(<ActiveLimitMenu projectId="project_example" />);
  fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
  expect(await screen.findByText(/EXA-2 · thr_example: Focus unavailable. Wait and retry/)).toBeTruthy();
});

const openMenu = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Active cards:/ }));
  return screen.findByRole("dialog");
};
const automatic = (auto: Partial<Auto> = {}): Auto => ({ enabled: true, min: 2, max: 9, slotsCut: 0, check: null, ...auto });
const check = (subscriptions: Reason, slots: Reason | null, at = new Date().toISOString()) => ({ at, revision: 1, subscriptions, slots });
const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

it("shows only the chosen mode's fields and saves the mode when the other one is picked", async () => {
  render(<ActiveLimitMenu projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).getByRole("spinbutton", { name: "Cards" })).toBeTruthy();
  expect(within(dialog).queryByRole("spinbutton", { name: "Lower bound" })).toBeNull();
  fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Automatic" }), { button: 0 });
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("updateActiveCardAuto", { projectId: "project_example", key: "activeCardLimitAuto", value: "on" }));
});

it("asks for both bounds before anything changes, and saves each bound on blur or Enter", async () => {
  state.auto = automatic({ min: 3, max: null });
  render(<ActiveLimitMenu projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).queryByRole("spinbutton", { name: "Cards" })).toBeNull();
  expect(within(dialog).getByTestId("auto-limit-reason").textContent).toBe("Set both bounds to start.Limit now5");
  const [lower, upper] = [within(dialog).getByRole("spinbutton", { name: "Lower bound" }), within(dialog).getByRole("spinbutton", { name: "Upper bound" })] as HTMLInputElement[];
  expect([lower!.value, upper!.value]).toEqual(["3", ""]);
  fireEvent.change(upper!, { target: { value: "2" } });
  fireEvent.blur(upper!);
  expect(within(dialog).getByRole("alert").textContent).toBe("The lower bound must not be above the upper one.");
  expect(state.call).not.toHaveBeenCalled();
  fireEvent.change(upper!, { target: { value: "10" } });
  fireEvent.keyDown(upper!, { key: "Enter" });
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("updateActiveCardAuto", { projectId: "project_example", key: "activeCardLimitMax", value: 10 }));
});

it("shows what each part gives and why it stays in the menu", async () => {
  const now = new Date();
  const [at, next] = [now.toISOString(), now.toISOString()];
  Object.assign(state, { limit: 4, overLimit: false, pending: 0, auto: automatic({ slotsCut: 2, check: check({ text: "The subscriptions run out.", until: next }, { text: "From 7 the limit goes down by 1 every hour.", until: next }, at) }) });
  const expected = `Subscriptions6The subscriptions run out. Next step not before ${clock(next)}.Slots queue−2From 7 the limit goes down by 1 every hour. Next step not before ${clock(next)}.Limit now4Checked at ${clock(at)}.`;
  render(<ActiveLimitMenu projectId="project_example" />);
  expect(screen.getByRole("button", { name: /Active cards:/ }).textContent).toBe("6 of 4 ↓");
  expect(within(await openMenu()).getByTestId("auto-limit-reason").textContent).toBe(expected);
  expect(document.body.textContent).not.toMatch(/Lowered from|Raised from|Next change not before|No automatic change/);
});

it("shows a zero for a queue that takes nothing off, and no arrow", async () => {
  Object.assign(state, { limit: 6, overLimit: false, pending: 0, auto: automatic({ check: check({ text: "The subscriptions have room. The Slots queue holds the growth." }, { text: "From 3 the limit does not grow." }) }) });
  render(<ActiveLimitMenu projectId="project_example" />);
  expect(screen.getByRole("button", { name: /Active cards:/ }).textContent).toBe("6 of 6");
  const reason = within(await openMenu()).getByTestId("auto-limit-reason").textContent;
  expect(reason).toContain("Subscriptions6The subscriptions have room. The Slots queue holds the growth.Slots queue0From 3 the limit does not grow.Limit now6");
  expect(reason).not.toContain("Next step not before");
});

it("has no queue row without Slots", async () => {
  Object.assign(state, { limit: 6, auto: automatic({ check: check({ text: "The subscriptions' allowance stays: Tokenomos has no forecast (not_fresh)." }, null) }) });
  render(<ActiveLimitMenu projectId="project_example" />);
  const reason = within(await openMenu()).getByTestId("auto-limit-reason").textContent;
  expect(reason).toContain("Subscriptions6The subscriptions' allowance stays: Tokenomos has no forecast (not_fresh).Limit now6");
  expect(reason).not.toContain("Slots queue");
});

it("says it has not been checked after a change, keeping the amounts while something is taken off", async () => {
  Object.assign(state, { limit: 8, overLimit: false, pending: 0, auto: automatic({ slotsCut: 1 }) });
  const expected = "Not checked yet. The first check is within 10 minutes.Subscriptions9Slots queue−1Limit now8";
  render(<ActiveLimitMenu projectId="project_example" />);
  expect(within(await openMenu()).getByTestId("auto-limit-reason").textContent).toBe(expected);
  cleanup();
  state.auto = automatic();
  render(<ActiveLimitMenu projectId="project_example" />);
  expect(within(await openMenu()).getByTestId("auto-limit-reason").textContent).toBe("Not checked yet. The first check is within 10 minutes.Limit now8");
});

it("shows the time of a check in the viewer's time zone without an admission log", async () => {
  vi.stubEnv("TZ", "Asia/Tokyo");
  const at = new Date().toISOString();
  Object.assign(state, { auto: automatic({ check: check({ text: "Reason." }, null, at) }) });
  render(<ActiveLimitMenu projectId="project_example" />);
  const dialog = await openMenu();
  const shown = /Checked at (\d\d:\d\d)\./.exec(within(dialog).getByTestId("auto-limit-reason").textContent!)![1]!;
  expect(shown).not.toBe(at.slice(11, 16));
  expect(within(dialog).queryByText("Latest decisions")).toBeNull();
  expect(within(dialog).queryByRole("list", { name: "Admission log" })).toBeNull();
});

it("hides stuck-launch recovery controls in the normal menu state", async () => {
  render(<ActiveLimitMenu projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).queryByTestId("stuck-launches")).toBeNull();
  expect(within(dialog).queryByRole("button", { name: /^Release / })).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "Ask Spawn Gate to reconcile" })).toBeNull();
  expect(within(dialog).queryByLabelText("Reconciliation reason")).toBeNull();
});

it("hides stuck-launch recovery for confirmed working turns and reserved gate launches", async () => {
  state.holders = [
    { taskId: "task_working_turn", key: "EXA-5", title: "Working turn card", reasons: ["lead", "work", "turn"], origin: null, turnClaim: { dispatchKey: "queued:msg_work", claimedAt: "2026-01-02T03:04:05.000Z" } },
  ];
  state.gateAttempts = [{
    attemptId: "att_reserved", reservationId: "res_reserved", taskId: "task_reserved", key: "EXA-6",
    state: "reserved", slot: "new", threadId: null, pendingReason: null, createdAt: "2026-01-02T03:04:05.000Z",
  }];
  render(<ActiveLimitMenu projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).queryByTestId("stuck-launches")).toBeNull();
  expect(within(dialog).queryByRole("button", { name: /^Release / })).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "Ask Spawn Gate to reconcile" })).toBeNull();
});

it("shows and runs release for an unknown-outcome launch and an unconfirmed turn claim in the menu", async () => {
  state.holders = [
    { taskId: "task_unknown", key: "EXA-2", title: "Unknown card", reasons: ["reservation"], origin: null, reservation: "unknown", reservationId: "res_unknown" },
    { taskId: "task_turn", key: "EXA-3", title: "Turn card", reasons: ["turn"], origin: null, turnClaim: { dispatchKey: "queued:msg_1", claimedAt: "2026-01-02T03:04:05.000Z" } },
  ];
  render(<ActiveLimitMenu projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).getByText("EXA-2: a launch has an unknown outcome and keeps its slot.")).toBeTruthy();
  expect(within(dialog).getByText("EXA-3: a turn was let through and keeps its slot until the host shows it.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Release EXA-2" }));
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("releaseActiveCardReservation", { projectId: "project_example", taskId: "task_unknown", reservationId: "res_unknown" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Release EXA-3" }));
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("releaseTurnClaim", { projectId: "project_example", taskId: "task_turn", dispatchKey: "queued:msg_1", claimedAt: "2026-01-02T03:04:05.000Z" }));
});

it("shows unsettled Spawn Gate launches and sends reconciliation with a reason from the menu", async () => {
  state.gateAttempts = [{
    attemptId: "att_1", reservationId: "res_gate_1", taskId: "task_gate", key: "EXA-4",
    state: "attachment_pending", slot: "new", threadId: "thr_child", pendingReason: "link deferred", createdAt: "2026-01-02T03:04:05.000Z",
  }];
  state.call.mockResolvedValueOnce({ requested: true, state: "held", message: "Spawn Gate keeps the launch under review." });
  render(<ActiveLimitMenu projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).getByText("Spawn Gate launches not yet settled")).toBeTruthy();
  expect(within(dialog).getByText("attachment pending: link deferred")).toBeTruthy();
  const askButton = within(dialog).getByRole("button", { name: "Ask Spawn Gate to reconcile" }) as HTMLButtonElement;
  expect(askButton.disabled).toBe(true);
  fireEvent.change(within(dialog).getByLabelText("Reconciliation reason"), { target: { value: "checked host: session never started" } });
  expect(askButton.disabled).toBe(false);
  fireEvent.click(askButton);
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("requestGateReconciliation", {
    projectId: "project_example", taskId: "task_gate", reservationId: "res_gate_1", reason: "checked host: session never started",
  }));
  expect((await within(dialog).findByRole("status")).textContent).toBe("Spawn Gate keeps the launch under review.");
});
