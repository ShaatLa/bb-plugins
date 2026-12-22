import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createStore, registerHandlers } from "../api";
import { initializeTasksSchema } from "../db/schema";
import { counts, diffPacks, isOutside, validatePack } from "./contract";
import { captureProject } from "../archive/storage";
const pack = { scope: ["plugins/a"], files: [{ path: "plugins/a/index.ts", mode: "change" as const, contracts: [{ name: "run", consumers: [{ path: "plugins/a/use.ts", line: 4 }, { path: "plugins/ab/use.ts", line: 7 }] }] }], uiComponents: ["Card"], sources: ["index.ts"] };
it("validates paths, duplicates, secrets and byte limits", () => {
  expect(validatePack(pack)).toEqual(pack);
  expect(() => validatePack({ ...pack, scope: ["../bad"] })).toThrow();
  expect(() => validatePack({ ...pack, files: [...pack.files, pack.files[0]] })).toThrow();
  expect(() => validatePack({ ...pack, sources: ["-----BEGIN PRIVATE KEY-----"] })).toThrow(/private key/i);
  expect(() => validatePack({ ...pack, sources: ["é".repeat(33000)] })).toThrow(/64 KiB/);
});
it("derives boundary-aware counts and version changes", () => {
  expect(counts(pack)).toEqual({ files: 1, contracts: 1, consumers: 2, outsideConsumers: 1 });
  expect(isOutside({ ...pack, scope: [] }, "plugins/a/use.ts")).toBe(true);
  expect(isOutside({ ...pack, scope: [] }, "plugins/a/index.ts")).toBe(false);
  expect(diffPacks(null, pack)).toBeNull();
  expect(diffPacks(pack, { ...pack, scope: [] })?.changed).toBe(1);
});
it("saves immutable versions and captures them without a plan", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    initializeTasksSchema(bb.storage.database());
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
    const api = registerHandlers(bb, store);
    const author = { kind: "agent" as const, threadId: "thr_example", name: "Agent" };
    expect(await api.getContextPack({ taskId: task.id })).toEqual({ contextPack: null });
    expect((await api.saveContextPack({ taskId: task.id, pack, author })).contextPack.version).toBe(1);
    expect((await api.saveContextPack({ taskId: task.id, pack: { ...pack, scope: [] }, author })).contextPack.version).toBe(2);
    expect((await api.getContextPack({ taskId: task.id, version: 1 })).contextPack?.pack).toEqual(pack);
    const listed = (await api.listContextPacks({ taskId: task.id })).versions;
    expect(listed[0]).toMatchObject({ version: 1, counts: { files: 1, contracts: 1, consumers: 2, outsideConsumers: 1 } });
    expect(listed[0]).not.toHaveProperty("pack");
    const capture = captureProject(bb, store, project.id);
    expect(capture.manifest.version).toBe(45);
    expect(capture.records[0]?.contextPacks).toHaveLength(2);
  } finally { await harness.dispose(); }
});
it("refuses an oversized whole record atomically even without a plan", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    initializeTasksSchema(bb.storage.database());
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
    const db = bb.storage.database();
    const author = { kind: "agent" as const, threadId: "thr_example", name: "Agent" };
    const large = { ...pack, sources: ["x".repeat(65000)] };
    const insert = db.prepare("INSERT INTO task_context_pack_versions(task_id,version,created_at,author,payload) VALUES(?,?,?,?,?)");
    const at = "2026-01-01T00:00:00.000Z";
    for (let version = 1; version <= 127; version++) insert.run(task.id, version, at, JSON.stringify(author), JSON.stringify(large));
    const api = registerHandlers(bb, store);
    expect(() => api.saveContextPack({ taskId: task.id, pack: large, author })).toThrow(/8 MiB/);
    expect((await api.listContextPacks({ taskId: task.id })).versions).toHaveLength(127);
  } finally { await harness.dispose(); }
});
it("rejects a plan note that would make a pack card unexportable", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    initializeTasksSchema(bb.storage.database());
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    store.tasks.updateProject(project.id, { planning: "optional" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
    const { createPlanStore } = await import("../plans/store");
    const { createPlanNoteStore } = await import("../plans/notes");
    const plans = createPlanStore(bb.storage.database(), store.tasks);
    const author = { kind: "person" as const, threadId: null, name: "Owner" };
    plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan", summary: "First", author });
    const db = bb.storage.database();
    const large = { ...pack, sources: ["x".repeat(65000)] };
    const insert = db.prepare("INSERT INTO task_context_pack_versions(task_id,version,created_at,author,payload) VALUES(?,?,?,?,?)");
    for (let version = 1; version <= 127; version++) insert.run(task.id, version, "2026-01-01T00:00:00.000Z", JSON.stringify(author), JSON.stringify(large));
    const record = captureProject(bb, store, project.id).records[0]!;
    const baseBytes = Buffer.byteLength(JSON.stringify(record, null, 2)) + 1;
    db.prepare("UPDATE tasks SET description=? WHERE id=?").run("q".repeat(8 * 1024 * 1024 - baseBytes - 2000), task.id);
    const notes = createPlanNoteStore(db, store.tasks, plans.head);
    expect(() => notes.create({ taskId: task.id, kind: "general", body: "z".repeat(4000), authorName: "Owner" })).toThrow(/8 MiB/);
    expect(notes.capture(task.id)).toHaveLength(0);
  } finally { await harness.dispose(); }
});
it("rejects PR link writes that exceed a pack card archive budget", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    initializeTasksSchema(bb.storage.database());
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
    const db = bb.storage.database();
    const author = { kind: "person", threadId: null, name: "Owner" };
    const large = { ...pack, sources: ["x".repeat(65000)] };
    const insert = db.prepare("INSERT INTO task_context_pack_versions(task_id,version,created_at,author,payload) VALUES(?,?,?,?,?)");
    for (let version = 1; version <= 127; version++) insert.run(task.id, version, "2026-01-01T00:00:00.000Z", JSON.stringify(author), JSON.stringify(large));
    const record = captureProject(bb, store, project.id).records[0]!;
    const baseBytes = Buffer.byteLength(JSON.stringify(record, null, 2)) + 1;
    db.prepare("UPDATE tasks SET description=? WHERE id=?").run("q".repeat(8 * 1024 * 1024 - baseBytes - 100), task.id);
    const { createGitSyncStore } = await import("../git-sync/store");
    const { prLinkSchema } = await import("../shared/git-sync");
    const at = "2026-01-01T00:00:00.000Z";
    const link = prLinkSchema.parse({ taskId: task.id, repository: "owner/repo", number: 1, url: "https://github.com/owner/repo/pull/1", source: "manual", confirmed: true, createdAt: at, updatedAt: at });
    expect(() => createGitSyncStore(db).saveLink(link)).toThrow(/8 MiB/);
    expect(createGitSyncStore(db).links(task.id)).toHaveLength(0);
  } finally { await harness.dispose(); }
});
