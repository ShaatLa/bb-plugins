import { expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readNeighbors } from "./work-board-neighbors";
import type { WorkBoardCard } from "./work-board";

const card = { task: { id: "task_a", key: "EXA-1" }, project: { id: "tracker_example", statuses: [{ id: "in_progress" }],
  workflowPolicy: { inProgressStatus: "in_progress" } }, dependencies: { blockedBy: [] } } as WorkBoardCard;

it("renders stored neighbor data and stops reading at the character limit", async () => {
  const tasks = Array.from({ length: 40 }, (_, i) => ({ id: `task_${i}`, key: `EXA-${i + 2}`, title: "😀".repeat(65) }));
  const rpc = vi.fn(async ({ method }: { method: string }) => {
    if (method === "listTasks") return { tasks: [{ id: "task_a", key: "EXA-1", title: "Self" }, ...tasks] };
    if (method === "listTaskThreads") return { taskThreads: [{ threadId: "thr_old", role: "lead", historicalLead: true }, { threadId: "thr_example", role: "lead", historicalLead: false }] };
    return { links: [{ link: { repository: "owner/repo", excluded: false }, snapshot: { number: 1, state: "draft", files: { entries: [{ filename: "src/a.ts" }], truncated: true } } },
      { link: { repository: "owner/repo", excluded: true }, snapshot: null }] };
  });
  const bb = { sdk: { plugins: { callRpc: rpc } } } as unknown as BbPluginApi;
  const result = await readNeighbors(bb, card, new AbortController().signal);
  expect(result).toContain(`${"😀".repeat(59)}… · lead thr_example · PR owner/repo#1 [src (file list truncated)]`);
  expect(result).toContain("more: `bb work-board list --project EXA --status in_progress`");
  expect(rpc.mock.calls.length).toBeLessThan(1 + 2 * tasks.length);
  rpc.mockRejectedValueOnce(new Error("unavailable"));
  expect(await readNeighbors(bb, card, new AbortController().signal)).toBeNull();
  const controller = new AbortController(); controller.abort();
  await expect(readNeighbors(bb, card, controller.signal)).rejects.toThrow();
});
