import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { readLinkedProjectManager, requireCardParent, type WorkBoardCard } from "./work-board";

const tracker = { id: "tracker_example", name: "Example", url: "/example" };
const assigned = (id: string) => ({ status: "assigned", tracker, manager: { threadId: id } });

it("uses the versioned manager RPC with the bb project and preserves unavailable reasons", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  let response: unknown = assigned("thr_manager");
  const rpc = vi.fn(async () => response);
  harness.sdk.stub("plugins.callRpc", rpc);
  const read = () => readLinkedProjectManager(bb.sdk, "proj_example", new AbortController().signal);
  try {
    await expect(read()).resolves.toEqual(assigned("thr_manager"));
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ method: "projectManager.v1", input: { bbProjectId: "proj_example" } }));
    response = assigned("thr_replacement");
    await expect(read()).resolves.toEqual(assigned("thr_replacement"));
    response = { status: "unavailable", reason: "manager_not_set", tracker };
    await expect(read()).resolves.toEqual(response);
    for (const invalid of [{ status: "assigned", tracker, manager: {} }, { status: "unavailable", reason: "unexpected", tracker }, null]) {
      response = invalid;
      await expect(read()).rejects.toThrow();
    }
    harness.sdk.stub("plugins.callRpc", async () => { throw new Error("missing RPC"); });
    await expect(read()).rejects.toThrow("missing RPC");
  } finally { await harness.lifecycle.dispose(); }
});

it("distinguishes an unavailable authority from a verified different manager", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  const card = { task: { id: "task_example", key: "EXA-1" }, project: { id: tracker.id }, dependencies: { blockedBy: [] } } as WorkBoardCard;
  let answer: unknown = assigned("thr_parent");
  harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "thr_parent", projectId: "proj_example", parentThreadId: "thr_ancestor" }));
  harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => method === "listTaskThreads" ? { taskThreads: [] } : answer);
  const check = () => requireCardParent(bb.sdk, card, "proj_example", "thr_parent", new AbortController().signal);
  try {
    await expect(check()).resolves.toBeUndefined();
    answer = assigned("thr_replacement");
    await expect(check()).rejects.toMatchObject({ reasonCode: "card_parent_role_forbidden" });
    answer = { status: "unavailable", reason: "manager_not_set", tracker };
    await expect(check()).rejects.toMatchObject({ reasonCode: "card_parent_role_forbidden" });
    for (const result of [{ status: "unavailable", reason: "manager_unverified", tracker }, { ...assigned("thr_parent"), tracker: { ...tracker, id: "tracker_other" } }, {}, null]) {
      answer = result;
      await expect(check()).rejects.toMatchObject({ reasonCode: "card_parent_role_unverified" });
    }
    harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
      if (method === "listTaskThreads") return { taskThreads: [] };
      throw new Error("unknown method");
    });
    await expect(check()).rejects.toMatchObject({ message: expect.stringMatching(/0\.256\.0.*unknown method/) });
  } finally { await harness.lifecycle.dispose(); }
});
