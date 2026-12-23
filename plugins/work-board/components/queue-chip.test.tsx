// @vitest-environment jsdom
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useThreadName } from "./queue-chip";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useSdk: () => ({ threads: { get: async ({ threadId }: { threadId: string }) => ({ title: `Name ${threadId}` }) } }),
}));
afterEach(cleanup);
function Name({ threadId }: { threadId: string }) {
  return <span>{useThreadName(threadId)}</span>;
}
it("uses the new executor name when the queue changes", async () => {
  const cached = render(<Name threadId="thr_b" />);
  await waitFor(() => expect(screen.getByText("Name thr_b")).toBeTruthy());
  cached.unmount();
  const { rerender } = render(<Name threadId="thr_a" />);
  await waitFor(() => expect(screen.getByText("Name thr_a")).toBeTruthy());
  rerender(<Name threadId="thr_b" />);
  expect(screen.queryByText("Name thr_a")).toBeNull();
  expect(screen.getByText("Name thr_b")).toBeTruthy();
});
