import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { readLinkedProjectManager } from "./work-board";

it("reads the project manager only through one stable tracker link, a compatible Work Board and a live thread", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  const link = { id: "tracker_example", linkedBbProjectId: "proj_example" };
  const binding = (manager: string | null, projectId = link.id) => ({ projectId, values: { manager } });
  const usual = { version: "0.169.0", links: (): unknown[] => [link], config: (): unknown => binding("thr_manager"), thread: {} };
  let state: typeof usual = usual;
  harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: state.version }] }));
  harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => method === "listProjects" ? { projects: state.links() } : state.config());
  harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "thr_manager", projectId: "proj_example", ...state.thread }));
  const read = (change: Partial<typeof usual> = {}) => {
    state = { ...usual, ...change };
    return readLinkedProjectManager(bb.sdk, "proj_example", new AbortController().signal);
  };
  try {
    for (const version of ["0.169.0", "1.0.0"]) {
      await expect(read({ version })).resolves.toMatchObject({ trackerId: link.id, target: { id: "thr_manager" } });
    }
    const incompatible = /compatible project and manager reads/;
    for (const version of ["0.168.9", "0.169.0-rc.1"]) await expect(read({ version })).rejects.toThrow(incompatible);
    await expect(read({ links: () => [{ id: link.id }] })).rejects.toThrow(incompatible);
    await expect(read({ config: () => ({ projectId: link.id, values: {} }) })).rejects.toThrow(incompatible);
    await expect(read({ config: () => binding("thr_manager", "tracker_other") })).rejects.toThrow(incompatible);
    await expect(read({ config: () => { throw new Error("transport failed"); } })).rejects.toThrow(incompatible);
    await expect(read({ links: () => [] })).rejects.toThrow(/exactly one/);
    await expect(read({ links: () => [link, { ...link, id: "tracker_other" }] })).rejects.toThrow(/exactly one/);
    let reads = 0;
    await expect(read({ links: () => [{ ...link, id: reads++ ? "tracker_other" : link.id }] })).rejects.toThrow(/tracker link changed/);
    await expect(read({ config: () => binding(null) })).rejects.toThrow(/no project manager/);
    for (const thread of [{ archivedAt: 1 }, { deletedAt: 1 }, { projectId: "proj_other" }]) {
      await expect(read({ thread })).rejects.toThrow(/live thread in this BB project/);
    }
  } finally { await harness.lifecycle.dispose(); }
});
