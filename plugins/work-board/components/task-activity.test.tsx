// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { TaskActivityIndicator } from "./task-activity";
import type { TaskActivity } from "../shared/task-activity.js";
afterEach(cleanup);
const base: TaskActivity = { state: "working", workingCount: 2, attachedCount: 5, sessions: [
  { threadId: "one", title: "Parent", role: "parent", state: "attached" },
  { threadId: "two", title: "Worker", role: "worker", state: "working" },
], terminalWarning: true, hasFailure: true };
it("shows counts, failure and terminal warning inside the card", () => {
  const { container } = render(<TaskActivityIndicator activity={base} />);
  const badge = screen.getByText("Working · 2/5");
  expect(badge.getAttribute("aria-label")).toContain("Linked thread failed");
  expect(badge.getAttribute("aria-label")).toContain("work continues");
  expect(badge.getAttribute("aria-label")).toMatch(/^Working · 2\/5/);
  // Accessibility requirement (prefers-reduced-motion) not otherwise observable in jsdom.
  expect(container.querySelector("svg.motion-reduce\\:animate-none")).not.toBeNull();
  expect(container.querySelectorAll("svg")).toHaveLength(3);
  expect(container.querySelectorAll('[data-state="destructive"]')).toHaveLength(1);
});
it.each([["attached", "Assigned"], ["error", "Error"], ["waiting-owner", "Waiting for owner"], ["queued", "Queued"]] as const)("renders static %s", (state, label) => {
  const { container } = render(<TaskActivityIndicator activity={{ ...base, state, terminalWarning: false, hasFailure: false }} />);
  expect(screen.getByText(label).getAttribute("aria-label")).toMatch(new RegExp(`^${label}`));
  expect(screen.queryByText(/^Working/)).toBeNull();
  // No spinner on a static state (the same documented reduced-motion selector as above).
  expect(container.querySelector("svg.motion-reduce\\:animate-none")).toBeNull();
});
it("omits absent and never-worked activity", () => {
  const { container, rerender } = render(<TaskActivityIndicator />);
  expect(container.textContent).toBe("");
  rerender(<TaskActivityIndicator activity={{ ...base, state: null }} />);
  expect(container.textContent).toBe("");
});

it("renders distinct SVG artwork for activity states without host icon fallbacks", () => {
  const { container, rerender } = render(<TaskActivityIndicator />);
  const artwork = new Set<string>();
  for (const state of ["working", "error", "waiting-owner", "queued", "paused"] as const) {
    rerender(<TaskActivityIndicator activity={{ ...base, state, terminalWarning: false, hasFailure: false }} />);
    const glyph = container.querySelector("svg");
    expect(glyph).not.toBeNull();
    const shapes = Array.from(glyph!.querySelectorAll("path, circle"), (el) => el.getAttribute("d") ?? `${el.tagName}:${el.getAttribute("cx")}:${el.getAttribute("cy")}:${el.getAttribute("r")}`);
    expect(shapes.length).toBeGreaterThan(0);
    artwork.add(shapes.join("|"));
  }
  expect(artwork.size).toBe(5);
});

it("keeps the explanation in the tooltip", async () => {
  render(<TaskActivityIndicator activity={{ ...base, diagnostics: { explanation: "An attached session is actively executing.", hasWorked: true, complete: true, checkedAt: "2026-01-01T00:00:00.000Z", inactiveSessions: [] } }} />);
  fireEvent.pointerMove(screen.getByText("Working · 2/5"), { pointerType: "mouse" });
  expect((await screen.findByRole("tooltip")).textContent).toContain("An attached session is actively executing.");
});
