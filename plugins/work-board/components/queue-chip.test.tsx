// @vitest-environment jsdom
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QueueChip } from "./queue-chip";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_Icon: () => null,
  useSdk: () => ({ threads: { get: async ({ threadId }: { threadId: string }) => ({ title: `Name ${threadId}` }) } }),
}));
afterEach(cleanup);
it("uses the new executor name when the queue changes", async () => {
  const cached = render(<QueueChip queue={{ kind: "executor", threadId: "thr_b", position: 1 }} />);
  await waitFor(() => expect(screen.getByText(/Name thr_b/)).toBeTruthy());
  cached.unmount();
  const { rerender } = render(<QueueChip queue={{ kind: "executor", threadId: "thr_a", position: 1 }} />);
  await waitFor(() => expect(screen.getByText(/Name thr_a/)).toBeTruthy());
  rerender(<QueueChip queue={{ kind: "executor", threadId: "thr_b", position: 1 }} />);
  expect(screen.queryByText(/Name thr_a/)).toBeNull();
  expect(screen.getByText(/Name thr_b/)).toBeTruthy();
});

it("shows a card with no lead as Queue #N with its waiting reason in the tooltip, and no thread", () => {
  render(<QueueChip queue={{ kind: "start", threadId: null, position: 2, waiting: { reason: "behind_head", detail: "waiting behind EXA-1" } }} />);
  const chip = screen.getByText("Queue #2");
  expect(chip.closest("[title]")?.getAttribute("title")).toBe("waiting behind EXA-1");
  expect(screen.queryByText(/Queue of/)).toBeNull();
});

it("keeps the executor name out of the compact chip while preserving its tooltip and open action", async () => {
  const open = vi.fn();
  const { rerender } = render(<QueueChip queue={{ kind: "executor", threadId: "thr_compact", position: 2 }} total={5} compactOpen={open} />);
  const chip = await screen.findByRole("button", { name: "Queue of Name thr_compact · 2 of 5" });
  expect(chip.getAttribute("title")).toBe("Queue of Name thr_compact · 2 of 5");
  expect(chip.textContent).toBe("#2");
  fireEvent.click(chip);
  expect(open).toHaveBeenCalledOnce();

  rerender(<QueueChip queue={{ kind: "executor", threadId: "thr_compact", position: 1 }} compactOpen={open} />);
  const current = screen.getByRole("button", { name: "Queue of Name thr_compact · current" });
  expect(current.textContent).toBe("");
});
