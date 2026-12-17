import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtures } from "../schedule/fixture";
import { autoDispatchEnabled, autoDispatchSetting } from "./auto-settings";
import { autoFixture, resetAuto, restoreAuto } from "./auto-fixture";

beforeEach(() => resetAuto());
afterEach(async () => { restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("the queueAutoDispatch setting", () => {
  it("is off for an existing and a new project, read and written one key at a time through the RPC and the CLI", async () => {
    const f = autoFixture();
    const fresh = f.store.tasks.createProject({ name: "Fresh", prefix: "FRS", color: "red" });
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(false);
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "queueAutoDispatch" })).toEqual({ projectId: f.tracker.id, values: { queueAutoDispatch: false } });
    expect(await f.call("config.get", { projectId: fresh.id, key: "queueAutoDispatch" })).toEqual({ projectId: fresh.id, values: { queueAutoDispatch: false } });
    // It is part of the whole-object read too, and writing it returns only the changed value.
    expect((await f.call("config.get", { projectId: f.tracker.id })).values.queueAutoDispatch).toBe(false);
    expect(await f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value: true })).toEqual({ projectId: f.tracker.id, key: "queueAutoDispatch", value: true });
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(true);
    // Another tracker is untouched.
    expect(autoDispatchSetting(f.db, fresh.id)).toBe(false);
    const cli = await f.harness.runCli(["config", "get", "queueAutoDispatch", "--project", f.tracker.prefix, "--json"]);
    expect(JSON.parse(cli.stdout)).toEqual({ projectId: f.tracker.id, values: { queueAutoDispatch: true } });
    const set = await f.harness.runCli(["config", "set", "queueAutoDispatch", "false", "--project", f.tracker.prefix, "--json"]);
    expect(JSON.parse(set.stdout)).toEqual({ projectId: f.tracker.id, key: "queueAutoDispatch", value: false });
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(false);
  });

  it("accepts only a boolean for a known tracker, and no confirmation, grant or owner claim is involved", async () => {
    const f = autoFixture();
    for (const value of ["yes", "true", 1, 0, null, [], {}]) await expect(f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value })).rejects.toThrow(/must be true or false/);
    await expect(f.call("config.set", { projectId: "no-such-project", key: "queueAutoDispatch", value: true })).rejects.toThrow(/Project not found/);
    await expect(f.call("config.get", { projectId: "no-such-project", key: "queueAutoDispatch" })).rejects.toThrow(/Project not found/);
    await expect(f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value: true, authorization: "x" })).rejects.toThrow();
    await expect(f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value: true, expected: 1 })).rejects.toThrow(/does not accept expected/);
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(false);
    // A plugin peer and the manager's session both use the same single-key path.
    expect(await f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value: true }, { kind: "plugin", pluginId: "other-plugin" })).toMatchObject({ value: true });
  });

  it("is not a field of updateProject, and is not written by any other setting", async () => {
    const f = autoFixture();
    await f.call("updateProject", { projectId: f.tracker.id, patch: { queueAutoDispatch: true } }).catch(() => undefined);
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(false);
    await f.call("config.set", { projectId: f.tracker.id, key: "staleIdleMinutes", value: "off" });
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(false);
  });

  it("needs the queue on as well, and turning it off leaves the manual queue, its commands and Start as they are", async () => {
    const f = autoFixture();
    f.auto(true);
    expect(autoDispatchEnabled(f.db, f.tracker.id)).toBe(true);
    await f.call("updateQueueMode", { projectId: f.tracker.id, mode: "off" });
    expect(autoDispatchEnabled(f.db, f.tracker.id)).toBe(false);
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(true);
    await f.call("updateQueueMode", { projectId: f.tracker.id, mode: "on" });
    f.auto(false);
    const a = f.card("A", "todo");
    await f.addLead(a, "thr_lead_a");
    // The manual Start still works with the switch off.
    expect((await f.call("startNow", { taskId: a.id, launch: { kind: "thread" }, actor: "thr_manager" })).queueStart.state).toBe("sent");
  });
});
