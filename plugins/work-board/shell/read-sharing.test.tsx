// @vitest-environment jsdom
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";

const app = await loadPluginApp(() => import("../app"));
const { useTasksQuery, useTasksRpc } = await import("./data.js");
const { TasksRefreshProvider, useTasksRefresh } = await import("./refresh.js");
afterEach(() => cleanup());

let rpc: ReturnType<typeof useTasksRpc>;
let refresh: () => void;
/** Mounts the shared read cache and a query that listens to both channels under test. */
function Probe() {
  rpc = useTasksRpc();
  refresh = useTasksRefresh().refresh;
  useTasksQuery(async () => 1, ["comments:changed", "settings:changed"]);
  return null;
}
const Mounted = () => <TasksRefreshProvider><Probe /></TasksRefreshProvider>;

/** One shared read is outstanding when `between` runs; returns how many RPCs the two identical reads issued. */
async function overlappingReads(between: (slot: ReturnType<typeof renderSlot>) => Promise<unknown>) {
  // Unmounting the previous mount drops its shared reads, so each run starts with none.
  cleanup();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slot = renderSlot({ ...app.navPanels[0]!, component: Mounted }, { subPath: "" }, {
    rpc: {
      listTaskCardMeta: async () => { calls++; await gate; return { metadata: [] }; },
      getAttentionSettings: async () => ({}),
      queueList: async () => ({ queues: [] }), projectQueueList: async () => ({ entries: [] }),
      listLocks: async () => ({ locks: [] }),
      getContextPack: async () => ({ contextPack: null }), listContextPacks: async () => ({ versions: [] }),
    } as never,
  });
  await waitFor(() => expect(rpc).toBeDefined());
  const first = rpc.call("listTaskCardMeta", { taskIds: ["a"] });
  await between(slot);
  const second = rpc.call("listTaskCardMeta", { taskIds: ["a"] });
  release();
  await Promise.all([first, second]);
  return calls;
}

describe("shared reads", () => {
  it("is cleared by a comments signal (control), but not by a settings signal or a settings fetch", async () => {
    expect(await overlappingReads((slot) => slot.emitRealtime("comments:changed", { taskId: "x" }))).toBe(2);
    expect(await overlappingReads((slot) => slot.emitRealtime("settings:changed", { projectId: "p" }))).toBe(1);
    expect(await overlappingReads(() => rpc.call("getAttentionSettings" as never, { projectId: "p" } as never))).toBe(1);
  });

  it("is not split by a queue or lock read, which are pure reads", async () => {
    expect(await overlappingReads(() => rpc.call("queueList", { projectId: "p" }))).toBe(1);
    expect(await overlappingReads(() => rpc.call("projectQueueList", { projectId: "p" }))).toBe(1);
    expect(await overlappingReads(() => rpc.call("listLocks", { projectId: "p" }))).toBe(1);
  });

  it("does not clear shared reads for Context Pack reads", async () => {
    expect(await overlappingReads(() => rpc.call("getContextPack", { taskId: "t" }))).toBe(1);
    expect(await overlappingReads(() => rpc.call("listContextPacks", { taskId: "t" }))).toBe(1);
  });

  /** Mounts the queue read under test; `queueList` counts the reads that reach the server. */
  async function queueMount() {
    cleanup();
    let reads = 0;
    const slot = renderSlot({ ...app.navPanels[0]!, component: Mounted }, { subPath: "" }, {
      rpc: {
        queueList: async () => { reads++; return { queues: [] }; },
        queueAdd: async () => ({}),
        getAttentionSettings: async () => ({}),
      } as never,
    });
    await waitFor(() => expect(rpc).toBeDefined());
    const read = () => rpc.call("queueList", { projectId: "p" });
    await read();
    await read();
    expect(reads).toBe(1);
    return { slot, read, reads: () => reads };
  }

  it("hands a settled queue read to the same read a beat later", async () => {
    const { read, reads } = await queueMount();
    await read();
    expect(reads()).toBe(1);
  });

  it.each([
    ["an event", (mounted: Awaited<ReturnType<typeof queueMount>>) => mounted.slot.emitRealtime("tasks:changed", { taskId: "x" })],
    ["a write", (mounted: Awaited<ReturnType<typeof queueMount>>) => rpc.call("queueAdd" as never, { taskId: "t", start: true, actor: "a" } as never)],
    ["a manual refresh", async () => { refresh(); }],
    ["a reconnect", async (mounted: Awaited<ReturnType<typeof queueMount>>) => {
      await mounted.slot.behavior.setRealtimeConnectionState("connecting");
      await mounted.slot.behavior.setRealtimeConnectionState("connected");
    }],
  ])("does not serve a settled queue read after %s", async (_name, invalidate) => {
    const mounted = await queueMount();
    await invalidate(mounted);
    await mounted.read();
    expect(mounted.reads()).toBeGreaterThan(1);
  });
});
