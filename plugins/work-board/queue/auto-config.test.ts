import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureProject } from "../archive/storage";
import { MIGRATIONS, initializeTasksSchema } from "../db/schema";
import { fixtures } from "../schedule/fixture";
import { autoDispatchEnabled, autoDispatchSetting, queueDispatchMode } from "./auto-settings";
import { autoFixture, resetAuto, restoreAuto } from "./auto-fixture";
import { onQueueChanged } from "./store";

beforeEach(() => resetAuto());
afterEach(async () => { restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("the queueDispatchMode setting and queueAutoDispatch compatibility", () => {
  it("keeps per-type report delivery independent of both queue dispatch keys", async () => {
    const f = autoFixture();
    await f.call("config.set", { projectId: f.tracker.id, key: "reportDeliveryModes.ready", value: "steer" });
    await f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: "auto" });
    expect((await f.call("config.get", { projectId: f.tracker.id })).values).toMatchObject({ queueDispatchMode: "auto", queueAutoDispatch: true, reportDeliveryModes: { ready: "steer" } });
    await f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value: false });
    await f.call("config.set", { projectId: f.tracker.id, key: "reportDeliveryModes.question", value: "steer" });
    expect((await f.call("config.get", { projectId: f.tracker.id })).values).toMatchObject({ queueDispatchMode: "remind", queueAutoDispatch: false, reportDeliveryModes: { ready: "steer", question: "steer" } });
    await expect(f.call("config.set", { projectId: f.tracker.id, key: "reportDeliveryMode", value: "queue" })).rejects.toThrow(/retired.*reportDeliveryModes/);
  });

  it("defaults to remind, reads and writes one key at a time via RPC and CLI, and enforces strict validation", async () => {
    const f = autoFixture();
    const fresh = f.store.tasks.createProject({ name: "Fresh", prefix: "FRS", color: "red" });
    expect(queueDispatchMode(f.db, f.tracker.id)).toBe("remind");
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(false);
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "queueDispatchMode" })).toEqual({ projectId: f.tracker.id, values: { queueDispatchMode: "remind" } });
    expect(await f.call("config.get", { projectId: fresh.id, key: "queueDispatchMode" })).toEqual({ projectId: fresh.id, values: { queueDispatchMode: "remind" } });
    expect((await f.call("config.get", { projectId: f.tracker.id })).values).toMatchObject({ queueDispatchMode: "remind", queueAutoDispatch: false });

    expect(await f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: "auto" })).toEqual({ projectId: f.tracker.id, key: "queueDispatchMode", value: "auto" });
    expect(queueDispatchMode(f.db, f.tracker.id)).toBe("auto");
    expect(autoDispatchSetting(f.db, f.tracker.id)).toBe(true);
    expect(queueDispatchMode(f.db, fresh.id)).toBe("remind");

    for (const bad of ["pause", "on", "off", true, false, 1, null, [], {}]) {
      await expect(f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: bad })).rejects.toThrow(/must be remind or auto/);
    }
    await expect(f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: "remind", authorization: "x" })).rejects.toThrow();
    await expect(f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: "remind", expected: 1 })).rejects.toThrow(/does not accept expected/);

    const cliGet = await f.harness.runCli(["config", "get", "queueDispatchMode", "--project", f.tracker.prefix, "--json"]);
    expect(JSON.parse(cliGet.stdout)).toEqual({ projectId: f.tracker.id, values: { queueDispatchMode: "auto" } });
    const cliSet = await f.harness.runCli(["config", "set", "queueDispatchMode", "remind", "--project", f.tracker.prefix, "--json"]);
    expect(JSON.parse(cliSet.stdout)).toEqual({ projectId: f.tracker.id, key: "queueDispatchMode", value: "remind" });
    expect(queueDispatchMode(f.db, f.tracker.id)).toBe("remind");
  });

  it("keeps bidirectional compatibility with queueAutoDispatch across RPC, CLI, full reads and queueMode", async () => {
    const f = autoFixture();
    const fresh = f.store.tasks.createProject({ name: "Fresh", prefix: "FRS", color: "red" });
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "queueAutoDispatch" })).toEqual({ projectId: f.tracker.id, values: { queueAutoDispatch: false } });
    // Legacy boolean write updates canonical mode.
    expect(await f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value: true })).toEqual({ projectId: f.tracker.id, key: "queueAutoDispatch", value: true });
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "queueDispatchMode" })).toEqual({ projectId: f.tracker.id, values: { queueDispatchMode: "auto" } });
    expect(autoDispatchSetting(f.db, fresh.id)).toBe(false);

    // Canonical mode write updates legacy alias, regardless of queueMode.
    await f.call("updateQueueMode", { projectId: f.tracker.id, mode: "off" });
    expect(autoDispatchEnabled(f.db, f.tracker.id)).toBe(false);
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "queueAutoDispatch" })).toEqual({ projectId: f.tracker.id, values: { queueAutoDispatch: true } });
    await f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: "remind" });
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "queueAutoDispatch" })).toEqual({ projectId: f.tracker.id, values: { queueAutoDispatch: false } });

    const cliSet = await f.harness.runCli(["config", "set", "queueAutoDispatch", "true", "--project", f.tracker.prefix, "--json"]);
    expect(JSON.parse(cliSet.stdout)).toEqual({ projectId: f.tracker.id, key: "queueAutoDispatch", value: true });
    expect((await f.call("config.get", { projectId: f.tracker.id })).values).toMatchObject({ queueDispatchMode: "auto", queueAutoDispatch: true });

    for (const value of ["yes", "true", 1, 0, null, [], {}]) {
      await expect(f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value })).rejects.toThrow(/must be true or false/);
    }
    await expect(f.call("config.set", { projectId: "no-such-project", key: "queueAutoDispatch", value: true })).rejects.toThrow(/Project not found/);
    await expect(f.call("config.get", { projectId: "no-such-project", key: "queueDispatchMode" })).rejects.toThrow(/Project not found/);
    expect(await f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: "auto" }, { kind: "plugin", pluginId: "other-plugin" })).toMatchObject({ value: "auto" });
  });

  it("migrates queue_auto_dispatch enabled=1 to auto and enabled=0 to remind", () => {
    const f = autoFixture();
    const p1 = f.tracker.id;
    const p2 = f.store.tasks.createProject({ name: "Two", prefix: "TWO", color: "green" }).id;
    const p3 = f.store.tasks.createProject({ name: "Three", prefix: "THR", color: "blue" }).id;
    // Simulate pre-migration state where queue_auto_dispatch holds enabled=1 and enabled=0 rows.
    const modeVersion = MIGRATIONS.findIndex((migration) => typeof migration === "string" && migration.includes("CREATE TABLE queue_dispatch_modes")) + 1;
    expect(modeVersion).toBeGreaterThan(0);
    f.db.prepare("DELETE FROM schema_version WHERE version=?").run(modeVersion);
    f.db.exec("DROP TABLE queue_dispatch_modes; ALTER TABLE scheduled_starts DROP COLUMN origin; ALTER TABLE scheduled_starts DROP COLUMN retry_after; ALTER TABLE scheduled_starts DROP COLUMN auto_attach_blocked;");
    f.db.prepare("INSERT INTO queue_auto_dispatch(project_id, enabled, changed_at) VALUES (?,1,'2026-12-20T00:00:00.000Z'), (?,0,'2026-12-20T00:00:00.000Z')").run(p1, p2);
    initializeTasksSchema(f.db);
    expect(queueDispatchMode(f.db, p1)).toBe("auto");
    expect(queueDispatchMode(f.db, p2)).toBe("remind");
    expect(queueDispatchMode(f.db, p3)).toBe("remind");
  });

  it("is not patched by updateProject, is excluded from archive export, and notifies queue listeners on writes to either key", async () => {
    const f = autoFixture();
    await f.call("updateProject", { projectId: f.tracker.id, patch: { queueDispatchMode: "auto", queueAutoDispatch: true } }).catch(() => undefined);
    expect(queueDispatchMode(f.db, f.tracker.id)).toBe("remind");

    await new Promise((resolve) => setTimeout(resolve, 10));
    const notified: string[] = [];
    const stop = onQueueChanged((projectId) => {
      if (projectId === f.tracker.id) notified.push(projectId);
    });
    try {
      await f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: "auto" });
      await vi.waitFor(() => expect(notified).toHaveLength(1));
      await f.call("config.set", { projectId: f.tracker.id, key: "queueAutoDispatch", value: false });
      await vi.waitFor(() => expect(notified).toHaveLength(2));
    } finally {
      stop();
    }

    const captured = captureProject(f.bb, f.store, f.tracker.id);
    expect(JSON.stringify(captured.manifest)).not.toMatch(/queueDispatchMode|queueAutoDispatch/);
  });

  it("needs the queue on as well, and remind mode leaves the manual queue, its commands and Start as they are", async () => {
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
    expect((await f.call("startNow", { taskId: a.id, launch: { kind: "thread" }, actor: "thr_manager" })).queueStart.state).toBe("sent");
  });
});
