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

it("compares expected with the effective value config.get returns, so an absent overlapEnabled is its boolean", async () => {
  const { harness, project, data, set } = setup();
  try {
    data.setConfig(project.id, gitSyncConfigSchema.parse({ overlapRules: [{ pattern: "docs/**", match: "changed" }] }));
    expect(data.config(project.id).overlapEnabled).toBeUndefined();
    await expect(set("git.overlapEnabled", false, null)).rejects.toThrow(/changed elsewhere/);
    await expect(set("git.overlapEnabled", false, false)).rejects.toThrow(/changed elsewhere/);
    expect(data.config(project.id).overlapEnabled).toBeUndefined();
    expect(await set("git.overlapEnabled", false, true)).toMatchObject({ value: false });
    expect(data.config(project.id).overlapEnabled).toBe(false);
  } finally { await harness.dispose(); }
});

it("compares expected structurally: object key order is ignored, array order is kept", async () => {
  const { harness, project, data, set } = setup();
  try {
    const rules = [{ pattern: "docs/**", match: "changed" as const }, { pattern: "src/**", match: "added" as const }];
    data.setConfig(project.id, gitSyncConfigSchema.parse({ overlapRules: rules }));
    await expect(set("git.overlapRules", [rules[0]], [rules[1], rules[0]])).rejects.toThrow(/changed elsewhere/);
    const reversed = rules.map(({ pattern, match }) => ({ match, pattern }));
    await set("git.overlapRules", [{ ...rules[0], match: "added" }, rules[1]], reversed);
    expect(data.config(project.id).overlapRules).toEqual([{ pattern: "docs/**", match: "added" }, rules[1]]);
  } finally { await harness.dispose(); }
});

it("lets an agent turn strictPlanning on and refuses turning it off without an authorization", async () => {
  const { harness, set, store, project } = setup();
  try {
    expect(await set("strictPlanning", "on")).toMatchObject({ value: "on" });
    expect(store.tasks.getProject(project.id)?.strictPlanning).toBe("on");
    await expect(set("strictPlanning", "off")).rejects.toThrow("strict planning is turned off by the project manager or the owner");
    await expect(set("strictPlanning", "maybe")).rejects.toThrow();
    expect(store.tasks.getProject(project.id)?.strictPlanning).toBe("on");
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
