import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore } from "../api";
import { captureProject, restoreProject } from "../archive/storage";
import { archiveTaskSchema } from "../archive/contract";

it("selects v46 for decision marks and restores them without truncation", async () => {
  const source = createFakePluginHost({ pluginId: "work-board" });
  const target = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(source.bb), restored = createStore(target.bb);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example" });
  const body = "Decision content ".repeat(400);
  const comment = store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Example", body });
  expect(captureProject(source.bb, store, project.id).manifest.version).not.toBe(46);
  source.bb.storage.database().prepare("UPDATE comments SET decision=1 WHERE id=?").run(comment.id);
  const archive = captureProject(source.bb, store, project.id, { compactAgentComments: true });
  const parsedArchive = { manifest: archive.manifest, records: archive.records.map(record => archiveTaskSchema.parse(record)) };
  expect(archive.manifest.version).toBe(46);
  expect(archive.records[0]!.comments.find(c => c.id === comment.id)).toMatchObject({ decision: true, body });
  restoreProject(target.bb, restored, parsedArchive, new Map(), false);
  expect(restored.tasks.getComment(comment.id)).toMatchObject({ decision: true, body });
  target.bb.storage.database().prepare("UPDATE comments SET decision=0 WHERE id=?").run(comment.id);
  expect(() => restoreProject(target.bb, restored, parsedArchive, new Map(), false)).toThrow(/decision state/);
  restoreProject(target.bb, restored, parsedArchive, new Map(), true);
  expect(restored.tasks.getComment(comment.id)?.decision).toBe(true);
  await source.harness.dispose(); await target.harness.dispose();
});

it("rejects decisions in old archives and refuses overwriting a system comment", async () => {
  const source = createFakePluginHost({ pluginId: "work-board" });
  const target = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(source.bb), restored = createStore(target.bb);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example" });
  const comment = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "You", body: "Decision" });
  const older = captureProject(source.bb, store, project.id);
  const oldArchive = { manifest: older.manifest, records: older.records.map(r => archiveTaskSchema.parse(r)) };
  restoreProject(target.bb, restored, oldArchive, new Map(), false);
  expect(restored.tasks.getComment(comment.id)?.decision).toBeUndefined();
  source.bb.storage.database().prepare("UPDATE comments SET decision=1 WHERE id=?").run(comment.id);
  const newer = captureProject(source.bb, store, project.id);
  const archive = { manifest: newer.manifest, records: newer.records.map(r => archiveTaskSchema.parse(r)) };
  expect(() => restoreProject(target.bb, restored, { ...archive, manifest: { ...archive.manifest, version: 45 } }, new Map(), true)).toThrow(/v46/);
  target.bb.storage.database().prepare("UPDATE comments SET kind='system' WHERE id=?").run(comment.id);
  expect(() => restoreProject(target.bb, restored, archive, new Map(), false)).toThrow(/system/);
  expect(() => restoreProject(target.bb, restored, archive, new Map(), true)).toThrow(/system/);
  await source.harness.dispose(); await target.harness.dispose();
});

it("rejects marking local evidence as a decision even on overwrite", async () => {
  const source = createFakePluginHost({ pluginId: "work-board" });
  const target = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(source.bb), restored = createStore(target.bb);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example" });
  const comment = store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Reviewer", body: "Review", evidence: { kind: "review", head: "a".repeat(40), verdict: "approve", thread: "thr_reviewer" } });
  const original = captureProject(source.bb, store, project.id);
  restoreProject(target.bb, restored, { manifest: original.manifest, records: original.records.map(r => archiveTaskSchema.parse(r)) }, new Map(), false);
  source.bb.storage.database().prepare("UPDATE comments SET evidence=NULL,decision=1 WHERE id=?").run(comment.id);
  const changed = captureProject(source.bb, store, project.id);
  const archive = { manifest: changed.manifest, records: changed.records.map(r => archiveTaskSchema.parse(r)) };
  for (const overwrite of [false, true]) expect(() => restoreProject(target.bb, restored, archive, new Map(), overwrite)).toThrow(/evidence/);
  await source.harness.dispose(); await target.harness.dispose();
});

it("refuses an imported decision mark on local Definition of done proof", async () => {
  const source = createFakePluginHost({ pluginId: "work-board" });
  const target = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(source.bb), restored = createStore(target.bb);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example" });
  const proof = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Owner", body: "Proof" });
  const initial = captureProject(source.bb, store, project.id);
  restoreProject(target.bb, restored, { manifest: initial.manifest, records: initial.records.map(r => archiveTaskSchema.parse(r)) }, new Map(), false);
  const { createDod, readDod, setDodChecked } = await import("../dod/store");
  const db = target.bb.storage.database();
  db.transaction(() => createDod(db, restored.tasks, task.id, ["Check the result"], false, "You"))();
  setDodChecked(db, restored.tasks, task.id, readDod(db, task.id)!.items[0]!.id, true, proof.id, "You");
  source.bb.storage.database().prepare("UPDATE comments SET decision=1 WHERE id=?").run(proof.id);
  const changed = captureProject(source.bb, store, project.id);
  const archive = { manifest: changed.manifest, records: changed.records.map(r => archiveTaskSchema.parse(r)) };
  for (const overwrite of [false, true]) expect(() => restoreProject(target.bb, restored, archive, new Map(), overwrite)).toThrow(/proof/);
  await source.harness.dispose(); await target.harness.dispose();
});

it.each(["mark-before-check", "check-before-mark"])("round trips a marked proof comment when %s", async order => {
  const source = createFakePluginHost({ pluginId: "work-board" });
  const targets = [createFakePluginHost({ pluginId: "work-board" }), createFakePluginHost({ pluginId: "work-board" })];
  const store = createStore(source.bb), db = source.bb.storage.database();
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example" });
  const proof = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Owner", body: "Proof" });
  const { createDod, readDod, setDodChecked } = await import("../dod/store");
  db.transaction(() => createDod(db, store.tasks, task.id, ["Check the result"], false, "You"))();
  const mark = () => db.prepare("UPDATE comments SET decision=1 WHERE id=?").run(proof.id);
  const check = () => setDodChecked(db, store.tasks, task.id, readDod(db, task.id)!.items[0]!.id, true, proof.id, "You");
  if (order === "mark-before-check") { mark(); check(); } else { check(); mark(); }
  const capture = captureProject(source.bb, store, project.id);
  const archive = { manifest: capture.manifest, records: capture.records.map(r => archiveTaskSchema.parse(r)) };
  expect(archive.manifest.version).toBe(46);
  expect(() => restoreProject(source.bb, store, archive, new Map(), false)).not.toThrow();
  for (const [index, target] of targets.entries()) {
    const restored = createStore(target.bb);
    expect(() => restoreProject(target.bb, restored, archive, new Map(), index === 1)).not.toThrow();
    expect(restored.tasks.getComment(proof.id)?.decision).toBe(true);
    expect(readDod(target.bb.storage.database(), task.id)?.items[0]?.checked).toBe(true);
    await target.harness.dispose();
  }
  await source.harness.dispose();
});

it("round trips context packs and decision marks together in v46", async () => {
  const source = createFakePluginHost({ pluginId: "work-board" });
  const target = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(source.bb), restored = createStore(target.bb);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example" });
  const { createContextPackStore } = await import("../context-pack/store");
  const pack = { scope: ["plugins/example"], files: [], uiComponents: [], sources: [] };
  createContextPackStore(source.bb, store).save(task.id, pack, { kind: "person", name: "Owner", threadId: null });
  expect(captureProject(source.bb, store, project.id).manifest.version).toBe(45);
  const comment = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Owner", body: "Decision" });
  source.bb.storage.database().prepare("UPDATE comments SET decision=1 WHERE id=?").run(comment.id);
  const capture = captureProject(source.bb, store, project.id);
  const archive = { manifest: capture.manifest, records: capture.records.map(r => archiveTaskSchema.parse(r)) };
  expect(archive.manifest.version).toBe(46);
  restoreProject(target.bb, restored, archive, new Map(), false);
  expect(restored.tasks.getComment(comment.id)?.decision).toBe(true);
  expect(createContextPackStore(target.bb, restored).get(task.id)?.pack).toEqual(pack);
  await source.harness.dispose(); await target.harness.dispose();
});
