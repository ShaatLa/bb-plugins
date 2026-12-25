import { expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { fetchMock, interval, profiles, setupSim, t0, world } from "./server-sim-support";

vi.mock("./auth", () => ({ resolveGithubToken: vi.fn() }));
vi.mock("node:timers/promises", async () => ({ setTimeout: (await import("./server-sim-timers")).abortableSetTimeout }));

setupSim();

test("the scheduled service holds a tick during a pause and resumes at the first eligible tick", async () => {
  world(profiles[0]!);
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    vi.setSystemTime(t0);
    const service = harness.behavior.runService("snapshot-refresh");
    await vi.advanceTimersByTimeAsync(0);
    const db = bb.storage.database(), credential = createHash("sha256").update("system-token").digest("hex");
    const saved = () => (db.prepare("SELECT refreshed_at AS at FROM dashboard_snapshots").get() as { at: number }).at;
    expect(saved()).toBe(t0);
    const insert = db.prepare("INSERT INTO github_sends (sent, credential, traffic) VALUES (?, ?, 'background')");
    db.transaction(() => { for (let i = 0; i < 600; i++) insert.run(Date.now(), credential); })();
    await vi.advanceTimersByTimeAsync(interval);
    expect(saved()).toBe(t0);
    const wait = harness.inspection.logEntries.find((entry) => entry.message.includes("waits for the GitHub budget"));
    const until = Date.parse(/until (\S+)\./.exec(wait!.message)![1]!);
    db.prepare("DELETE FROM github_sends").run();
    fetchMock.mockClear();
    const expectOnlyCurrentSearches = () => {
      for (const [input] of fetchMock.mock.calls) {
        const url = new URL(input);
        expect(url.pathname).toBe("/search/issues");
        expect(["repo:acme/widgets is:pr is:open", "repo:acme/widgets is:pr is:open draft:false review:none"]).toContain(url.searchParams.get("q"));
      }
    };
    await vi.advanceTimersByTimeAsync(interval);
    expectOnlyCurrentSearches();
    expect(saved()).toBe(t0);
    while (Date.now() + interval < until) await vi.advanceTimersByTimeAsync(interval);
    expectOnlyCurrentSearches();
    await vi.advanceTimersByTimeAsync(interval);
    expect(saved()).toBeGreaterThan(t0);
    expect(fetchMock).toHaveBeenCalled();
    service.controller.abort();
    await service.done;
  } finally { await harness.lifecycle.dispose(); }
});
