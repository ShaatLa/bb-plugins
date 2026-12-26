import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createStore, registerTasksApi } from "../api";
import { createGitSyncStore } from "../git-sync/store";
import { gitSyncConfigSchema } from "../shared/git-sync";

const setup = () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const data = createGitSyncStore(bb.storage.database());
  const set = (key: string, value: unknown, expected?: unknown) => harness.callRpc("config.set", { projectId: project.id, key, value, expected });
  return { harness, project, data, set, store };
};

it("keeps executor holder roles project-local and validates changes to that field", async () => {
  const { harness, project, set, store } = setup();
  const other = store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
  const key = "executorHolderRoles";
  const get = (projectId = project.id) => harness.callRpc("config.get", { projectId, key });
  try {
    expect(await get()).toMatchObject({ values: { [key]: [] } });
    expect(await set(key, [" Worker ", "worker", "build-specialist"])).toMatchObject({ value: ["build-specialist", "worker"] });
    await expect(set(key, ["bad role"])).rejects.toThrow();
    expect(await get()).toMatchObject({ values: { [key]: ["build-specialist", "worker"] } });
    expect(await get(other.id)).toMatchObject({ values: { [key]: [] } });
    expect(await set(key, null)).toMatchObject({ value: [] });
    expect(await get()).toMatchObject({ values: { [key]: [] } });
  } finally { await harness.dispose(); }
});

it("compares expected with the current value, keeping array order", async () => {
  const { harness, project, data, set } = setup();
  try {
    data.setConfig(project.id, gitSyncConfigSchema.parse({ requiredChecks: ["build", "test"] }));
    await expect(set("git.requiredChecks", ["lint"], ["test", "build"])).rejects.toThrow(/changed elsewhere/);
    await set("git.requiredChecks", ["lint"], ["build", "test"]);
    expect(data.config(project.id).requiredChecks).toEqual(["lint"]);
  } finally { await harness.dispose(); }
});

it("answers on for planFreeze and strictPlanning, by key and in the full list, and refuses to write them", async () => {
  const { harness, set, project } = setup();
  try {
    const get = async (key?: string) => (await harness.callRpc("config.get", { projectId: project.id, ...(key ? { key } : {}) }) as { values: Record<string, unknown> }).values;
    for (const key of ["planFreeze", "strictPlanning"]) {
      expect(await get(key)).toEqual({ [key]: "on" });
      for (const value of ["off", "on"]) await expect(set(key, value)).rejects.toThrow(`${key} is always on`);
    }
    expect(await get()).toMatchObject({ planFreeze: "on", strictPlanning: "on" });
  } finally { await harness.dispose(); }
});

it("no longer knows the removed switches", async () => {
  const { harness, set, project } = setup();
  try {
    const removed = ["queueMode", "autoPause", "leadIdleNotices", "archiveThreadsOnClose", "git.titleDiscovery", "notifyBlockerReports", "notifyQuestionReports", "notifyReadyReports"];
    const all = (await harness.callRpc("config.get", { projectId: project.id }) as { values: Record<string, unknown> }).values;
    for (const key of removed) {
      expect(all).not.toHaveProperty([key]);
      await expect(set(key, "off"), key).rejects.toThrow(`Unknown setting ${key}`);
      await expect(harness.callRpc("config.get", { projectId: project.id, key }), key).rejects.toThrow(`Unknown setting ${key}`);
    }
  } finally { await harness.dispose(); }
});

it("reads and writes deployment base branches as one project setting", async () => {
  const { harness, project, data, set } = setup();
  const key = "git.postMergeBranches";
  const get = () => harness.callRpc("config.get", { projectId: project.id, key });
  try {
    expect(await get()).toMatchObject({ values: { [key]: null } });
    expect(await set(key, "main, release/stable")).toMatchObject({ value: ["main", "release/stable"] });
    await expect(set(key, ["main", "main"])).rejects.toThrow("Duplicate names");
    expect(await get()).toMatchObject({ values: { [key]: ["main", "release/stable"] } });
    expect(data.config(project.id).postMergeWorkflows).toEqual([]);
    expect(await set(key, [])).toMatchObject({ value: [] });
  } finally { await harness.dispose(); }
});

it("reads and writes the agent comment limit as one project setting", async () => {
  const { harness, project, set, store } = setup();
  const other = store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
  const key = "maxAgentCommentKb";
  const get = (projectId = project.id) => harness.callRpc("config.get", { projectId, key });
  try {
    expect(await get()).toEqual({ projectId: project.id, values: { [key]: 8 } });
    expect(await set(key, 2)).toMatchObject({ value: 2 });
    expect(await set(key, "1024")).toMatchObject({ value: 1024 });
    for (const bad of [0, 1025, 1.5, true, "", " ", null]) await expect(set(key, bad)).rejects.toThrow();
    expect(await get()).toMatchObject({ values: { [key]: 1024 } });
    expect(await get(other.id)).toMatchObject({ values: { [key]: 8 } });
  } finally { await harness.dispose(); }
});
