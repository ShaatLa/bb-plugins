import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { createBuilderOwnerNotices } from "./work-board-owner-notices";

it("retries before dispatch after restart, uses the current manager, and sends once per owner episode", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  const now = vi.spyOn(Date, "now").mockReturnValue(120_000);
  try {
    let owner = "thr_owner", manager = "thr_old";
    let readable = false;
    let lostReply = false;
    harness.sdk.stub("plugins.list", async () => ({ plugins: [
      { id: "work-board", enabled: true, version: "0.170.0" },
      { id: "agent-hub", enabled: true },
    ] }));
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({ id: threadId, projectId: "proj_example" }));
    const notify = vi.fn(async (_input: unknown) => {
      if (lostReply) throw new Error("Transport failed after dispatch");
      return { id: "notice_example", created: true };
    });
    harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: unknown }) => {
      if (method === "notice") return notify(input);
      if (!readable) throw new Error("Work Board not ready");
      return method === "listProjects" ? { projects: [{ id: "tracker_example", linkedBbProjectId: "proj_example" }] }
        : { projectId: "tracker_example", values: { manager } };
    });
    const create = () => createBuilderOwnerNotices(bb, bb.storage.database(), () => owner);
    let queue = create();
    const archived = () => queue.note("proj_example", "example", owner, "archived");
    archived(); archived();
    await queue.drain();
    expect(notify).not.toHaveBeenCalled();
    queue = create();
    manager = "thr_new";
    readable = true;
    now.mockReturnValue(180_000);
    await queue.drain();
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: "thr_new", projectId: "proj_example" }));
    manager = "thr_successor";
    now.mockReturnValue(240_000);
    archived();
    await queue.drain();
    expect(notify).toHaveBeenCalledOnce();

    queue.clear("proj_example", "example", owner);
    owner = "thr_replacement";
    lostReply = true;
    archived();
    await queue.drain();
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "thr_successor" }));
    queue = create();
    now.mockReturnValue(300_000);
    archived();
    await queue.drain();
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    await harness.lifecycle.dispose();
  }
});
