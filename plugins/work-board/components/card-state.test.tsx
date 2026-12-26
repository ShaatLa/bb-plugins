// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { CardStateLine, cardState, reportLabel, type CardStateInput } from "./card-state";
import type { TaskActivity } from "../shared/task-activity.js";

afterEach(cleanup);
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const activity = (state: TaskActivity["state"], extra: Partial<TaskActivity> = {}): TaskActivity => ({ state, workingCount: state === "working" ? 1 : 0, attachedCount: 6, sessions: [], terminalWarning: false, hasFailure: false, ...extra });
const label = (input: CardStateInput) => cardState(input, NOW).state?.label ?? null;
const blocker = { id: "t2", projectId: "p1", key: "EXA-2", title: "Predecessor", status: "todo" };

it("shows the first state that applies, one step at a time", () => {
  const everything: CardStateInput = {
    unanswered: 2,
    activity: activity("working", { hasFailure: true }),
    report: {kind: "ready-install", icon: "todo", color: "slategray"},
    pauses: [{ signal: "manual", reason: "Waits for a release", until: null }],
    queue: { kind: "start", threadId: null, position: 20, readyPlace: 20 },
  };
  expect(label(everything)).toBe("Waiting for you · 2");
  const unasked = { ...everything, unanswered: 0 };
  expect(label(unasked)).toBe("Error");
  const healthy = { ...unasked, activity: activity("working") };
  expect(label(healthy)).toBe("Ready install");
  const unreported = { ...healthy, report: undefined };
  expect(label(unreported)).toBe("Paused · Waits for a release");
  const unpaused = { ...unreported, pauses: [] };
  expect(label(unpaused)).toBe("Working");
  const idle = { ...unpaused, activity: activity("attached") };
  expect(label(idle)).toBe("#20 in queue");
  expect(label({ ...idle, queue: undefined })).toBeNull();
});

it("shows the newer of a report and a pause", () => {
  const report = { kind: "blocked", icon: "alert" as const, color: "indianred" as const, at: "2026-01-01T10:00:00.000Z" };
  const pause = (startedAt: string) => ({ signal: "manual", reason: "Waits for a release", startedAt, until: new Date(NOW + 4 * 3600000 + 1000).toISOString() });
  const later = cardState({ report, pauses: [pause("2026-01-01T11:00:00.000Z")] }, NOW);
  expect(later.state?.label).toBe("Paused · 4 h left");
  expect(later.details).toContain("Report: Blocked");
  expect(label({ report, pauses: [pause("2026-01-01T09:00:00.000Z")] })).toBe("Blocked");
});

it("counts one question without a number and reads a pending owner interaction as waiting for you", () => {
  expect(label({ unanswered: 1 })).toBe("Waiting for you");
  expect(label({ activity: activity("working", { sessions: [{ threadId: "thr_example", title: "Lead", role: "worker", state: "waiting-owner" }] }) })).toBe("Waiting for you");
});

it("names a plan approval as such in the tooltip", () => {
  const view = cardState({ unanswered: 3, approvals: 1 }, NOW);
  expect(view.state?.label).toBe("Waiting for you · 3");
  expect(view.details).toEqual(["1 plan awaiting your approval", "2 open questions for you"]);
});

it("reads a failed thread as Error and names it in the tooltip", () => {
  const view = cardState({ health: { failed: [{ threadId: "thr_example", title: "Broken worker", failedAt: "2026-01-01T11:00:00.000Z" }] } }, NOW);
  expect(view.state).toEqual({ kind: "error", label: "Error" });
  expect(view.details.join("\n")).toContain("Thread Broken worker failed");
});

it("writes a report type as plain words", () => {
  expect(reportLabel("blocked")).toBe("Blocked");
  expect(reportLabel("ready-close")).toBe("Ready close");
});

it("says the awaited event happened in the summary and the tooltip", () => {
  const view = cardState({ pauses: [{ signal: "manual", reason: "Waiting", until: null, eventHappened: true }] }, NOW);
  expect(view.state?.label).toBe("Paused · event happened");
  expect(view.details).toEqual(["Paused: Waiting; the awaited event happened, waiting for a project slot"]);
});

it("gives a pause its time left, and leaves a wait on a predecessor to the blocking card", () => {
  const until = new Date(NOW + 4 * 3600000 + 1000).toISOString();
  expect(label({ pauses: [{ signal: "manual", reason: "Waiting", until }] })).toBe("Paused · 4 h left");
  const held = [{ signal: "held", reason: "waiting on EXA-2", until: null }];
  expect(label({ pauses: held, blockedBy: [blocker] })).toBe("Waits for EXA-2");
  expect(label({ pauses: held })).toBeNull();
  expect(label({ blockedBy: [blocker, { ...blocker, id: "t3", key: "EXA-3" }], queue: { kind: "start", threadId: null, position: 3, readyPlace: 3 } })).toBe("Waits for EXA-2 +1");
});

it("shows a queue place only for a card that waits", () => {
  expect(label({ queue: { kind: "executor", threadId: "thr_example", position: 7, readyPlace: 7, lanePosition: 1 } })).toBeNull();
  expect(label({ queue: { kind: "executor", threadId: "thr_example", position: 7, readyPlace: 7, lanePosition: 2 } })).toBe("#7 in queue");
  expect(label({ activity: activity("queued") })).toBe("Queued");
});

it("queues a lead's first card that says why it has not started", () => {
  const view = cardState({ queue: { kind: "executor", threadId: "thr_example", position: 7, readyPlace: 7, lanePosition: 1, waiting: { reason: "no_manager", detail: "No manager to remind" } } }, NOW);
  expect(view.state).toEqual({ kind: "queue", label: "#7 in queue" });
  expect(view.details).toContain("#7 in queue · No manager to remind");
});

it("keeps the lead's current queue card in the tooltip while its state is Working", () => {
  const view = cardState({ activity: activity("working"), queue: { kind: "executor", threadId: "thr_example", position: 7, readyPlace: 7, lanePosition: 1 } }, NOW);
  expect(view.state?.label).toBe("Working");
  expect(view.details).toContain("Current card of its queue (#7)");
});

it("shows a card that only waits as plain text", () => {
  for (const input of [{ queue: { kind: "start" as const, threadId: null, position: 20, readyPlace: 20 } }, { blockedBy: [blocker] }]) {
    const { container, unmount } = render(<CardStateLine view={cardState(input, NOW)} />);
    expect(container.querySelector("[data-card-state]")).not.toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    unmount();
  }
});

it("keeps a launch result in the tooltip and out of the state", () => {
  const start = { mode: "spawn_gate" as const, setter: "thr_example", at: "2026-01-01T00:00:00.000Z" };
  expect(label({ scheduledStart: { ...start, state: "launching" } })).toBeNull();
  const refused = { ...start, state: "refused" as const, error: "over pace" };
  expect(label({ scheduledStart: refused })).toBeNull();
  const queuedRefusal = cardState({ scheduledStart: refused, queue: { kind: "start", threadId: null, position: 1, readyPlace: 1 } }, NOW);
  expect(queuedRefusal.state?.label).toBe("#1 in queue");
  expect(queuedRefusal.details).toContain("Start refused · set by thr_example · over pace");
});

it("says nothing for an idle assigned card and keeps the rest for the tooltip", () => {
  const view = cardState({
    activity: activity("attached", { sessions: [{ threadId: "thr_example", title: "Lead", role: "worker", state: "attached" }] }),
    advisories: [{ kind: "plan-debt", taskKey: "EXA-1", since: "2026-01-01T00:00:00.000Z", checkedAt: "2026-01-01T00:00:00.000Z", validUntil: "2099-01-01T00:00:00.000Z", planVersion: null, planState: null }],
    queue: { kind: "executor", threadId: "thr_example", position: 1, readyPlace: 1 },
  }, NOW);
  expect(view.state).toBeNull();
  expect(view.details.join("\n")).toContain("Lead (Worker): Assigned");
  expect(view.details.join("\n")).toContain("EXA-1");
});

it("opens the row it lies over on activation", () => {
  let opened = 0;
  render(<CardStateLine view={cardState({ report: {kind: "blocked", icon: "alert", color: "indianred"} }, NOW)} onClick={() => { opened += 1; }} />);
  // A native button: Enter and Space activate it as a click does.
  fireEvent.click(screen.getByRole("button", { name: /^Blocked/ }));
  expect(opened).toBe(1);
});

it("renders one unbroken line with the other signals in its tooltip", async () => {
  const view = cardState({ report: {kind: "blocked", icon: "alert", color: "indianred"}, activity: activity("working"), queue: { kind: "start", threadId: null, position: 4, readyPlace: 4 } }, NOW);
  const { container } = render(<CardStateLine view={view} />);
  expect(container.querySelectorAll("[data-card-state]")).toHaveLength(1);
  expect(container.textContent).toBe("Blocked");
  const line = screen.getByText("Blocked").parentElement!;
  expect(line.className).toContain("whitespace-nowrap");
  fireEvent.pointerMove(line, { pointerType: "mouse" });
  expect((await screen.findByRole("tooltip")).textContent).toContain("#4 in queue");
});

it("uses the ready place and gives waiting cards only their reason", () => {
  const ready = cardState({ queue: { kind: "start", threadId: null, position: 3, readyPlace: 2 } }, NOW);
  expect(ready.state?.label).toBe("#2 in queue");
  expect(ready.details).toContain("#2 in queue");
  const waiting = cardState({ queue: { kind: "start", threadId: null, position: 2, waiting: { reason: "blocked", detail: "blocked by EXA-1" } } }, NOW);
  expect(waiting.state?.label).toBe("blocked by EXA-1");
  expect(waiting.details).toContain("blocked by EXA-1");
});


it.each(["the card is already in work", "the card was already started in this stay"])("does not label a started lead card as skipped: %s", (reason) => {
  const queue = { kind: "executor" as const, threadId: "thr_example", position: 1, lanePosition: 1, waiting: { reason: "auto_skipped" as const, detail: `not started automatically: ${reason}` } };
  const metadata = { kind: "executor" as const, threadId: "thr_example", position: 1, lanePosition: 1 };
  const started = cardState({ queue, queueMetadata: metadata }, NOW);
  expect(started.state).toBeNull();
  expect(started.details).toContain("Current card of its queue");
  expect(cardState({ queue, queueMetadata: { ...metadata, waiting: { reason: "no_manager", detail: "No manager" } } }, NOW).state?.label).toBe(queue.waiting.detail);
});
