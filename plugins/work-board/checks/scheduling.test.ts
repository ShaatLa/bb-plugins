import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receiptPolling } from "../steer";
import { checksTuning } from "./service";
import { cleanTempDirs, createRepo, executable, MANAGER, setup, type Fixture } from "./fixtures";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 }); // real git and shell processes: a loaded machine needs more than the default

const fixtures: Fixture[] = [];
const make = async (fields: Record<string, unknown> = {}) => {
  const f = await setup(); fixtures.push(f); f.standard(); await f.enable(fields); return f;
};
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; checksTuning.lateSearchMs = 0; checksTuning.killGraceMs = 200; });
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); cleanTempDirs(); });
const ticks = (f: Fixture) => f.db.prepare<[string], { tick: string; executed: number; delivered: number; suppressed: number; refresh_failed: number; script_failed: number; delivery_failed: number }>("SELECT * FROM checks_ticks WHERE tracker_id=? ORDER BY at").all(f.tracker.id);
const idle = (key: string) => `ACTION no-active-thread ${key}: no active session for 5 min`;

describe("scheduling", () => {
  it("runs once per interval and coalesces missed intervals into one tick", async () => {
    const f = await make({ intervalMinutes: 5 });
    await f.service.runDue();
    await f.service.runDue();
    expect(f.runs()).toBe(1);
    expect(f.state().nextRun).toBeGreaterThan(Date.now() + 4 * 60_000);
    f.db.prepare("UPDATE checks_state SET value = json_set(value, '$.nextRun', ?)").run(Date.now() - 6 * 5 * 60_000);
    await f.service.runDue();
    await f.service.runDue();
    expect(f.runs()).toBe(2);
    expect(ticks(f)).toHaveLength(2);
  });

  it("recovers due ticks through the watchdog service when the cron dispatcher stalls", async () => {
    const f = await make();
    const { controller, done } = (f.harness as unknown as { runService(name: string): { controller: AbortController; done: Promise<void> } }).runService("checks-due");
    await f.started();
    controller.abort();
    await done;
    expect(f.runs()).toBe(1);
  });

  it("runs the configured repository with or without a project remote, and falls back after clearing", async () => {
    const f = await make();
    const repo = createRepo();
    repo.commit({ "checks/run.sh": executable("echo override") });
    const remote = "https://example.com/owner/process.git";
    const index = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    vi.stubEnv("GIT_CONFIG_COUNT", String(index + 1));
    vi.stubEnv('GIT_CONFIG_KEY_' + index, 'url.' + repo.url + '.insteadOf');
    vi.stubEnv('GIT_CONFIG_VALUE_' + index, remote);
    try {
      f.service.setField(f.tracker.id, "remote", remote);
      const run = () => f.service.manualRun(f.tracker.id);
      await expect(run()).resolves.toMatchObject({ exitCode: 0, output: "override\n" });
      f.control.projectFail = true;
      const failed = await run();
      expect(failed.exitCode).toBe(2);
      expect(failed.output).toContain("Could not read the bb project repository settings");
      f.control.projectFail = false;
      f.control.remote = null;
      await expect(run()).resolves.toMatchObject({ exitCode: 0, output: "override\n" });
      f.control.remote = f.repo.url;
      f.service.setField(f.tracker.id, "remote", null);
      f.output("project", 0);
      await expect(run()).resolves.toMatchObject({ exitCode: 0, output: "project\n" });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["single", "patch"])("reschedules every %s save and resets backoff only for a changed source", async (mode) => {
    const f = await make();
    const url = "https://example.com/owner/process.git";
    const scp = "git@example.com:owner/process.git";
    for (const [key, value, reset] of [
      ["remote", url, true], ["remote", scp, true], ["remote", scp, false], ["script", "checks/other.sh", false],
      ["remote", null, true], ["branch", "main", false], ["branch", "next", true],
    ] as const) {
      f.db.prepare("UPDATE checks_state SET value = json_set(value, '$.nextRun', 1, '$.refreshFailures', 3, '$.refreshRetryAt', 42)").run();
      const before = Date.now();
      if (mode === "single") f.service.setField(f.tracker.id, key, value);
      else f.service.setFields(f.tracker.id, { branch: "main", [key]: value });
      const state = f.state();
      expect(state.nextRun).toBeGreaterThanOrEqual(before);
      expect(state.nextRun).toBeLessThanOrEqual(Date.now());
      expect(state.refreshFailures).toBe(reset ? 0 : 3);
      expect(state.refreshRetryAt).toBe(reset ? undefined : 42);
    }
  });

  it("serializes ticks and manual runs per project", async () => {
    const f = await make();
    const go = `${f.io}/go`;
    f.script(`echo run >> "${f.io}/runs.log"; while [ ! -e "${go}" ]; do sleep 0.1; done`);
    const first = f.tick();
    await f.started();
    await f.tick(); // coalesced into the active run
    await expect(f.service.manualRun(f.tracker.id)).rejects.toThrow(/already running/);
    expect(f.runs()).toBe(1);
    const state = f.state();
    f.service.setField(f.tracker.id, "remote", "https://example.com/owner/process.git");
    expect(f.state()).toEqual(state);
    f.service.setFields(f.tracker.id, { remote: null });
    expect(f.state()).toEqual(state);
    writeFileSync(go, "");
    await first;
    expect(ticks(f)).toHaveLength(1);
  });

  it("doubles the refresh backoff up to an hour and resets it after a successful refresh", async () => {
    const f = await make({ intervalMinutes: 10 });
    f.control.remote = "file:///nonexistent/example";
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      await f.tick();
      delays.push(Math.round((f.state().refreshRetryAt - Date.now()) / 60_000));
      f.db.prepare("UPDATE checks_state SET value = json_set(value, '$.refreshRetryAt', ?)").run(Date.now() - 1);
    }
    expect(delays).toEqual([10, 20, 40, 60, 60, 60]);
    // A backoff in force delays the next run, not the tick.
    await f.tick();
    f.db.prepare("UPDATE checks_state SET value = json_set(value, '$.refreshRetryAt', ?)").run(Date.now() + 3_600_000);
    const before = ticks(f).length;
    await f.tick();
    expect(ticks(f)).toHaveLength(before + 1);
    expect(ticks(f).at(-1)!.executed).toBe(0);
    f.control.remote = f.repo.url;
    f.db.prepare("UPDATE checks_state SET value = json_set(value, '$.refreshRetryAt', ?)").run(Date.now() - 1);
    await f.tick();
    expect(f.runs()).toBe(1);
    expect(f.state()).toMatchObject({ refreshFailures: 0 });
    expect(f.state().refreshRetryAt).toBeUndefined();
  });



  it("records a timeout and an output over 1 MB as exit-2 script failures", async () => {
    const f = await make({ timeoutSeconds: 1 });
    f.script("sleep 30");
    await f.tick();
    expect(f.state()).toMatchObject({ exitCode: 2, failureStage: "script", error: expect.stringContaining("timed out") });
    f.db.prepare("UPDATE checks_state SET value = json_set(value, '$.lastFailure', json('null'))").run();
    f.configure({ timeoutSeconds: 120 }); // only the first step is about the timeout; a loaded machine needs time to write 1.5 MB
    f.script("head -c 1500000 /dev/zero | tr '\\0' a");
    await f.tick(); // the first failure is delivered; a different failure notifies again
    expect(f.state()).toMatchObject({ exitCode: 2, failureStage: "script", error: expect.stringContaining("exceeds 1 MB") });
    expect(ticks(f).map((t) => t.script_failed)).toEqual([1, 1]);
  });

  it("cancels the running script on shutdown", async () => {
    const f = await make();
    f.script(`echo $$ > "${f.io}/pid"; sleep 30`);
    const running = f.tick().catch((error) => error);
    // Under load the checkout refresh can take seconds: wait until the script has started instead of a fixed delay.
    const { readFileSync } = await import("node:fs");
    await vi.waitFor(() => expect(readFileSync(`${f.io}/pid`, "utf8").trim()).not.toBe(""), { timeout: 60_000, interval: 50 });
    await f.dispose();
    expect(String(await running)).toMatch(/abort|shutdown|Error/i);
    const pid = Number(readFileSync(`${f.io}/pid`, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000, interval: 50 });
  });
});

describe("stats and status", () => {
  it("counts a failed refresh as a check with a result, and a backing-off tick as scheduled but not executed", async () => {
    const f = await make();
    f.control.remote = "file:///nonexistent/example";
    await f.tick();
    await f.tick(); // under backoff
    expect(ticks(f).map((t) => [t.executed, t.refresh_failed])).toEqual([[1, 1], [0, 0]]);
    expect(f.service.stats(f.tracker.id, 1)).toMatchObject({ ticks: 2, executed: 1, refreshFailures: 1, scriptFailures: 0 });
  });


  it("counts an item once per fingerprint per tick, and new items only when first seen in the window", async () => {
    const f = await make();
    f.output(`${idle("EXA-1")}\n${idle("EXA-1")}\nANSWER EXA-1 owner: yes`, 1);
    await f.tick();
    expect(f.service.stats(f.tracker.id, 1)).toMatchObject({ repeats: 0, newItems: { "ACTION no-active-thread": 1, ANSWER: 1 } });
    f.output(`${idle("EXA-1")}\nANSWER EXA-1 owner: yes`, 1);
    await f.tick();
    expect(f.service.stats(f.tracker.id, 1)).toMatchObject({ repeats: 2, newItems: { "ACTION no-active-thread": 1, ANSWER: 1 } });
    f.db.prepare("UPDATE checks_items SET first_at = ?").run(Date.now() - 5 * 86_400_000);
    expect(f.service.stats(f.tracker.id, 1).newItems).toEqual({});
    expect(f.service.stats(f.tracker.id, 7).newItems).toEqual({ "ACTION no-active-thread": 1, ANSWER: 1 });
  });


  it("publishes background tick changes on the settings channel only, and explicit commands on projects:changed", async () => {
    const f = await make();
    f.output("FAILED check: EXA-1 script crashed", 2);
    const count = (channel: string) => f.harness.realtimeSignals.filter((signal: { channel: string }) => signal.channel === channel).length;
    f.harness.realtimeSignals.length = 0;
    await f.tick();
    expect(count("settings:changed")).toBe(1);
    expect(count("projects:changed")).toBe(0);
    expect(f.harness.realtimeSignals.find((signal: { channel: string }) => signal.channel === "settings:changed")?.payload).toEqual({ projectId: f.tracker.id });
    // An admission refusal (state recorded for another bb project) is a background outcome too.
    f.db.prepare("UPDATE checks_state SET value = json_set(value, '$.bbProjectId', 'proj_other')").run();
    f.harness.realtimeSignals.length = 0;
    await f.tick();
    expect(f.state().error).toMatch(/State belongs to/);
    expect(count("settings:changed")).toBe(1);
    expect(count("projects:changed")).toBe(0);
    // Explicit changes keep the wide channel: config set, the UI's enabled switch, reset (retry: its own tests).
    const explicit = async (action: () => Promise<unknown>) => {
      f.harness.realtimeSignals.length = 0;
      await action();
      return [count("projects:changed"), count("settings:changed")];
    };
    expect(await explicit(() => f.harness.callRpc("config.set", { projectId: f.tracker.id, key: "checks.intervalMinutes", value: 30 }))).toEqual([1, 0]);
    expect(await explicit(() => f.harness.callRpc("updateChecksEnabled", { projectId: f.tracker.id, enabled: false }))).toEqual([1, 0]);
    expect(await explicit(() => f.harness.callRpc("resetChecksState", { projectId: f.tracker.id }))).toEqual([1, 0]);
  });

});
