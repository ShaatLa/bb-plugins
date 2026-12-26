import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { createPlanStore } from "../plans/store";
import { BASELINE_VERSION } from "./baseline";
import { MIGRATIONS } from "./schema";

describe("a database written with the removed switches off", () => {
  it("opens, reads its Git config and behaves as with every switch on", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      const before = createStore(bb);
      const project = before.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
      before.tasks.updateProject(project.id, { planning: "optional" });
      const db = bb.storage.database();
      // As the previous release left it: the switch columns and mode rows off, and the stored Git config naming title discovery.
      db.prepare("UPDATE projects SET strict_planning='off', lead_idle_notices='off', archive_threads_on_close='off' WHERE id=?").run(project.id);
      const at = "2026-01-01T00:00:00.000Z";
      db.prepare("INSERT INTO pause_modes(project_id,mode,changed_at) VALUES (?,'off',?)").run(project.id, at);
      db.prepare("INSERT INTO queue_modes(project_id,mode,changed_at) VALUES (?,'off',?)").run(project.id, at);
      db.prepare("INSERT INTO git_sync_projects(project_id,payload) VALUES (?,?)").run(project.id, JSON.stringify({ enabled: false, repositories: ["example/service"], titleDiscovery: false }));
      // The migration that drops the stored title discovery has not run on that database yet.
      const dropsTitleDiscovery = MIGRATIONS.findIndex((migration) => typeof migration === "string" && migration.includes("$.titleDiscovery"));
      db.prepare("DELETE FROM schema_version WHERE version=?").run(BASELINE_VERSION + dropsTitleDiscovery + 1);

      const store = createStore(bb);
      registerTasksApi(bb, store);
      const read = async (key: string) => ((await harness.callRpc("config.get", { projectId: project.id, key })) as { values: Record<string, unknown> }).values[key];
      expect(await read("git.repositories")).toEqual(["example/service"]);
      expect(await read("git.enabled")).toBe(false);
      expect(await read("planFreeze")).toBe("on");
      expect(JSON.parse((db.prepare("SELECT payload FROM git_sync_projects WHERE project_id=?").get(project.id) as { payload: string }).payload)).not.toHaveProperty("titleDiscovery");

      const task = store.tasks.createTask({ projectId: project.id, title: "Planned work" });
      const plans = createPlanStore(db, store.tasks);
      const agent = { kind: "agent" as const, threadId: "thr_author", name: "agent (thr_author)" };
      const save = (baseVersion: number) => plans.save({ taskId: task.id, op: "replace", baseVersion, body: `# Plan\n\nStep ${baseVersion}.\n`, summary: "Plan", author: agent });
      save(0);
      plans.setState(task.id, "approved", { kind: "person", threadId: null, name: "Owner" });
      expect(() => save(1)).toThrow("is frozen");
    } finally {
      await harness.dispose();
    }
  });
});
