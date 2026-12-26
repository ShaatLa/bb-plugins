// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { WorkWindow } from "./index";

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
  startCap: { started: 6, cap: 10, datePaused: 0 } as Cap,
  entries: [] as { taskId: string; key: string; title: string; status: string; position: number; threadId: null }[],
}));
vi.mock("../../shell/data", () => ({
  useTasksQuery: (read: (client: unknown) => unknown) => read({ call: (method: string) => method }) === "projectQueueList" ? { data: { entries: state.entries, returning: [] }, error: null, refresh: async () => undefined } : ({ data: {
    count: 6, limit: state.limit, overLimit: state.overLimit, pending: state.pending, verified: true,
    revision: 1, unresolved: state.unresolved, gateAttempts: state.gateAttempts, enablement: { allowed: true },
    auto: state.auto, startCap: state.startCap,
    holders: state.holders ?? [{ ...defaultHolders()[0]!, origin: state.origin, ...(state.assigned ? { overLimitAssignedAt: state.assigned } : {}) }],
  }, refresh: async () => undefined }),
  useTasksRpc: () => ({ call: state.call }),
}));
vi.mock("../../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));
vi.mock("../../shell/task-statuses", () => ({ useTaskStatuses: () => ({ label: (status: string) => status }) }));
vi.mock("@get-bb/plugin-sdk/app", async (actual) => ({ ...await actual<object>(), useSdk: () => ({ threads: { list: async () => [] } }), useRealtime: () => {} }));

afterEach(() => {
  cleanup();
  Object.assign(state, { auto: { enabled: false, min: null, max: null, slotsCut: 0, check: null }, limit: 5, overLimit: true, pending: 2, origin: null, assigned: undefined, holders: null, unresolved: [], gateAttempts: [], entries: [], startCap: { started: 6, cap: 10, datePaused: 0 } });
  vi.unstubAllEnvs();
  state.go.mockClear();
  state.call.mockClear();
});

const trigger = () => screen.getByRole("button", { name: /^Active cards/ });
const openMenu = async () => {
  fireEvent.click(trigger());
  return screen.findByRole("dialog");
};
/** The limit is folded into the Active header. */
const openLimit = async () => {
  const dialog = await openMenu();
  fireEvent.click(within(dialog).getByRole("button", { name: /^Limit: / }));
  return dialog;
};
const tip = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: /EXA-1 Example card/ }).getAttribute("title")!;

it("shows the count in the button without the pending starts, and opens an active card, in the popover and in the drawer", async () => {
  for (const compact of [false, true]) {
    state.go.mockClear();
    render(
      <CompactViewportOverrideProvider isCompactViewport={compact}>
        <WorkWindow projectId="project_example" />
      </CompactViewportOverrideProvider>,
    );
    const button = screen.getByRole("button", { name: "Active cards 6 of 5, queue empty" });
    expect(button.textContent).toBe("Active6 of 5Queue empty");
    expect(button.querySelector('[data-state="warning"]')?.textContent).toBe("6 of 5");
    const dialog = await openMenu();
    // The drawer mounts its content after it opens.
    expect(await within(dialog).findByText("Above the limit: nothing is stopped, new starts wait.")).toBeTruthy();
    expect(dialog.textContent).not.toContain("Path unknown");
    expect(within(dialog).queryByRole("spinbutton")).toBeNull();
    expect(within(within(dialog).getByRole("list", { name: "Cards holding a slot" })).getByText("idle")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /EXA-1 Example card/ }));
    expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-1" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    cleanup();
  }
});

it("shows only the count when the limit is off", async () => {
  Object.assign(state, { limit: null, overLimit: false, pending: 0 });
  render(<WorkWindow projectId="project_example" />);
  expect(screen.getByRole("button", { name: "Active cards 6, queue empty" }).querySelector('[data-state="warning"]')).toBeNull();
  expect(within(await openMenu()).getByRole("button", { name: "Limit: off" })).toBeTruthy();
});

it("folds the limit into the header, names its bounds there and returns a scrolled window to it", async () => {
  state.auto = automatic();
  render(<WorkWindow projectId="project_example" />);
  const dialog = await openMenu();
  const toggle = within(dialog).getByRole("button", { name: "Limit: automatic, 2 to 9" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  dialog.scrollTop = 200;
  fireEvent.click(toggle);
  expect(dialog.scrollTop).toBe(0);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect((within(dialog).getByRole("spinbutton", { name: "Lower bound" }) as HTMLInputElement).value).toBe("2");
  fireEvent.click(toggle);
  expect(within(dialog).queryByTestId("limit-settings")).toBeNull();
});

it("shows the started count, the order of freed slots and the rule that gave each slot", async () => {
  state.entries = [{ taskId: "task_queued", key: "EXA-9", title: "Queued card", status: "todo", position: 1, threadId: null }];
  for (const started of [12, 14]) {
    Object.assign(state, { startCap: { started, cap: 14, datePaused: 5 }, origin: { path: "queue start", at: "2026-01-02T03:04:05.000Z", cause: "Last step: slot reserved [approved abc1234, release def5678]" } });
    render(<WorkWindow projectId="project_example" />);
    const dialog = await openLimit();
    expect(within(dialog).getByTestId("limit-settings").textContent).toContain(`${started} of 14 started (2× limit). 5 paused until a date not counted.`);
    if (started < 14) expect(within(dialog).queryByText(/new starts wait until a card finishes/)).toBeNull();
    else expect(within(dialog).getByText("14 of 14 started (2× limit): new starts wait until a card finishes; urgent still starts.").closest("section")!.getAttribute("aria-label")).toBe("Ready to start");
    expect(within(dialog).getByText("Last step")).toBeTruthy();
    expect(tip(dialog)).toContain("Last step: slot reserved [approved abc1234, release def5678]");
    expect(within(dialog).getByTestId("freed-slot-order").textContent).toBe("Freed slot goes to: Urgent → Last step → Started → New.");
    expect(within(dialog).getByText("Last step: the card's work is approved and released, with no development since.")).toBeTruthy();
    cleanup();
  }
});

it("shows no started cap with the limit off", async () => {
  Object.assign(state, { limit: null, overLimit: false, pending: 0, startCap: { started: 3, cap: null, datePaused: 0 } });
  render(<WorkWindow projectId="project_example" />);
  expect((await openLimit()).textContent).not.toContain("started (2× limit");
});

it("puts where a held slot came from into the card's tooltip, with the latest over-limit assignment", async () => {
  state.origin = { path: "turn started", at: "2026-01-02T03:04:05.000Z", cause: "a pause ended and the card took its slot back without a new admission" };
  state.assigned = "2026-01-02T03:04:05.000Z";
  render(<WorkWindow projectId="project_example" />);
  let dialog = await openMenu();
  expect(tip(dialog)).toContain("EXA-1 · Example card\nSlot since ");
  expect(tip(dialog)).toContain(", turn started\na pause ended and the card took its slot back without a new admission\nKeeps the slot: lead");
  expect(tip(dialog)).toContain(`Latest over-limit assignment by owner-app route (caller unverified): ${new Date(state.assigned).toLocaleString()}. This is history; it does not keep the slot.`);
  cleanup();
  state.origin = null;
  state.assigned = undefined;
  render(<WorkWindow projectId="project_example" />);
  dialog = await openMenu();
  expect(tip(dialog)).toBe("EXA-1 · Example card\nKeeps the slot: lead");
});

it("shows unresolved evidence and recovery in the menu", async () => {
  state.unresolved = [{ taskId: "task_example", key: "EXA-2", threadId: "thr_example", reasonCode: "focus_unavailable", reason: "Focus unavailable", recovery: "Wait and retry." }];
  render(<WorkWindow projectId="project_example" />);
  await openMenu();
  expect(await screen.findByText(/EXA-2 · thr_example: Focus unavailable. Wait and retry/)).toBeTruthy();
});

const automatic = (auto: Partial<Auto> = {}): Auto => ({ enabled: true, min: 2, max: 9, slotsCut: 0, check: null, ...auto });
const check = (subscriptions: Reason, slots: Reason | null, at = new Date().toISOString()) => ({ at, revision: 1, subscriptions, slots });
const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

it("shows only the chosen mode's fields and saves the mode when the other one is picked", async () => {
  render(<WorkWindow projectId="project_example" />);
  const dialog = await openLimit();
  expect(within(dialog).getByRole("spinbutton", { name: "Cards" })).toBeTruthy();
  expect(within(dialog).queryByRole("spinbutton", { name: "Lower bound" })).toBeNull();
  fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Automatic" }), { button: 0 });
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("updateActiveCardAuto", { projectId: "project_example", key: "activeCardLimitAuto", value: "on" }));
});

it("asks for both bounds before anything changes, and saves each bound on blur or Enter", async () => {
  state.auto = automatic({ min: 3, max: null });
  render(<WorkWindow projectId="project_example" />);
  const dialog = await openLimit();
  expect(within(dialog).queryByRole("spinbutton", { name: "Cards" })).toBeNull();
  expect(within(dialog).getByTestId("auto-limit-reason").textContent).toBe("Set both bounds to start.");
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
  const expected = `Subscriptions6The subscriptions run out. Next step not before ${clock(next)}.Slots queue−2From 7 the limit goes down by 1 every hour. Next step not before ${clock(next)}.Checked at ${clock(at)}.`;
  render(<WorkWindow projectId="project_example" />);
  expect(trigger().textContent).toBe("Active6 of 4 ↓Queue empty");
  expect(within(await openLimit()).getByTestId("auto-limit-reason").textContent).toBe(expected);
  expect(document.body.textContent).not.toMatch(/Lowered from|Raised from|Next change not before|No automatic change/);
});

it("shows a zero for a queue that takes nothing off, and no arrow", async () => {
  Object.assign(state, { limit: 6, overLimit: false, pending: 0, auto: automatic({ check: check({ text: "The subscriptions have room. The Slots queue holds the growth." }, { text: "From 3 the limit does not grow." }) }) });
  render(<WorkWindow projectId="project_example" />);
  expect(trigger().textContent).toBe("Active6 of 6Queue empty");
  const reason = within(await openLimit()).getByTestId("auto-limit-reason").textContent;
  expect(reason).toContain("Subscriptions6The subscriptions have room. The Slots queue holds the growth.Slots queue0From 3 the limit does not grow.");
  expect(reason).not.toContain("Next step not before");
});

it("has no queue row without Slots", async () => {
  Object.assign(state, { limit: 6, auto: automatic({ check: check({ text: "The subscriptions' allowance stays: Tokenomos has no forecast (not_fresh)." }, null) }) });
  render(<WorkWindow projectId="project_example" />);
  const reason = within(await openLimit()).getByTestId("auto-limit-reason").textContent;
  expect(reason).toContain("Subscriptions6The subscriptions' allowance stays: Tokenomos has no forecast (not_fresh).");
  expect(reason).not.toContain("Slots queue");
});

it("says it has not been checked after a change, keeping the amounts while something is taken off", async () => {
  Object.assign(state, { limit: 8, overLimit: false, pending: 0, auto: automatic({ slotsCut: 1 }) });
  const expected = "Not checked yet. The first check is within 10 minutes.Subscriptions9Slots queue−1";
  render(<WorkWindow projectId="project_example" />);
  expect(within(await openLimit()).getByTestId("auto-limit-reason").textContent).toBe(expected);
  cleanup();
  state.auto = automatic();
  render(<WorkWindow projectId="project_example" />);
  expect(within(await openLimit()).getByTestId("auto-limit-reason").textContent).toBe("Not checked yet. The first check is within 10 minutes.");
});

it("shows the time of a check in the viewer's time zone without an admission log", async () => {
  vi.stubEnv("TZ", "Asia/Tokyo");
  const at = new Date().toISOString();
  Object.assign(state, { auto: automatic({ check: check({ text: "Reason." }, null, at) }) });
  render(<WorkWindow projectId="project_example" />);
  const dialog = await openLimit();
  const shown = /Checked at (\d\d:\d\d)\./.exec(within(dialog).getByTestId("auto-limit-reason").textContent!)![1]!;
  expect(shown).not.toBe(at.slice(11, 16));
  expect(within(dialog).queryByText("Latest decisions")).toBeNull();
  expect(within(dialog).queryByRole("list", { name: "Admission log" })).toBeNull();
});

const rowOf = (dialog: HTMLElement, key: string) => within(dialog).getByRole("button", { name: new RegExp(`^${key}`) }).closest<HTMLElement>("[data-row]")!;

it("hides stuck-launch recovery controls in the normal state", async () => {
  render(<WorkWindow projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).queryByTestId("stuck-launch")).toBeNull();
  expect(within(dialog).queryByRole("button", { name: /^Release / })).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "Ask Spawn Gate to reconcile" })).toBeNull();
  expect(within(dialog).queryByLabelText(/Reconciliation reason/)).toBeNull();
});

it("hides stuck-launch recovery for confirmed working turns and reserved gate launches", async () => {
  state.holders = [
    { taskId: "task_working_turn", key: "EXA-5", title: "Working turn card", reasons: ["lead", "work", "turn"], origin: null, turnClaim: { dispatchKey: "queued:msg_work", claimedAt: "2026-01-02T03:04:05.000Z" } },
  ];
  state.gateAttempts = [{
    attemptId: "att_reserved", reservationId: "res_reserved", taskId: "task_reserved", key: "EXA-6",
    state: "reserved", slot: "new", threadId: null, pendingReason: null, createdAt: "2026-01-02T03:04:05.000Z",
  }];
  render(<WorkWindow projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(dialog).getByText("working")).toBeTruthy();
  expect(within(dialog).queryByTestId("stuck-launch")).toBeNull();
  expect(within(dialog).queryByRole("button", { name: /^Release / })).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "Ask Spawn Gate to reconcile" })).toBeNull();
});

it("shows and runs release for an unknown-outcome launch and an unconfirmed turn claim in their own rows", async () => {
  state.holders = [
    { taskId: "task_unknown", key: "EXA-2", title: "Unknown card", reasons: ["reservation"], origin: null, reservation: "unknown", reservationId: "res_unknown" },
    { taskId: "task_turn", key: "EXA-3", title: "Turn card", reasons: ["turn"], origin: null, turnClaim: { dispatchKey: "queued:msg_1", claimedAt: "2026-01-02T03:04:05.000Z" } },
  ];
  render(<WorkWindow projectId="project_example" />);
  const dialog = await openMenu();
  expect(within(rowOf(dialog, "EXA-2")).getByText("The launch has an unknown outcome and keeps its slot.")).toBeTruthy();
  expect(within(rowOf(dialog, "EXA-3")).getByText("A turn was let through and keeps its slot until the host shows it.")).toBeTruthy();
  expect(within(rowOf(dialog, "EXA-3")).getByText("starting")).toBeTruthy();
  fireEvent.click(within(rowOf(dialog, "EXA-2")).getByRole("button", { name: "Release EXA-2" }));
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("releaseActiveCardReservation", { projectId: "project_example", taskId: "task_unknown", reservationId: "res_unknown" }));
  await waitFor(() => expect((within(dialog).getByRole("button", { name: "Release EXA-3" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(rowOf(dialog, "EXA-3")).getByRole("button", { name: "Release EXA-3" }));
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("releaseTurnClaim", { projectId: "project_example", taskId: "task_turn", dispatchKey: "queued:msg_1", claimedAt: "2026-01-02T03:04:05.000Z" }));
});

it("shows an unsettled Spawn Gate launch in its card's row and sends reconciliation with a reason from there", async () => {
  state.gateAttempts = [{
    attemptId: "att_1", reservationId: "res_gate_1", taskId: "task_gate", key: "EXA-4",
    state: "attachment_pending", slot: "new", threadId: "thr_child", pendingReason: "link deferred", createdAt: "2026-01-02T03:04:05.000Z",
  }];
  state.call.mockResolvedValueOnce({ requested: true, state: "held", message: "Spawn Gate keeps the launch under review." });
  render(<WorkWindow projectId="project_example" />);
  const dialog = await openMenu();
  const row = rowOf(dialog, "EXA-4");
  expect(within(row).getByText("Spawn Gate launch not yet settled: attachment pending: link deferred")).toBeTruthy();
  const askButton = within(row).getByRole("button", { name: "Ask Spawn Gate to reconcile" }) as HTMLButtonElement;
  expect(askButton.disabled).toBe(true);
  fireEvent.change(within(row).getByLabelText("Reconciliation reason for EXA-4"), { target: { value: "checked host: session never started" } });
  expect(askButton.disabled).toBe(false);
  fireEvent.click(askButton);
  await waitFor(() => expect(state.call).toHaveBeenCalledWith("requestGateReconciliation", {
    projectId: "project_example", taskId: "task_gate", reservationId: "res_gate_1", reason: "checked host: session never started",
  }));
  expect((await within(dialog).findByRole("status")).textContent).toBe("Spawn Gate keeps the launch under review.");
});
