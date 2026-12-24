import { createUlid } from "../db/store";
import { changeDod, createDod, readDod, setDodChecked } from "../dod/store";
import { oldChange, oldMark } from "../dod/old-notes.fixtures";
import { dodService } from "../dod/service";
import { consumeGrant, issueGrant } from "../session-roles/grants";
import { getWorkflowPolicy, planningStatusOf, workflowPolicySchema } from "../shared/workflow-policy";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHarness,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import {
  readAttachmentContent,
  registerAttachments,
  saveAttachmentFromBytes,
} from "../attachments";
import { exportProject, importProject, readProjectArchive } from ".";
import { ANSWERED_WITHDRAWAL_ARCHIVE_VERSION, jsonText } from "./contract";
import { pageTask, partPath, TASK_MAX_BYTES } from "./paging";
import { legacyBoard, scheduleHistory } from "../db/legacy-schedule-fixture";
import { restoreProject } from "./storage";
import { DEFAULT_TASK_STATUSES, type TaskStatusDefinition } from "../shared/statuses";
import { createStructuredStore } from "../structured/store";
import { checkFlow } from "../shared/check-flow";
import { createPlanStore } from "../plans/store";
import { createPlanNoteStore } from "../plans/notes";
import { createRecapNoteStore } from "../plans/recap-notes";
import { seedRecap, seedRecapNotes, seedRecapRead } from "./recap-seed";
import { createGitSyncStore } from "../git-sync/store";
import { prIdentity, prLinkSchema } from "../shared/git-sync";
import { startManualPause } from "../pause/store";
import { pausedBody, resumedBody } from "../pause/auto-comments";
import { initializeTasksSchema } from "../db/schema";
import { captureProject } from "./storage";
import { assertCardOrdinaryBudget, cardOrdinaryBytes } from "./card-size";
import { archiveTaskSchema } from "./contract";
import { captureStaffingProject } from "./staffing/archive";
import { ordinaryBytes } from "./paging";
import { inspectAdmission } from "../active-limit/admission";
import { getLimit, writeLimit } from "../active-limit/store";

const harnesses: FakePluginHarness[] = [];
const directories: string[] = [];

const socketFailure = () => new TypeError("fetch failed", { cause: Object.assign(new Error("socket closed"), { code: "UND_ERR_SOCKET" }) });

it.each(["read", "listPaths", "mkdir", "write"] as const)("retries one socket failure during export %s", async (method) => {
  const source = await seed();
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out);
  source.faults.inject = { method, error: socketFailure(), remaining: 1, calls: 0 };
  await exportProject(source.bb, source.store, source.project.id, out);
  expect(source.faults.inject.calls).toBeGreaterThan(1);
  expect((await readProjectArchive(source.bb, undefined, out)).manifest.project.id).toBe(source.project.id);
});

it("does not retry a second socket failure or unrelated failures", async () => {
  for (const error of [socketFailure(), new TypeError("fetch failed"), new Error("server error")]) {
    const source = await seed();
    const out = join(await directory(), "archive");
    source.faults.inject = { method: "mkdir", error, remaining: 5, calls: 0 };
    await expect(exportProject(source.bb, source.store, source.project.id, out)).rejects.toBe(error);
    expect(source.faults.inject.calls).toBe(error.cause ? 2 : 1);
  }
});

it("does not retry a write conflict", async () => {
  const source = await seed();
  source.faults.conflict = true;
  await expect(exportProject(source.bb, source.store, source.project.id, join(await directory(), "archive"))).rejects.toThrow("File write conflict");
  expect(source.faults.writeCalls).toBe(1);
});

it("preserves the project-wide limit and export when a legacy type preparation exists", async () => {
  const source = await seed();
  const out = join(await directory(), "archive");
  const db = source.bb.storage.database();
  writeLimit(db, source.project.id, 5, 0);
  await exportProject(source.bb, source.store, source.project.id, out);
  const snapshot = async () => {
    const files = ["project.json", ...(await readdir(join(out, "tasks"))).map((name) => `tasks/${name}`)];
    return Promise.all(files.sort().map(async (name) => [name, await readFile(join(out, name), "utf8")]));
  };
  const before = await snapshot();
  const admission = inspectAdmission(db, source.task.id).kind;
  db.prepare(`INSERT INTO card_type_preparations
    (project_id,type_id,name,legacy_limit,legacy_revision,revision,exemptions,updated_at)
    VALUES (?, 'type_example', 'Work', 5, 1, 1, 'none', '2026-01-01T00:00:00.000Z')`).run(source.project.id);
  initializeTasksSchema(db);
  expect(db.prepare("SELECT name FROM card_type_preparations WHERE project_id=?").get(source.project.id)).toEqual({ name: "Work" });
  expect(getLimit(db, source.project.id)).toMatchObject({ limit: 5, revision: 1 });
  expect(inspectAdmission(db, source.task.id).kind).toBe(admission);
  await exportProject(source.bb, source.store, source.project.id, out);
  expect(await snapshot()).toEqual(before);
});
it("keeps archive bytes identical across the local Definition of done setting and imports the prior snapshot", async () => {
  const source = await seed();
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out);
  const readTree = async (dir: string, prefix = ""): Promise<Array<[string, string]>> => {
    const result: Array<[string, string]> = [];
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) result.push(...await readTree(join(dir, entry.name), name));
      else result.push([name, (await readFile(join(dir, entry.name))).toString("base64")]);
    }
    return result;
  };
  const before = await readTree(out);
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getTask(source.task.id)).toBeTruthy();
  expect(target.bb.storage.database().prepare("SELECT 1 FROM task_dod WHERE task_id=?").get(source.task.id)).toBeUndefined();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  expect(source.store.tasks.getProject(source.project.id)).not.toHaveProperty("dodEnabled");
  expect(source.store.tasks.listProjects().find(project => project.id === source.project.id)).not.toHaveProperty("dodEnabled");
  await exportProject(source.bb, source.store, source.project.id, out);
  expect(await readTree(out)).toEqual(before);
});
it.each([
  { snapshot: "in_progress", local: "todo", frozen: true },
  { snapshot: "todo", local: "in_progress", frozen: false },
])("applies DoD lifecycle when overwrite restores $snapshot from $local", async ({ snapshot, local, frozen }) => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", status: snapshot, dodItems: ["item"] });
  const out = join(await directory(), "snapshot");
  await exportProject(source.bb, source.store, source.project.id, out);
  source.store.tasks.updateTask(task.id, { status: local });
  const db = source.bb.storage.database();
  const state = () => (db.prepare("SELECT frozen FROM task_dod WHERE task_id=?").get(task.id) as { frozen: number }).frozen === 1;
  expect(state()).toBe(!frozen);
  await importProject(source.bb, source.store, out, true);
  expect(source.store.tasks.getTask(task.id)?.status).toBe(snapshot);
  expect(state()).toBe(frozen);
});
it("round trips Definition of done and retains a newer local journal over an older snapshot", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const db = source.bb.storage.database();
  const id = readDod(db, task.id)!.items[0]!.id;
  const older = join(await directory(), "older");
  const newer = join(await directory(), "newer");
  await exportProject(source.bb, source.store, source.project.id, older);
  setDodChecked(db, source.store.tasks, task.id, id, true, "https://example.com/proof", "You");
  await exportProject(source.bb, source.store, source.project.id, newer);
  const target = setup();
  await importProject(target.bb, target.store, older, false);
  await importProject(target.bb, target.store, newer, true);
  expect(readDod(target.bb.storage.database(), task.id)?.items).toEqual(readDod(db, task.id)?.items);
  await importProject(target.bb, target.store, older, true);
  expect(readDod(target.bb.storage.database(), task.id)?.items[0]?.checked).toBe(true);
});
it("replays a mark round trip in causal order and revokes grants only once", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const db = source.bb.storage.database();
  const field = readDod(db, task.id)!;
  const id = field.items[0]!.id;
  const older = join(await directory(), "older");
  const newer = join(await directory(), "newer");
  await exportProject(source.bb, source.store, source.project.id, older);
  setDodChecked(db, source.store.tasks, task.id, id, true, "https://example.com/proof", "You");
  setDodChecked(db, source.store.tasks, task.id, id, false, "Retry", "You");
  db.prepare("UPDATE comments SET created_at='2001-01-01T00:00:00.000Z' WHERE task_id=? AND body LIKE 'Definition of done unchecked%'").run(task.id);
  await exportProject(source.bb, source.store, source.project.id, newer);
  const target = setup();
  await importProject(target.bb, target.store, older, false);
  const dest = target.bb.storage.database();
  const check = { kind: "dod_check" as const, role: "executor", taskId: task.id, id, text: "First", prior: false, checked: true, detail: "https://example.com/proof" };
  const override = { kind: "dod_override" as const, taskId: task.id, target: "done", source: "todo", reason: "accepted", prior: JSON.stringify(field), revision: 0 };
  const stale = issueGrant(dest, "thr_worker", task.projectId, check);
  issueGrant(dest, "thr_manager", task.projectId, override);
  await importProject(target.bb, target.store, newer, true);
  expect(() => consumeGrant(dest, stale.reference, task.projectId, check, undefined, () => null)).toThrow(/unknown/);
  expect((dest.prepare("SELECT count(*) AS n FROM session_role_grants").get() as { n: number }).n).toBe(0);
  const fresh = issueGrant(dest, "thr_worker", task.projectId, check);
  await importProject(target.bb, target.store, newer, true);
  expect(consumeGrant(dest, fresh.reference, task.projectId, check, undefined, () => null)).toBe("thr_worker");
  setDodChecked(dest, target.store.tasks, task.id, id, true, "https://example.com/next", "You");
  dest.prepare("UPDATE comments SET created_at='1999-01-01T00:00:00.000Z' WHERE task_id=? AND body LIKE '%https://example.com/next'").run(task.id);
  const next = join(await directory(), "next");
  await exportProject(target.bb, target.store, task.projectId, next);
  await importProject(source.bb, source.store, next, true);
  expect(readDod(db, task.id)?.items[0]?.checked).toBe(true);
});
it("refuses divergent journals without changing status, history, or grants", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", status: "todo", dodItems: ["First"] });
  const initial = join(await directory(), "initial");
  const changed = join(await directory(), "changed");
  await exportProject(source.bb, source.store, source.project.id, initial);
  const target = setup();
  await importProject(target.bb, target.store, initial, false);
  const id = readDod(source.bb.storage.database(), task.id)!.items[0]!.id;
  setDodChecked(source.bb.storage.database(), source.store.tasks, task.id, id, true, "https://example.com/first", "You");
  source.store.tasks.updateTask(task.id, { status: "in_progress" });
  await exportProject(source.bb, source.store, source.project.id, changed);
  const dest = target.bb.storage.database();
  setDodChecked(dest, target.store.tasks, task.id, id, true, "https://example.com/second", "You");
  const before = target.store.tasks.listComments(task.id);
  const check = { kind: "dod_check" as const, role: "executor", taskId: task.id, id, text: "First", prior: true, checked: false, detail: "Retry" };
  const grant = issueGrant(dest, "thr_worker", task.projectId, check);
  await expect(importProject(target.bb, target.store, changed, true)).rejects.toThrow(/Conflicting Definition of done history/);
  const recordPath = join(changed, "tasks", `${task.id}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  const creation = record.comments.find((comment: { id: string }) => comment.id === record.definitionOfDone.journalIds[0]);
  creation.authorName = "Different author";
  await writeFile(recordPath, jsonText(record));
  await expect(importProject(target.bb, target.store, changed, true)).rejects.toThrow(/Conflicting Definition of done history/);
  expect(target.store.tasks.getTask(task.id)?.status).toBe("todo");
  expect(target.store.tasks.listComments(task.id)).toEqual(before);
  expect(consumeGrant(dest, grant.reference, task.projectId, check, undefined, () => null)).toBe("thr_worker");
});
it("rejects an otherwise valid journal with an unexplained final item change", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const root = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, root);
  const target = setup();
  await importProject(target.bb, target.store, root, false);
  const id = readDod(source.bb.storage.database(), task.id)!.items[0]!.id;
  setDodChecked(source.bb.storage.database(), source.store.tasks, task.id, id, true, "https://example.com/proof", "You");
  await exportProject(source.bb, source.store, source.project.id, root);
  const path = join(root, "tasks", `${task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  record.definitionOfDone.items[0].text = "Unexplained";
  await writeFile(path, jsonText(record));
  const before = target.store.tasks.listComments(task.id);
  await expect(importProject(target.bb, target.store, root, true)).rejects.toThrow(/Definition of done/);
  expect(readDod(target.bb.storage.database(), task.id)?.items[0]).toMatchObject({ text: "First", checked: false });
  expect(target.store.tasks.listComments(task.id)).toEqual(before);
});
it("replays list edits with quoted arrows, semicolons and escapes in item text", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const before = 'First " → ; evidence: \\';
  const after = 'Second " → ; reason: \\';
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: [before] });
  const older = join(await directory(), "older");
  const newer = join(await directory(), "newer");
  await exportProject(source.bb, source.store, source.project.id, older);
  const id = readDod(source.bb.storage.database(), task.id)!.items[0]!.id;
  await dodService(source.bb, source.store).change(task.id, { operation: "edit", id, text: after }, undefined, true);
  await exportProject(source.bb, source.store, source.project.id, newer);
  const target = setup();
  await importProject(target.bb, target.store, older, false);
  await importProject(target.bb, target.store, newer, true);
  expect(readDod(target.bb.storage.database(), task.id)?.items[0]?.text).toBe(after);
});
it.each(["foreign", "repeated", "missing"] as const)("rejects %s Definition of done journal order references before writing", async kind => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const foreign = source.store.tasks.createComment({ taskId: source.task.id, kind: "user", authorName: "Example", body: "Other card" });
  const db = source.bb.storage.database();
  setDodChecked(db, source.store.tasks, task.id, readDod(db, task.id)!.items[0]!.id, true, "https://example.com/proof", "You");
  const root = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, root);
  const path = join(root, "tasks", `${task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  const ids = record.definitionOfDone.journalIds;
  if (kind === "foreign") ids[0] = foreign.id;
  else if (kind === "repeated") ids[0] = ids[1];
  else ids.pop();
  await writeFile(path, jsonText(record));
  const target = setup();
  await expect(importProject(target.bb, target.store, root, false)).rejects.toThrow(/Definition of done journal/);
  expect(target.store.tasks.getProject(source.project.id)).toBeUndefined();
});
it("rejects evidence referring to a comment on another card and rolls back", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const foreign = source.store.tasks.createComment({ taskId: source.task.id, kind: "user", authorName: "Example", body: "Other card" });
  const db = source.bb.storage.database();
  setDodChecked(db, source.store.tasks, task.id, readDod(db, task.id)!.items[0]!.id, true, "https://example.com/proof", "You");
  const root = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, root);
  const path = join(root, "tasks", `${task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  const checked = record.comments.find((comment: { body: string }) => comment.body.startsWith("Definition of done checked "));
  checked.body = checked.body.replace("https://example.com/proof", foreign.id);
  await writeFile(path, jsonText(record));
  const target = setup();
  await expect(importProject(target.bb, target.store, root, false)).rejects.toThrow(/Unresolved Definition of done proof/);
  expect(target.store.tasks.getProject(source.project.id)).toBeUndefined();
});
it("rejects duplicate item IDs across cards and collisions with local ownership", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const first = source.store.tasks.createTask({ projectId: source.project.id, title: "First", dodItems: ["First"] });
  const second = source.store.tasks.createTask({ projectId: source.project.id, title: "Second", dodItems: ["Second"] });
  const id = readDod(source.bb.storage.database(), first.id)!.items[0]!.id;
  const root = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, root);
  const path = join(root, "tasks", `${second.id}.json`);
  const original = JSON.parse(await readFile(path, "utf8"));
  const duplicateInCard = structuredClone(original);
  duplicateInCard.definitionOfDone.items.push({ ...duplicateInCard.definitionOfDone.items[0] });
  await writeFile(path, jsonText(duplicateInCard));
  const target = setup();
  await expect(importProject(target.bb, target.store, root, false)).rejects.toThrow(/Duplicate Definition of done item ID/);
  const modified = structuredClone(original);
  modified.definitionOfDone.items[0].id = id;
  await writeFile(path, jsonText(modified));
  await expect(importProject(target.bb, target.store, root, false)).rejects.toThrow(/Duplicate Definition of done item ID/);
  expect(target.store.tasks.getProject(source.project.id)).toBeUndefined();
  await writeFile(path, jsonText(original));
  const other = target.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
  target.store.tasks.updateProject(other.id, { dodEnabled: "on" });
  const local = target.store.tasks.createTask({ projectId: other.id, title: "Local", dodItems: ["Local"] });
  target.bb.storage.database().prepare("UPDATE task_dod_items SET id=? WHERE task_id=?").run(id, local.id);
  await expect(importProject(target.bb, target.store, root, false)).rejects.toThrow(/belongs to another card/);
  expect(target.store.tasks.getProject(source.project.id)).toBeUndefined();
});
it.each(["role", "former lead", "holder"] as const)("revokes a holder grant after imported %s changes and stays revoked after restoration", async change => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const db = source.bb.storage.database();
  const id = readDod(db, task.id)!.items[0]!.id;
  source.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Worker", liveStatus: "idle" });
  const role = change === "former lead" ? "lead" : "executor";
  db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id='thr_worker'").run(role, task.id);
  const initial = join(await directory(), "initial");
  const changed = join(await directory(), "changed");
  await exportProject(source.bb, source.store, source.project.id, initial);
  if (change === "role") db.prepare("UPDATE task_threads SET role='qa' WHERE task_id=? AND thread_id='thr_worker'").run(task.id);
  else if (change === "former lead") db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=? AND thread_id='thr_worker'").run(task.id);
  else db.prepare("UPDATE task_threads SET thread_id='thr_replacement' WHERE task_id=? AND thread_id='thr_worker'").run(task.id);
  await exportProject(source.bb, source.store, source.project.id, changed);
  const target = setup();
  await importProject(target.bb, target.store, initial, false);
  const dest = target.bb.storage.database();
  const check = { kind: "dod_check" as const, role, taskId: task.id, id, text: "First", prior: false, checked: true, detail: "https://example.com/proof" };
  const grant = issueGrant(dest, "thr_worker", task.projectId, check);
  await importProject(target.bb, target.store, changed, true);
  await importProject(target.bb, target.store, initial, true);
  expect(() => consumeGrant(dest, grant.reference, task.projectId, check, undefined, () => null)).toThrow(/unknown/);
});
it("freezes retained status IDs, including cards absent from the incoming snapshot", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Included", status: "todo", dodItems: ["First"] });
  const initial = join(await directory(), "initial");
  const changed = join(await directory(), "changed");
  await exportProject(source.bb, source.store, source.project.id, initial);
  const target = setup();
  await importProject(target.bb, target.store, initial, false);
  target.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const local = target.store.tasks.createTask({ projectId: source.project.id, title: "Retained", status: "todo", dodItems: ["Second"] });
  const project = source.store.tasks.getProject(source.project.id)!;
  source.store.tasks.updateProject(project.id, { workflowPolicy: workflowPolicySchema.parse({ ...getWorkflowPolicy(project), inProgressStatus: "todo", notStartedStatuses: ["backlog"] }) });
  await exportProject(source.bb, source.store, source.project.id, changed);
  await importProject(target.bb, target.store, changed, true);
  expect(readDod(target.bb.storage.database(), task.id)?.frozen).toBe(true);
  expect(readDod(target.bb.storage.database(), local.id)?.frozen).toBe(true);
});
it("preserves a saved thaw on fresh import after plan approval", async () => {
  const source = setup();
  const project = source.store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  source.store.tasks.updateProject(project.id, { planning: "optional", dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: project.id, title: "Enrolled", status: "todo", dodItems: ["First"] });
  const plans = createPlanStore(source.bb.storage.database(), source.store.tasks);
  const owner = { kind: "person" as const, threadId: null, name: "Owner" };
  plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n\nWork", summary: "Plan", author: owner });
  plans.setState(task.id, "in_review", owner);
  plans.setState(task.id, "approved", owner);
  source.store.tasks.updateTask(task.id, { status: "in_progress" });
  source.store.tasks.updateTask(task.id, { status: "todo" });
  expect(readDod(source.bb.storage.database(), task.id)?.frozen).toBe(false);
  const out = join(await directory(), "snapshot");
  await exportProject(source.bb, source.store, project.id, out);
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(readDod(target.bb.storage.database(), task.id)?.frozen).toBe(false);
});

it("freezes an existing field when a v27 import derives a new approval", async () => {
  const source = setup();
  const project = source.store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  source.store.tasks.updateProject(project.id, { planning: "optional" });
  const task = source.store.tasks.createTask({ projectId: project.id, title: "Card", status: "todo" });
  const plans = createPlanStore(source.bb.storage.database(), source.store.tasks);
  const owner = { kind: "person" as const, threadId: null, name: "Owner" };
  plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n\nWork", summary: "Plan", author: owner });
  const draft = join(await directory(), "draft");
  await exportProject(source.bb, source.store, project.id, draft);
  const target = setup();
  await importProject(target.bb, target.store, draft, false);
  const db = target.bb.storage.database();
  db.transaction(() => createDod(db, target.store.tasks, task.id, ["First"], false, "You"))();
  plans.setState(task.id, "in_review", owner);
  plans.setState(task.id, "approved", owner);
  const legacy = join(await directory(), "legacy");
  await exportProject(source.bb, source.store, project.id, legacy);
  const manifestPath = join(legacy, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.version = 27;
  delete manifest.project.strictPlanning;
  await writeFile(manifestPath, jsonText(manifest));
  const path = join(legacy, "tasks", `${task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  for (const field of ["approvedVersion", "approvedAt", "firstApprovedVersion", "scopeChangedAt", "recapBody", "recapRevision", "recapUpdatedAt", "recapUpdatedBy", "recapAckRevision", "recapAckAt", "recapAckBy", "recapFirstAckAt", "recapBaselineBody"]) delete record.plan[field];
  await writeFile(path, jsonText(record));
  await importProject(target.bb, target.store, legacy, true);
  expect(createPlanStore(db, target.store.tasks).capture(task.id)?.approvedVersion).toBe(1);
  expect(readDod(db, task.id)?.frozen).toBe(true);
});

it("keeps a frozen list across a pre-approval overwrite and freezes a newly imported approval", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { planning: "optional", dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", status: "todo", dodItems: ["First"] });
  const plans = createPlanStore(source.bb.storage.database(), source.store.tasks);
  const owner = { kind: "person" as const, threadId: null, name: "Owner" };
  plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n\nWork", summary: "Plan", author: owner });
  const draft = join(await directory(), "draft");
  const approved = join(await directory(), "approved");
  await exportProject(source.bb, source.store, source.project.id, draft);
  plans.setState(task.id, "in_review", owner);
  plans.setState(task.id, "approved", owner);
  await exportProject(source.bb, source.store, source.project.id, approved);
  const target = setup();
  await importProject(target.bb, target.store, draft, false);
  await importProject(target.bb, target.store, approved, true);
  const db = target.bb.storage.database();
  expect(readDod(db, task.id)?.frozen).toBe(true);
  await importProject(target.bb, target.store, draft, true);
  expect(readDod(db, task.id)?.frozen).toBe(true);
  await importProject(target.bb, target.store, approved, true);
  target.store.tasks.updateTask(task.id, { status: "in_progress" });
  target.store.tasks.updateTask(task.id, { status: "todo" });
  expect(readDod(db, task.id)?.frozen).toBe(false);
  await importProject(target.bb, target.store, approved, true);
  expect(readDod(db, task.id)?.frozen).toBe(false);
  plans.save({ taskId: task.id, op: "replace", baseVersion: 1, body: "# Plan\n\nMore work", summary: "Updated", author: owner });
  plans.setState(task.id, "in_review", owner);
  plans.setState(task.id, "approved", owner);
  const advanced = join(await directory(), "advanced");
  await exportProject(source.bb, source.store, source.project.id, advanced);
  await importProject(target.bb, target.store, advanced, true);
  expect(readDod(db, task.id)?.frozen).toBe(true);
});
it("atomically refuses an older snapshot that would turn an enrolled task into an epic", async () => {
  const source = await seed();
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out);
  const path = join(out, "tasks", `${source.task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  record.task.type = "epic";
  await writeFile(path, jsonText(record));
  const db = source.bb.storage.database();
  db.transaction(() => createDod(db, source.store.tasks, source.task.id, ["First"], false, "You"))();
  const before = readDod(db, source.task.id);
  const comments = source.store.tasks.listComments(source.task.id);
  await expect(importProject(source.bb, source.store, out, true)).rejects.toThrow(/epic.*Definition of done/);
  expect(source.store.tasks.getTask(source.task.id)?.type).toBe("task");
  expect(readDod(db, source.task.id)).toEqual(before);
  expect(source.store.tasks.listComments(source.task.id)).toEqual(comments);
});
it("does not use incoming marks to complete a locally unchecked card", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", status: "todo", dodItems: ["First"] });
  const older = join(await directory(), "older");
  const newer = join(await directory(), "newer");
  await exportProject(source.bb, source.store, source.project.id, older);
  const db = source.bb.storage.database();
  const id = readDod(db, task.id)!.items[0]!.id;
  setDodChecked(db, source.store.tasks, task.id, id, true, "https://example.com/proof", "You");
  source.store.tasks.updateTask(task.id, { status: "done" });
  await exportProject(source.bb, source.store, source.project.id, newer);
  const target = setup();
  await importProject(target.bb, target.store, older, false);
  const before = target.store.tasks.listComments(task.id);
  await expect(importProject(target.bb, target.store, newer, true)).rejects.toThrow(/unchecked/);
  expect(readDod(target.bb.storage.database(), task.id)?.items[0]?.checked).toBe(false);
  expect(target.store.tasks.getTask(task.id)?.status).toBe("todo");
  expect(target.store.tasks.listComments(task.id)).toEqual(before);
});
it.each(["auto", "agent", "review"] as const)("keeps referenced %s proof intact under compaction", async kind => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const body = kind === "auto" ? pausedBody("waiting", null) : `Proof ${"x".repeat(5000)} /api/v1/plugins/tasks/example`;
  const evidence = kind === "review" ? { kind: "review" as const, verdict: "approve" as const, head: "a".repeat(40), thread: "thr_example", recordedByThread: "thr_example" } : undefined;
  const proof = source.store.tasks.createComment({ taskId: task.id, kind: kind === "auto" ? "system" : "agent", authorName: kind === "auto" ? "Work Board" : "Agent", body, ...(evidence ? { evidence } : {}) });
  const db = source.bb.storage.database();
  if (kind === "auto") db.prepare("INSERT INTO auto_pause_comment_proof(comment_id,task_id,created_at,body_sha256,event,source,signal) VALUES (?,?,?,?,?,?,?)").run(proof.id, task.id, proof.createdAt, createHash("sha256").update(body).digest("hex"), "start", "auto", "background");
  if (kind !== "auto") {
    const attachment = await saveAttachmentFromBytes(source.store.tasks, Buffer.from("proof"), { commentId: proof.id, fileName: "proof.txt" });
    db.prepare("UPDATE attachments SET file_name=? WHERE id=?").run("proof-/api/v1/plugins/tasks/example.txt", attachment.id);
  }
  setDodChecked(db, source.store.tasks, task.id, readDod(db, task.id)!.items[0]!.id, true, proof.id, "You");
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out, undefined, { compactAutoPauseComments: true, compactAgentComments: true, compactReviewComments: true });
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.listComments(task.id).find(comment => comment.id === proof.id)?.body).toBe(body);
  if (kind !== "auto") expect(target.store.tasks.listAttachmentsForComment(proof.id)).toMatchObject([{ fileName: "proof-/api/v1/plugins/tasks/example.txt" }]);
});
it("keeps legacy-looking links in item text and evidence unchanged", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const itemText = "Check /api/v1/plugins/tasks/example; evidence: \"quoted\"";
  const evidence = "https://example.com/api/v1/plugins/tasks/example";
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: [itemText] });
  const db = source.bb.storage.database();
  setDodChecked(db, source.store.tasks, task.id, readDod(db, task.id)!.items[0]!.id, true, evidence, "You");
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out);
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(readDod(target.bb.storage.database(), task.id)?.items[0]?.text).toBe(itemText);
  expect(target.store.tasks.listComments(task.id).some(comment => comment.body.includes(evidence))).toBe(true);
});
it("reconciles an unreferenced full comment normalized by a legacy import when it becomes proof", async () => {
  const source = await seed();
  const body = "Proof /api/v1/plugins/tasks/example";
  const authorName = "Example /api/v1/plugins/tasks/author";
  const proof = source.store.tasks.createComment({ taskId: source.task.id, kind: "user", authorName, body });
  const old = join(await directory(), "old");
  await exportProject(source.bb, source.store, source.project.id, old);
  expect(JSON.parse(await readFile(join(old, "project.json"), "utf8")).version).toBe(30);
  const target = setup();
  await importProject(target.bb, target.store, old, false);
  const local = target.store.tasks.listComments(source.task.id).find(comment => comment.id === proof.id)!;
  expect(local.body).toBe("Proof /api/v1/plugins/work-board/example");
  expect(local.authorName).toBe("Example /api/v1/plugins/work-board/author");
  const db = source.bb.storage.database();
  db.transaction(() => createDod(db, source.store.tasks, source.task.id, ["First"], false, "You"))();
  setDodChecked(db, source.store.tasks, source.task.id, readDod(db, source.task.id)!.items[0]!.id, true, proof.id, "You");
  const full = join(await directory(), "full");
  await exportProject(source.bb, source.store, source.project.id, full);
  const path = join(full, "tasks", `${source.task.id}.json`);
  const original = await readFile(path, "utf8");
  const altered = JSON.parse(original);
  const entry = altered.comments.find((comment: { id: string }) => comment.id === proof.id);
  entry.body = `${body} changed`;
  await writeFile(path, jsonText(altered));
  await expect(importProject(target.bb, target.store, full, true)).rejects.toThrow(/Conflicting Definition of done proof/);
  expect(readDod(target.bb.storage.database(), source.task.id)).toBeNull();
  expect(target.store.tasks.listComments(source.task.id).find(comment => comment.id === proof.id)).toEqual(local);
  entry.body = body;
  entry.authorName = `${authorName} changed`;
  await writeFile(path, jsonText(altered));
  await expect(importProject(target.bb, target.store, full, true)).rejects.toThrow(/Conflicting Definition of done proof/);
  entry.authorName = authorName;
  entry.notifiedCount = local.notifiedCount + 1;
  await writeFile(path, jsonText(altered));
  await expect(importProject(target.bb, target.store, full, true)).rejects.toThrow(/Conflicting Definition of done proof/);
  await writeFile(path, original);
  await importProject(target.bb, target.store, full, true);
  expect(target.store.tasks.listComments(source.task.id).find(comment => comment.id === proof.id)).toMatchObject({ body, authorName });
});

it("reconciles legacy-normalized attachment metadata during a verified compact proof upgrade", async () => {
  const source = await seed();
  const body = `Proof /api/v1/plugins/tasks/example ${"x".repeat(5000)}`;
  const proof = source.store.tasks.createComment({ taskId: source.task.id, kind: "agent", authorName: "Example", body });
  const attachment = await saveAttachmentFromBytes(source.store.tasks, Buffer.from("proof"), { commentId: proof.id, fileName: "proof.txt" });
  const fileName = "proof-/api/v1/plugins/tasks/example.txt";
  source.bb.storage.database().prepare("UPDATE attachments SET file_name=? WHERE id=?").run(fileName, attachment.id);
  const old = join(await directory(), "old");
  await exportProject(source.bb, source.store, source.project.id, old, undefined, { compactAgentComments: true });
  const target = setup();
  await importProject(target.bb, target.store, old, false);
  const prior = target.store.tasks.getAttachment(attachment.id)!;
  expect(prior.fileName).toBe("proof-/api/v1/plugins/work-board/example.txt");
  const db = source.bb.storage.database();
  db.transaction(() => createDod(db, source.store.tasks, source.task.id, ["First"], false, "You"))();
  setDodChecked(db, source.store.tasks, source.task.id, readDod(db, source.task.id)!.items[0]!.id, true, proof.id, "You");
  const full = join(await directory(), "full");
  await exportProject(source.bb, source.store, source.project.id, full);
  const path = join(full, "tasks", `${source.task.id}.json`);
  const original = await readFile(path, "utf8");
  const altered = JSON.parse(original);
  altered.attachments.find((entry: { id: string }) => entry.id === attachment.id).fileName = `${fileName}-changed`;
  await writeFile(path, jsonText(altered));
  await expect(importProject(target.bb, target.store, full, true)).rejects.toThrow(/Conflicting Definition of done proof attachment/);
  expect(readDod(target.bb.storage.database(), source.task.id)).toBeNull();
  expect(target.store.tasks.getAttachment(attachment.id)).toEqual(prior);
  await writeFile(path, original);
  await importProject(target.bb, target.store, full, true);
  expect(target.store.tasks.getAttachment(attachment.id)).toMatchObject({ fileName, commentId: proof.id, blobPath: prior.blobPath });
  expect((await readAttachmentContent(target.store.tasks, attachment.id)).content.toString()).toBe("proof");
});

it.each(["agent", "review"] as const)("upgrades a matching compact local %s comment to full referenced proof", async kind => {
  const source = await seed();
  const body = `Proof /api/v1/plugins/tasks/example ${"x".repeat(5000)}`;
  const evidence = kind === "review" ? { kind: "review" as const, verdict: "approve" as const, head: "a".repeat(40), thread: "thr_example", recordedByThread: "thr_example" } : undefined;
  const authorName = "Agent /api/v1/plugins/tasks/example";
  const proof = source.store.tasks.createComment({ taskId: source.task.id, kind: "agent", authorName, body, ...(evidence ? { evidence } : {}) });
  const attachment = await saveAttachmentFromBytes(source.store.tasks, Buffer.from("proof"), { commentId: proof.id, fileName: "proof.txt" });
  const compact = join(await directory(), "compact");
  await exportProject(source.bb, source.store, source.project.id, compact, undefined, { compactAgentComments: true, compactReviewComments: true });
  const target = setup();
  await importProject(target.bb, target.store, compact, false);
  expect(target.store.tasks.listComments(source.task.id).find(comment => comment.id === proof.id)?.body).toContain("[compacted agent comment:");
  const db = source.bb.storage.database();
  db.transaction(() => createDod(db, source.store.tasks, source.task.id, ["First"], false, "You"))();
  setDodChecked(db, source.store.tasks, source.task.id, readDod(db, source.task.id)!.items[0]!.id, true, proof.id, "You");
  const full = join(await directory(), "full");
  await exportProject(source.bb, source.store, source.project.id, full);
  const recordPath = join(full, "tasks", `${source.task.id}.json`);
  const original = await readFile(recordPath, "utf8");
  const altered = JSON.parse(original);
  const alteredProof = altered.comments.find((comment: { id: string }) => comment.id === proof.id);
  alteredProof.body = `${body.slice(0, -1)}y`;
  await writeFile(recordPath, jsonText(altered));
  await expect(importProject(target.bb, target.store, full, true)).rejects.toThrow(/Conflicting Definition of done proof/);
  expect(readDod(target.bb.storage.database(), source.task.id)).toBeNull();
  expect(target.store.tasks.listComments(source.task.id).find(comment => comment.id === proof.id)?.body).toContain("[compacted agent comment:");
  expect((await readAttachmentContent(target.store.tasks, attachment.id)).content.toString()).toBe("proof");
  alteredProof.body = `${body.slice(0, -1)}y [compacted agent comment: id=example]`;
  await writeFile(recordPath, jsonText(altered));
  await expect(importProject(target.bb, target.store, full, true)).rejects.toThrow(/Conflicting Definition of done proof/);
  expect(readDod(target.bb.storage.database(), source.task.id)).toBeNull();
  await writeFile(recordPath, original);
  await importProject(target.bb, target.store, full, true);
  expect(target.store.tasks.listComments(source.task.id).find(comment => comment.id === proof.id)).toMatchObject({ body, authorName });
  expect((await readAttachmentContent(target.store.tasks, attachment.id)).content.toString()).toBe("proof");
});

it.each([false, true])("keeps retained journal text verbatim when an older archive has no field (paged=%s)", async paged => {
  const source = await seed();
  const db = source.bb.storage.database();
  db.transaction(() => createDod(db, source.store.tasks, source.task.id, ["Check /api/v1/plugins/tasks/example"], false, "You"))();
  const root = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, root);
  const manifestPath = join(root, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.version = 30;
  await writeFile(manifestPath, jsonText(manifest));
  const path = join(root, "tasks", `${source.task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  delete record.definitionOfDone;
  if (paged) {
    const pages = pageTask(source.task.id, Buffer.from(jsonText(record)));
    await writeFile(path, jsonText(pages.pointer));
    for (const [index, bytes] of pages.parts.entries()) {
      const page = join(root, partPath(source.task.id, index + 1));
      await mkdir(dirname(page), { recursive: true });
      await writeFile(page, bytes);
    }
    manifest.version = 40;
    manifest.recordVersion = 30;
    await writeFile(manifestPath, jsonText(manifest));
  } else await writeFile(path, jsonText(record));
  const before = source.store.tasks.listComments(source.task.id);
  await importProject(source.bb, source.store, root, true);
  expect(source.store.tasks.listComments(source.task.id)).toEqual(before);
});

it.each([
  { hasPlan: false, plugin: "tasks" }, { hasPlan: true, plugin: "tasks" },
  { hasPlan: false, plugin: "agent-board" }, { hasPlan: true, plugin: "agent-board" },
])("round trips a budget-bound card with a legacy link in an ordinary comment (plan=$hasPlan, plugin=$plugin)", async ({ hasPlan, plugin }) => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Budget", dodItems: ["First"] });
  if (hasPlan) createPlanStore(source.bb.storage.database(), source.store.tasks).save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n\nWork", summary: "Plan", author: { kind: "person", threadId: null, name: "Owner" } });
  source.store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Example", body: `Link /api/v1/plugins/${plugin}/example` });
  const db = source.bb.storage.database();
  const base = cardOrdinaryBytes(source.bb, source.store, task.id);
  db.prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(2 * 1024 * 1024 - base), task.id);
  expect(cardOrdinaryBytes(source.bb, source.store, task.id)).toBe(2 * 1024 * 1024);
  const root = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, root);
  const target = setup();
  await importProject(target.bb, target.store, root, false);
  expect(cardOrdinaryBytes(target.bb, target.store, task.id)).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(target.store.tasks.listComments(task.id).some(comment => comment.body.includes("/api/v1/plugins/work-board/example"))).toBe(true);
  const previous = await readFile(join(root, "tasks", `${task.id}.json`));
  db.prepare("UPDATE tasks SET description=description || 'x' WHERE id=?").run(task.id);
  await expect(exportProject(source.bb, source.store, source.project.id, root)).rejects.toThrow(/size limit/);
  expect(await readFile(join(root, "tasks", `${task.id}.json`))).toEqual(previous);
});

it("keeps full local proof and attachment when an older compact snapshot carries that ID", async () => {
  const source = await seed();
  const body = `Proof ${"x".repeat(5000)} /api/v1/plugins/tasks/example`;
  const proof = source.store.tasks.createComment({ taskId: source.task.id, kind: "agent", authorName: "Agent", body });
  const attachment = await saveAttachmentFromBytes(source.store.tasks, Buffer.from("proof"), { commentId: proof.id, fileName: "proof.txt" });
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out, undefined, { compactAgentComments: true });
  const db = source.bb.storage.database();
  db.transaction(() => createDod(db, source.store.tasks, source.task.id, ["First"], false, "You"))();
  setDodChecked(db, source.store.tasks, source.task.id, readDod(db, source.task.id)!.items[0]!.id, true, proof.id, "You");
  await importProject(source.bb, source.store, out, true);
  expect(source.store.tasks.listComments(source.task.id).find(comment => comment.id === proof.id)?.body).toBe(body);
  expect(source.store.tasks.getAttachment(attachment.id)?.commentId).toBe(proof.id);
  expect((await readAttachmentContent(source.store.tasks, attachment.id)).content.toString()).toBe("proof");
});
it("refuses a conflicting full proof and retains its local attachment", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const proof = source.store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Owner", body: "Original proof" });
  const attachment = await saveAttachmentFromBytes(source.store.tasks, Buffer.from("proof"), { commentId: proof.id, fileName: "proof.txt" });
  const db = source.bb.storage.database();
  setDodChecked(db, source.store.tasks, task.id, readDod(db, task.id)!.items[0]!.id, true, proof.id, "You");
  const before = join(await directory(), "before");
  const changed = join(await directory(), "changed");
  await exportProject(source.bb, source.store, source.project.id, before);
  const target = setup();
  await importProject(target.bb, target.store, before, false);
  db.prepare("UPDATE comments SET body='Different proof' WHERE id=?").run(proof.id);
  await exportProject(source.bb, source.store, source.project.id, changed);
  await expect(importProject(target.bb, target.store, changed, true)).rejects.toThrow(/Conflicting Definition of done proof/);
  expect(target.store.tasks.listComments(task.id).find(comment => comment.id === proof.id)?.body).toBe("Original proof");
  expect((await readAttachmentContent(target.store.tasks, attachment.id)).content.toString()).toBe("proof");
});
it("measures the target card using its ordinary archive projection", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const record = captureProject(source.bb, source.store, source.project.id).records.find(entry => entry.task.id === task.id)!;
  const projected = archiveTaskSchema.parse({ ...record, attachments: record.attachments.map(({ blobPath: _path, ...attachment }) => ({ ...attachment, sha256: "0".repeat(64) })) });
  expect(cardOrdinaryBytes(source.bb, source.store, task.id)).toBe(ordinaryBytes(projected));
});
it("enforces the exact ordinary byte limit with multibyte text and a damaged unrelated card", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["Первый"] });
  const db = source.bb.storage.database();
  const base = cardOrdinaryBytes(source.bb, source.store, task.id);
  const fill = 2 * 1024 * 1024 - base;
  db.prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(fill), task.id);
  expect(cardOrdinaryBytes(source.bb, source.store, task.id)).toBe(2 * 1024 * 1024);
  expect(() => assertCardOrdinaryBudget(source.bb, source.store, task.id)).not.toThrow();
  db.prepare("UPDATE tasks SET description=description || 'x' WHERE id=?").run(task.id);
  expect(() => assertCardOrdinaryBudget(source.bb, source.store, task.id)).toThrow(/size limit/);
  const unrelated = source.store.tasks.createTask({ projectId: source.project.id, title: "Other", dodItems: ["Other"] });
  db.prepare("INSERT INTO task_questions(id,task_id,payload) VALUES (?,?,?)").run("01ARZ3NDEKTSV4RRFFQ69G5FAV", unrelated.id, "invalid json");
  const before = readDod(db, task.id);
  const comments = source.store.tasks.listComments(task.id);
  for (let attempt = 0; attempt < 2; attempt++) await expect(dodService(source.bb, source.store).change(task.key, { operation: "add", text: "Ещё" }, undefined, true)).rejects.toThrow(/size limit/);
  expect(readDod(db, task.id)).toEqual(before);
  expect(source.store.tasks.listComments(task.id)).toEqual(comments);
});
type DodWriter = (source: Awaited<ReturnType<typeof seed>>, taskId: string) => void;
const writeOldNotes: DodWriter = (source, taskId) => {
  const db = source.bb.storage.database();
  const ids = () => readDod(db, taskId)!.items.map(item => item.id);
  oldMark(db, source.store.tasks, taskId, ids()[0]!, true, "https://example.com/old");
  // The edit of a checked item writes the invalidation note before its own.
  oldChange(db, source.store.tasks, taskId, { operation: "edit", id: ids()[0]!, text: "Changed \"before\" → after; evidence: none" });
  oldChange(db, source.store.tasks, taskId, { operation: "add", text: "Third" });
  oldChange(db, source.store.tasks, taskId, { operation: "reorder", ids: [ids()[2]!, ids()[0]!, ids()[1]!] });
  oldChange(db, source.store.tasks, taskId, { operation: "remove", id: ids()[0]! });
};
const writeNewNotes: DodWriter = (source, taskId) => {
  const db = source.bb.storage.database();
  const ids = () => readDod(db, taskId)!.items.map(item => item.id);
  const change = (value: Parameters<typeof changeDod>[3]) => changeDod(db, source.store.tasks, taskId, value, "You");
  setDodChecked(db, source.store.tasks, taskId, ids()[0]!, true, "https://example.com/new", "You");
  change({ operation: "edit", id: ids()[0]!, text: "Rewritten [1] → (checked); reason: none" });
  setDodChecked(db, source.store.tasks, taskId, ids()[0]!, true, "https://example.com/again", "You");
  change({ operation: "add", text: "Fourth" });
  change({ operation: "reorder", ids: [...ids()].reverse() });
  change({ operation: "remove", id: ids().find(id => readDod(db, taskId)!.items.find(item => item.id === id)!.checked)! });
  setDodChecked(db, source.store.tasks, taskId, ids()[0]!, true, "https://example.com/last", "You");
  setDodChecked(db, source.store.tasks, taskId, ids()[0]!, false, "Retry", "You");
};
async function enrolled() {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First", "Second"] });
  const snapshot = async () => {
    const root = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, root);
    return root;
  };
  const version = async (root: string) => JSON.parse(await readFile(join(root, "project.json"), "utf8")).version as number;
  return { ...source, task, snapshot, version };
}
it.each([
  { form: "old", writers: [writeOldNotes], version: 43 },
  { form: "new", writers: [writeNewNotes], version: 48 },
  { form: "old and new", writers: [writeOldNotes, writeNewNotes], version: 48 },
])("imports a card with $form Definition of done notes into an empty store and over an older snapshot", async ({ writers, version }) => {
  const source = await enrolled();
  const older = await source.snapshot();
  for (const write of writers) write(source, source.task.id);
  const newer = await source.snapshot();
  expect(await source.version(newer)).toBe(version);
  const db = source.bb.storage.database();
  for (const first of [newer, older]) {
    const target = setup();
    await importProject(target.bb, target.store, first, false);
    if (first === older) await importProject(target.bb, target.store, newer, true);
    expect(readDod(target.bb.storage.database(), source.task.id)?.items).toEqual(readDod(db, source.task.id)?.items);
    expect(target.store.tasks.listComments(source.task.id)).toEqual(source.store.tasks.listComments(source.task.id));
  }
});
it.each([
  { fault: "number", note: " edit ", from: /item 1 /, to: "item 2 " },
  { fault: "id", note: " edit ", from: /item 1 \S+ /, to: "item 1 01HZZZZZZZZZZZZZZZZZZZZZZZ " },
  { fault: "earlier text", note: " edit ", from: /"First"/, to: "\"Frist\"" },
  { fault: "mark number", note: " checked ", from: /item 1 /, to: "item 2 " },
])("refuses a Definition of done note with a wrong $fault before any write", async ({ note, from, to }) => {
  const source = await enrolled();
  const older = await source.snapshot();
  const db = source.bb.storage.database();
  const id = readDod(db, source.task.id)!.items[0]!.id;
  changeDod(db, source.store.tasks, source.task.id, { operation: "edit", id, text: "Edited" }, "You");
  setDodChecked(db, source.store.tasks, source.task.id, id, true, "https://example.com/proof", "You");
  const newer = await source.snapshot();
  const path = join(newer, "tasks", `${source.task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  const comment = record.comments.find((entry: { body: string }) => entry.body.includes(note));
  expect(comment.body).toMatch(from);
  comment.body = comment.body.replace(from, to);
  await writeFile(path, jsonText(record));
  const empty = setup();
  await expect(importProject(empty.bb, empty.store, newer, false)).rejects.toThrow(/Definition of done/);
  expect(empty.store.tasks.getProject(source.project.id)).toBeUndefined();
  const target = setup();
  await importProject(target.bb, target.store, older, false);
  const before = target.store.tasks.listComments(source.task.id);
  await expect(importProject(target.bb, target.store, newer, true)).rejects.toThrow(/Definition of done/);
  expect(target.store.tasks.listComments(source.task.id)).toEqual(before);
});
it("raises the archive to v48 for one new-form note and refuses that note under v47", async () => {
  const source = await enrolled();
  const db = source.bb.storage.database();
  oldChange(db, source.store.tasks, source.task.id, { operation: "add", text: "Third" });
  expect(await source.version(await source.snapshot())).toBe(43);
  changeDod(db, source.store.tasks, source.task.id, { operation: "add", text: "Fourth" }, "You");
  const root = await source.snapshot();
  const path = join(root, "project.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  expect(manifest.version).toBe(48);
  await writeFile(path, jsonText({ ...manifest, version: 47 }));
  const target = setup();
  await expect(importProject(target.bb, target.store, root, false)).rejects.toThrow(/require archive v48/);
  expect(target.store.tasks.getProject(source.project.id)).toBeUndefined();
});
it("rejects a Definition of done record labeled with an older archive version before writing", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out);
  const path = join(out, "project.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.version = 41;
  await writeFile(path, jsonText(manifest));
  const target = setup();
  await expect(importProject(target.bb, target.store, out, false)).rejects.toThrow(/requires archive v43/);
  expect(target.store.tasks.getProject(source.project.id)).toBeUndefined();
});
it("rejects mixed historical and simple Definition of done payloads before writing", async () => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const root = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, root);
  const fixture = join(import.meta.dirname, "fixtures", "historical-v42");
  const manifest = JSON.parse(await readFile(join(fixture, "project.json"), "utf8"));
  const historical = JSON.parse(await readFile(join(fixture, "tasks", `${manifest.taskIds[0]}.json`), "utf8"));
  const path = join(root, "tasks", `${task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  record.dod = historical.dod;
  await writeFile(path, jsonText(record));
  const target = setup();
  await expect(importProject(target.bb, target.store, root, false)).rejects.toThrow(/historical versioned DoD record requires archive v42/i);
  expect(target.store.tasks.getProject(source.project.id)).toBeUndefined();
});
it.each([false, true])("imports the historical versioned DoD record in ordinary or paged form (paged=%s)", async paged => {
  const source = await seed();
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out);
  const manifestPath = join(out, "project.json");
  const taskPath = join(out, "tasks", `${source.task.id}.json`);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const record = JSON.parse(await readFile(taskPath, "utf8"));
  const at = "2026-01-01T00:00:00.000Z";
  record.dod = {
    head: { version: 1, nextItemNumber: 2, formedVersion: null, formedAt: null, firstFormedAt: null, startedAt: at, updatedAt: at },
    versions: [{ version: 1, baseVersion: 0, op: "set", summary: "Initial", added: 1, removed: 0, author: { kind: "person", threadId: null, name: "Owner" }, createdAt: at, items: [{ id: "C1", text: "First", category: "new", recommendation: "", facts: null, environment: null, method: null, subchecks: [] }], submittedAt: null, submittedBy: null, outcome: null, closedAt: null }],
    batches: [], notes: [], replyHistory: [],
  };
  if (paged) {
    const pages = pageTask(source.task.id, Buffer.from(jsonText(record)));
    await writeFile(taskPath, jsonText(pages.pointer));
    for (const [index, part] of pages.parts.entries()) {
      const path = join(out, partPath(source.task.id, index + 1));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, part);
    }
    manifest.version = 40;
    manifest.recordVersion = 42;
  } else {
    manifest.version = 42;
    await writeFile(taskPath, jsonText(record));
  }
  await writeFile(manifestPath, jsonText(manifest));
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getTask(source.task.id)).toBeTruthy();
  expect(readDod(target.bb.storage.database(), source.task.id)).toBeNull();
});
it.each([false, true])("imports a historical versioned DoD export produced by the previous implementation (paged=%s)", async paged => {
  const root = join(await directory(), "archive");
  await cp(join(import.meta.dirname, "fixtures", "historical-v42"), root, { recursive: true });
  const manifestPath = join(root, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  for (const id of manifest.taskIds) {
    const path = join(root, "tasks", `${id}.json`);
    const text = (await readFile(path, "utf8")).replace(/__SYNTHETIC_KEY_(\d+)__/g, (_match, number) => `${manifest.project.prefix}-${number}`);
    await writeFile(path, text);
  }
  expect(manifest.version).toBe(42);
  if (paged) {
    const id = manifest.taskIds[0];
    const path = join(root, "tasks", `${id}.json`);
    const pages = pageTask(id, await readFile(path));
    await writeFile(path, jsonText(pages.pointer));
    for (const [index, bytes] of pages.parts.entries()) {
      const page = join(root, partPath(id, index + 1));
      await mkdir(dirname(page), { recursive: true });
      await writeFile(page, bytes);
    }
    manifest.version = 40;
    manifest.recordVersion = 42;
    await writeFile(manifestPath, jsonText(manifest));
  }
  const target = setup();
  await importProject(target.bb, target.store, root, false);
  await importProject(target.bb, target.store, root, true);
  for (const id of manifest.taskIds) {
    expect(target.store.tasks.getTask(id)).toBeTruthy();
    expect(readDod(target.bb.storage.database(), id)).toBeNull();
  }
  if (paged) manifest.recordVersion = 41;
  else manifest.version = 41;
  await writeFile(manifestPath, jsonText(manifest));
  const refused = setup();
  await expect(importProject(refused.bb, refused.store, root, false)).rejects.toThrow(/historical versioned DoD record requires archive v42/i);
  expect(refused.store.tasks.getProject(manifest.project.id)).toBeUndefined();
  if (!paged) {
    manifest.version = 42;
    await writeFile(manifestPath, jsonText(manifest));
    const path = join(root, "tasks", `${manifest.taskIds[0]}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    record.dod.head.nextItemNumber = 1;
    await writeFile(path, jsonText(record));
    await expect(importProject(refused.bb, refused.store, root, false)).rejects.toThrow(/reuse an item id/);
    expect(refused.store.tasks.getProject(manifest.project.id)).toBeUndefined();
  }
});
it("applies staffing size limits to the historical v42 export and accepts it paged", async () => {
  const root = join(await directory(), "archive");
  await cp(join(import.meta.dirname, "fixtures", "historical-v42-staffing"), root, { recursive: true });
  const header = JSON.parse(await readFile(join(root, "project.json"), "utf8"));
  for (const id of header.taskIds) {
    const path = join(root, "tasks", `${id}.json`);
    const text = (await readFile(path, "utf8")).replace(/__SYNTHETIC_KEY_(\d+)__/g, (_match, number) => `${header.project.prefix}-${number}`);
    await writeFile(path, text);
  }
  const source = setup();
  const archive = await readProjectArchive(source.bb, undefined, root);
  expect(archive.manifest.version).toBe(42);
  const record = archive.records.find(entry => entry.staffing?.rounds.some(round => round.protocol === 2))!;
  expect(record.dod).toBeTruthy();
  record.comments.push({ ...record.comments[0]!, id: createUlid(), body: "x".repeat(TASK_MAX_BYTES) });
  const path = join(root, "tasks", `${record.task.id}.json`);
  const bytes = Buffer.from(jsonText(record));
  await writeFile(path, bytes);
  await expect(readProjectArchive(source.bb, undefined, root)).rejects.toThrow(/exceeds its size limit/);
  const pages = pageTask(record.task.id, bytes);
  await writeFile(path, jsonText(pages.pointer));
  for (const [index, part] of pages.parts.entries()) {
    const page = join(root, partPath(record.task.id, index + 1));
    await mkdir(dirname(page), { recursive: true });
    await writeFile(page, part);
  }
  const manifestPath = join(root, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.version = 40;
  manifest.recordVersion = 42;
  await writeFile(manifestPath, jsonText(manifest));
  await importProject(source.bb, source.store, root, false);
  expect(readDod(source.bb.storage.database(), record.task.id)).toBeNull();
});
it.each(["item", "evidence", "reason"] as const)("refuses export of stored secret-like %s without replacing the prior archive", async category => {
  const source = await seed();
  source.store.tasks.updateProject(source.project.id, { dodEnabled: "on" });
  const task = source.store.tasks.createTask({ projectId: source.project.id, title: "Enrolled", dodItems: ["First"] });
  const db = source.bb.storage.database();
  const id = readDod(db, task.id)!.items[0]!.id;
  if (category !== "item") {
    setDodChecked(db, source.store.tasks, task.id, id, true, "https://example.com/proof", "You");
    if (category === "reason") setDodChecked(db, source.store.tasks, task.id, id, false, "Reconsider", "You");
  }
  const out = join(await directory(), "archive");
  await exportProject(source.bb, source.store, source.project.id, out);
  const tree = async (directory: string, prefix = ""): Promise<Array<[string, string]>> => {
    const files: Array<[string, string]> = [];
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) files.push(...await tree(path, name));
      else files.push([name, (await readFile(path)).toString("base64")]);
    }
    return files;
  };
  const before = await tree(out);
  const secret = `sk-${"a".repeat(32)}`;
  if (category === "item") db.prepare("UPDATE task_dod_items SET text=? WHERE id=?").run(secret, id);
  else db.prepare("UPDATE comments SET body=body || ? WHERE task_id=? AND body LIKE ?").run(` ${secret}`, task.id, `Definition of done ${category === "evidence" ? "checked" : "unchecked"}%`);
  let message = "";
  try { await exportProject(source.bb, source.store, source.project.id, out); } catch (error) { message = String(error); }
  expect(message).toContain("secret detected");
  expect(message).not.toContain(secret);
  const after = await tree(out);
  expect(after).toEqual(before);
  expect(after.every(([, content]) => !Buffer.from(content, "base64").toString("utf8").includes(secret))).toBe(true);
  expect(await readdir(dirname(out))).toEqual(["archive"]);
});
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.dispose()));
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

function setup(seedPrevious?: typeof legacyBoard) {
  const faults: { write: boolean; promote: boolean; conflict: boolean; writeCalls: number; inject: null | { method: string; error: Error; remaining: number; calls: number } } = { write: false, promote: false, conflict: false, writeCalls: 0, inject: null };
  function inject(method: string) {
    const fault = faults.inject;
    if (fault?.method === method) {
      fault.calls++;
      if (fault.remaining-- > 0) throw fault.error;
    }
  }
  const io = { active: 0, peak: 0, blobs: 0, blobPeak: 0 };
  async function track(path: string) {
    const json = /\/tasks\/.*\.json$/.test(path);
    const blob = path.includes("/attachments/");
    if (json) io.peak = Math.max(io.peak, ++io.active);
    if (blob) io.blobPeak = Math.max(io.blobPeak, ++io.blobs);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (json) io.active--;
    if (blob) io.blobs--;
  }
  const { bb, harness } = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      files: {
        read: async ({ path }: { path: string }) => {
          inject("read");
          await track(path);
          const bytes = await readFile(path);
          const contentEncoding = isUtf8(bytes) ? "utf8" : "base64";
          return {
            path,
            content: bytes.toString(contentEncoding),
            contentEncoding,
            sizeBytes: bytes.length,
          };
        },
        write: async ({
          path,
          content,
          contentEncoding,
        }: {
          path: string;
          content: string;
          contentEncoding?: "base64" | "utf8";
        }) => {
          inject("write");
          faults.writeCalls++;
          if (faults.conflict) return { outcome: "conflict" };
          await track(path);
          if (
            faults.write &&
            path.includes("staging-") &&
            path.endsWith(".json")
          )
            throw new Error("Disk full");
          await mkdir(dirname(path), { recursive: true });
          await writeFile(
            path,
            Buffer.from(content, contentEncoding ?? "utf8"),
          );
          return { outcome: "written" };
        },
        mkdir: async ({ path }: { path: string }) => {
          inject("mkdir");
          await mkdir(path, { recursive: true });
          return { ok: true };
        },
        move: async ({
          sourcePath,
          destinationPath,
        }: {
          sourcePath: string;
          destinationPath: string;
        }) => {
          if (faults.promote && sourcePath.includes("staging-"))
            throw new Error("Rename failed");
          await rename(sourcePath, destinationPath);
          return { ok: true };
        },
        remove: async ({ path }: { path: string }) => {
          await rm(path, { recursive: true, force: true });
          return { ok: true };
        },
        listPaths: async ({ path }: { path: string }) => {
          inject("listPaths");
          const paths: Array<{
            name: string;
            path: string;
            kind: "file" | "directory";
          }> = [];
          const walk = async (directory: string) => {
            for (const entry of await readdir(directory, {
              withFileTypes: true,
            })) {
              const child = join(directory, entry.name);
              paths.push({
                name: entry.name,
                path: child,
                kind: entry.isDirectory() ? "directory" : "file",
              });
              if (entry.isDirectory()) await walk(child);
            }
          };
          try {
            await walk(path);
          } catch (error) {
            if (
              !(error instanceof Error) ||
              !("code" in error) ||
              error.code !== "ENOENT"
            )
              throw error;
          }
          return { paths, truncated: false };
        },
      },
    },
  });
  harnesses.push(harness);
  const fixture = seedPrevious?.(bb.storage.database());
  const store = createStore(bb);
  registerAttachments(bb, store.tasks);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  return { bb, harness, store, faults, io, fixture };
}

async function directory() {
  const path = await mkdtemp(join(tmpdir(), "tasks-archive-"));
  directories.push(path);
  return path;
}

async function seed() {
  const source = setup();
  const folder = source.store.tasks.createFolder({ name: "Work" });
  const project = source.store.tasks.createProject({
    name: "Archive project",
    prefix: "ARC",
    color: "purple",
    folderId: folder.id,
    linkedBbProjectId: "proj_original",
  });
  source.store.tasks.updateProject(project.id, { planning: "optional" });
  const epic = source.store.tasks.createTask({
    projectId: project.id,
    title: "Epic",
    type: "epic",
  });
  const task = source.store.tasks.createTask({
    projectId: project.id,
    title: "Mutable title",
    description: "# Markdown\n\nDetails",
    epicId: epic.id,
    dueDate: "2026-12-01",
    priority: "high",
  });
  const child = source.store.tasks.createTask({
    projectId: project.id,
    title: "Sub-task",
    parentTaskId: task.id,
  });
  const label = source.store.tasks.createLabel({
    projectId: project.id,
    name: "Feature",
    color: "green",
  });
  source.store.tasks.addTaskLabel(task.id, label.id);
  const comment = source.store.tasks.createComment({
    taskId: task.id,
    kind: "agent",
    authorName: "Worker",
    threadId: "thr_saved_worker",
    body: "Finished this part",
  });
  source.store.tasks.upsertTaskThread({
    taskId: task.id,
    threadId: "thr_saved_worker",
    title: "Worker thread",
    presetName: "Worker preset",
    liveStatus: "completed",
  });
  source.bb.storage
    .database()
    .prepare(
      "INSERT INTO task_key_aliases (prefix, number, task_id) VALUES (?, ?, ?)",
    )
    .run("OLD", 42, task.id);
  const attachment = await saveAttachmentFromBytes(
    source.store.tasks,
    Buffer.from([0, 255, 42, 7]),
    {
      taskId: task.id,
      fileName: "mutable-name.bin",
      mime: "application/octet-stream",
    },
  );
  const commentAttachment = await saveAttachmentFromBytes(
    source.store.tasks,
    Buffer.from("Comment artifact"),
    { commentId: comment.id, fileName: "report.txt" },
  );
  return {
    ...source,
    project,
    folder,
    epic,
    task,
    child,
    comment,
    attachment,
    commentAttachment,
  };
}

async function fileTree(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (path: string) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const next = join(path, entry.name);
      if (entry.isDirectory()) await walk(next);
      else
        files[relative(root, next)] = (await readFile(next)).toString("base64");
    }
  };
  await walk(root);
  return files;
}

describe("opt-in paged archives", () => {
  it("leaves default and opted-in small files identical, and reports headroom without paging", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    const { project, bb, store, task, harness } = source;
    const cli = (extra: string[]) => harness.runCli(["export", "--out", out, "--project", project.prefix, "--json", ...extra]);
    const initial = await cli([]);
    expect(initial.exitCode).toBe(0);
    const baseline = await fileTree(out);
    expect((await cli(["--page-large-task-records"])).stdout).toBe(initial.stdout);
    expect(await fileTree(out)).toEqual(baseline);

    const taskFile = `tasks/${task.id}.json`;
    const shell = JSON.parse((await readFile(join(out, taskFile))).toString("utf8"));
    shell.task.description = "";
    const overhead = Buffer.byteLength(jsonText(shell));
    const setBodySize = (target: number) => bb.storage.database().prepare("UPDATE tasks SET description=? WHERE id=?")
      .run(" ".repeat(target - overhead), task.id);
    for (const bytes of [TASK_MAX_BYTES / 2, TASK_MAX_BYTES / 2 + 1, TASK_MAX_BYTES]) {
      setBodySize(bytes);
      const withoutFlags = await cli([]);
      const unchanged = await fileTree(out);
      const report = await cli(["--task-record-headroom"]);
      expect(report.exitCode).toBe(0);
      expect(await fileTree(out)).toEqual(unchanged);
      expect(Buffer.from(unchanged[taskFile]!, "base64")).toHaveLength(bytes);
      expect(JSON.parse(withoutFlags.stdout)).not.toHaveProperty("taskRecordHeadroom");
      expect(JSON.parse(report.stdout).taskRecordHeadroom).toEqual({ projection: "full", cards: bytes === TASK_MAX_BYTES / 2
        ? []
        : [{ key: task.key, ordinaryBytes: bytes, ordinaryLimit: TASK_MAX_BYTES, ordinaryRemaining: TASK_MAX_BYTES - bytes,
          wholeBytes: bytes, wholeLimit: TASK_MAX_BYTES, wholeRemaining: TASK_MAX_BYTES - bytes,
          pageCount: 0, largestPageBytes: null, pageRemaining: null }] });
      expect((await cli(["--page-large-task-records"])).exitCode).toBe(0);
      expect(await fileTree(out)).toEqual(unchanged);
    }
    setBodySize(TASK_MAX_BYTES + 1);
    expect((await cli([])).exitCode).toBe(0);
    expect((await readFile(join(out, taskFile))).length).toBe(TASK_MAX_BYTES + 1);
    expect(await readdir(out)).not.toContain("task-pages");
    expect((await cli(["--page-large-task-records"])).exitCode).toBe(0);
    expect(JSON.parse(await readFile(join(out, taskFile), "utf8"))).toMatchObject({ layout: "paged-task.v1", bytes: TASK_MAX_BYTES + 1 });
  });

  it("exports the original bytes with a strict pointer, keeps old attachments and plans, and restores losslessly", async () => {
    const source = await seed();
    const db = source.bb.storage.database();
    const plans = createPlanStore(db, source.store.tasks);
    const author = { kind: "person", name: "Owner", threadId: null } as const;
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 0, body: "# Original plan", summary: "Draft", author });
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 1, body: "# Updated plan", summary: "Update", author });
    plans.save({ taskId: source.child.id, op: "replace", baseVersion: 0, body: "# Plan-only material", summary: "Draft", author });
    const planBody = "a".repeat(TASK_MAX_BYTES);
    db.prepare("UPDATE task_plan_versions SET body=? WHERE task_id=?").run(planBody, source.child.id);
    db.prepare("UPDATE task_plans SET body=? WHERE task_id=?").run(planBody, source.child.id);
    db.prepare("UPDATE comments SET body=? WHERE id=?").run("An old entry. ".repeat(85_000) + " Конец.", source.comment.id);

    const root = await directory();
    const legacy = join(root, "legacy"), out = join(root, "paged");
    await exportProject(source.bb, source.store, source.project.id, legacy);
    const result = await exportProject(source.bb, source.store, source.project.id, out, undefined, { pageLargeTaskRecords: true, taskRecordHeadroom: true });
    const name = `tasks/${source.task.id}.json`;
    const original = await readFile(join(legacy, name));
    const pointer = JSON.parse(await readFile(join(out, name), "utf8"));
    expect(pointer).toEqual({ layout: "paged-task.v1", taskId: source.task.id, bytes: original.length,
      sha256: createHash("sha256").update(original).digest("hex"), partCount: 2 });
    const parts = await Promise.all([1, 2].map(n => readFile(join(out, partPath(source.task.id, n)))));
    expect(parts.every(part => part.length <= TASK_MAX_BYTES)).toBe(true);
    expect(Buffer.concat(parts).equals(original)).toBe(true);
    const planHeavyPath = `tasks/${source.child.id}.json`;
    const planHeavy = await readFile(join(legacy, planHeavyPath));
    expect(planHeavy.length).toBeGreaterThan(TASK_MAX_BYTES);
    expect(planHeavy.length).toBeLessThan(8 * TASK_MAX_BYTES);
    expect((await readFile(join(out, planHeavyPath))).equals(planHeavy)).toBe(true);
    const legacyManifest = JSON.parse(await readFile(join(legacy, "project.json"), "utf8"));
    expect(JSON.parse(await readFile(join(out, "project.json"), "utf8")))
      .toEqual({ ...legacyManifest, version: 40, recordVersion: legacyManifest.version });
    expect(result.taskRecordHeadroom?.cards).toMatchObject([{ key: source.task.key, wholeBytes: original.length,
      pageCount: 2, largestPageBytes: TASK_MAX_BYTES, pageRemaining: 0 }]);
    expect(await readProjectArchive(source.bb, undefined, out)).toEqual(await readProjectArchive(source.bb, undefined, legacy));

    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const restored = join(root, "restored");
    await exportProject(target.bb, target.store, source.project.id, restored);
    expect((await readFile(join(restored, name))).equals(original)).toBe(true);
    expect((await readFile(join(restored, "attachments", source.commentAttachment.id))).toString()).toBe("Comment artifact");

    await exportProject(source.bb, source.store, source.project.id, out);
    expect(await fileTree(out)).toEqual(await fileTree(legacy));
    await exportProject(source.bb, source.store, source.project.id, out, undefined, { pageLargeTaskRecords: true });

    const tree = await fileTree(out);
    source.faults.promote = true;
    await expect(exportProject(source.bb, source.store, source.project.id, out, undefined, { pageLargeTaskRecords: true })).rejects.toThrow(/Rename failed/);
    expect(await fileTree(out)).toEqual(tree);
    source.faults.promote = false;
    await exportProject(source.bb, source.store, source.project.id, out, undefined, { pageLargeTaskRecords: true });
    expect(await fileTree(out)).toEqual(tree);
    db.prepare("UPDATE comments SET body=? WHERE id=?").run("Shortened.", source.comment.id);
    await exportProject(source.bb, source.store, source.project.id, out, undefined, { pageLargeTaskRecords: true });
    expect(await readdir(out)).not.toContain("task-pages");
    expect(JSON.parse(await readFile(join(out, "project.json"), "utf8")).version).toBe(legacyManifest.version);
  });

  it("refuses extra, missing, renamed, oversized and modified pages, and malformed pointers", async () => {
    const source = await seed();
    const { bb, store, project, task } = source;
    bb.storage.database().prepare("UPDATE tasks SET description=? WHERE id=?").run(" ".repeat(TASK_MAX_BYTES), task.id);
    const out = join(await directory(), "snapshot");
    await exportProject(bb, store, project.id, out, undefined, { pageLargeTaskRecords: true });
    const path = (n: number) => join(out, partPath(task.id, n));
    const read = () => readProjectArchive(bb, undefined, out);
    const first = await readFile(path(1));
    await writeFile(path(3), "unmanaged");
    await expect(read()).rejects.toThrow(/Unexpected archive page path/);
    await expect(exportProject(bb, store, project.id, out)).rejects.toThrow(/Unexpected archive page path/);
    await rm(path(3));
    await rename(path(2), path(3));
    await expect(read()).rejects.toThrow(/Missing archive page/);
    await rename(path(3), path(2));
    await rm(path(1));
    await expect(read()).rejects.toThrow(/Missing archive page/);
    await writeFile(path(1), Buffer.alloc(TASK_MAX_BYTES + 1, " "));
    await expect(read()).rejects.toThrow(/Archive file exceeds/);
    const changed = Buffer.from(first);
    changed[0] = 0x20;
    await writeFile(path(1), changed);
    await expect(read()).rejects.toThrow(/SHA-256 mismatch/);
    await writeFile(path(1), first);
    const pointerFile = join(out, "tasks", `${task.id}.json`);
    const exact = await readFile(pointerFile, "utf8");
    const { sha256, ...missing } = JSON.parse(exact);
    for (const malformed of [jsonText(missing), jsonText({ ...missing, sha256, extra: true }),
      exact.replace('"layout":', '"extra":null, "layout":'), exact.replace('"partCount":', '"partCount":2,"partCount":')]) {
      await writeFile(pointerFile, malformed);
      await expect(read()).rejects.toThrow(/Invalid page pointer/);
    }
    await writeFile(pointerFile, exact);
    const projectFile = join(out, "project.json");
    const manifest = JSON.parse(await readFile(projectFile, "utf8"));
    for (const invalid of [{ ...manifest, recordVersion: 40 }, { ...manifest, recordVersion: 49 }, { ...manifest, extra: true }]) {
      await writeFile(projectFile, jsonText(invalid));
      await expect(read()).rejects.toThrow();
    }
    await writeFile(projectFile, jsonText({ ...manifest, recordVersion: 38 }));
    expect((await read()).manifest.version).toBe(38);
    await writeFile(projectFile, jsonText(manifest));
    expect((await read()).records).toHaveLength(3);
  });
});

describe("project archives", () => {
  it("records project PR history from an imported link", async () => {
    const source = await seed();
    const now = new Date().toISOString();
    createGitSyncStore(source.bb.storage.database()).saveLink(prLinkSchema.parse({ repository: "owner/repo", number: 7, url: "https://github.com/owner/repo/pull/7", taskId: source.task.id, source: "manual", role: "delivers", part: null, confirmed: true, excluded: false, remoteId: null, createdAt: now, updatedAt: now }));
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const db = target.bb.storage.database();
    expect(db.prepare("SELECT first_linked_at FROM project_pr_history WHERE project_id=?").get(source.project.id)).toEqual({ first_linked_at: expect.any(String) });
    db.prepare("DELETE FROM task_pr_links WHERE task_id=?").run(source.task.id);
    const review = target.store.tasks.createTask({ projectId: source.project.id, title: "Review", status: "in_review" });
    expect(target.store.tasks.staleStatusFlags([review.id]).get(review.id)).toContain("no_open_pr");
  });
  it("ends a local pause when an import changes the status", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    source.store.tasks.updateTask(source.task.id, { status: "in_progress" });
    const db = source.bb.storage.database();
    startManualPause(db, source.task.id, "Waiting", 60_000, "thr_example");
    await importProject(source.bb, source.store, out, true);
    expect(db.prepare("SELECT end_reason,thread_id FROM pause_log WHERE task_id=? AND event='end'").get(source.task.id)).toEqual({ end_reason: "status_change", thread_id: "import" });
    expect(db.prepare("SELECT count(*) AS n FROM task_pauses WHERE task_id=?").get(source.task.id)).toEqual({ n: 0 });
  });
  it("writes a history entry for a status the import changed, and none when it changed nothing", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const entries = () => source.store.tasks.listComments(source.task.id).filter((comment) => comment.body.startsWith("Status changed to") && comment.body.endsWith("(archive import)")).map((comment) => [comment.authorName, comment.body]);
    const imported = source.store.tasks.getTask(source.task.id)!.status;
    await importProject(source.bb, source.store, out, true);
    expect(entries()).toEqual([]);
    source.store.tasks.updateTask(source.task.id, { status: imported === "done" ? "todo" : "done" });
    await importProject(source.bb, source.store, out, true);
    expect(source.store.tasks.getTask(source.task.id)!.status).toBe(imported);
    expect(entries()).toEqual([["Work Board", expect.stringMatching(/^Status changed to .+ by Work Board \(archive import\)$/)]]);
  });
  it("round-trips a check's verdict with its comment and rebuilds the held checks and rounds on import", async () => {
    const source = await seed();
    const structured = createStructuredStore(source.bb, source.store);
    const db = source.bb.storage.database();
    const ask = async (prompt: string, second: number) => {
      const { question } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: source.task.id, prompt, mode: "single", options: [] });
      db.prepare("UPDATE task_questions SET payload=json_set(payload, '$.createdAt', ?) WHERE id=?").run(new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(), question.id);
      return question;
    };
    const [first, second, third] = [await ask("Does one work?", 1), await ask("Does two work?", 2), await ask("Does three work?", 3)];
    await structured.handlers.answerQuestion({ questionId: first.id, revision: 1, selectedOptionIds: [first.options[1]!.id], answerText: "The button is cut off", authorName: "Owner" });
    db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at) VALUES (?, ?, ?)").run(source.project.id, "thr_manager", new Date().toISOString());
    const delegated = await structured.answerQuestionFromSession({ questionId: second.id, revision: 1, selectedOptionIds: [second.options[0]!.id], answerText: "Fine", authorName: "agent (thr_manager)" }, "thr_manager", "Please confirm the second check for me.");
    const flowOf = (store: ReturnType<typeof createStructuredStore>) => checkFlow(store.listQuestions(source.task.id)).chains.map((chain) => [chain.number, chain.headId, chain.round, chain.state]);
    const expected = [[1, first.id, 1, "problem"], [2, second.id, 1, "confirmed"], [3, third.id, 1, "held"]];
    expect(flowOf(structured)).toEqual(expected);
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    // The derived table is not part of the archive.
    expect(Object.keys(await fileTree(out)).join("\n")).not.toContain("task_question_holds");
    expect(JSON.stringify(Object.values(await fileTree(out)).map((content) => Buffer.from(content, "base64").toString()))).not.toContain("held_by");
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const restored = createStructuredStore(target.bb, target.store);
    expect(restored.listQuestions(source.task.id).find((question) => question.id === first.id)).toMatchObject({ selectedOptionIds: [first.options[1]!.id], answerText: "The button is cut off" });
    expect(restored.listQuestions(source.task.id).find((question) => question.id === second.id)).toMatchObject({ selectedOptionIds: [second.options[0]!.id], answerText: "Fine", answeredBy: "agent (thr_manager) for the owner" });
    expect(target.store.tasks.getComment(delegated.commentId!)?.body).toContain("Owner request:\n> Please confirm the second check for me.");
    expect(flowOf(restored)).toEqual(expected);
    expect(target.bb.storage.database().prepare("SELECT question_id, held_by FROM task_question_holds").all()).toEqual([{ question_id: third.id, held_by: first.id }]);
    // Importing again over the same card keeps the derived rows in step.
    await importProject(target.bb, target.store, out, true);
    expect(target.bb.storage.database().prepare("SELECT count(*) AS n FROM task_question_holds").get()).toEqual({ n: 1 });
  });

  it("round-trips questions, stable choice IDs, answers, evidence and templates, preserving conflicts", async () => {
    const source = await seed();
    const structured = createStructuredStore(source.bb, source.store);
    await structured.handlers.setTemplate({
      projectId: source.project.id,
      name: "task",
      body: "**Goal:** complete",
      labelId: null,
    });
    const { question } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
      taskId: source.task.id,
      prompt: "Which platforms?",
      mode: "multiple",
      allowOther: true,
      options: [
        {
          label: "macOS",
          recommended: true,
          recommendationReason: "Primary platform",
        },
        "Linux",
      ],
    });
    let { question: answered } = await structured.handlers.answerQuestion({
      questionId: question.id,
      selectedOptionIds: question.options.map((option) => option.id),
      revision: question.revision,
      authorName: "Owner",
      answerText: "Windows later",
    });
    const { question: reopened } = await structured.handlers.updateQuestion({
      questionId: question.id,
      revision: answered.revision,
      prompt: "Which delivery platforms?",
      mode: "multiple",
      options: question.options,
      reopen: true,
      authorName: "Editor",
    });
    answered = (
      await structured.handlers.answerQuestion({
        questionId: question.id,
        revision: reopened.revision,
        selectedOptionIds: question.options.map((option) => option.id),
        answerText: "Windows later",
        authorName: "Owner",
      })
    ).question;
    const comment = source.store.tasks.createComment({
      taskId: source.task.id,
      kind: "agent",
      authorName: "Reviewer",
      body: "Approved",
      evidence: {
        kind: "review",
        pr: 12,
        head: "a".repeat(40),
        verdict: "approve",
        thread: "thr_reviewer",
        recordedByThread: "thr_recorder",
        lens: "security",
      },
    });
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const restored = createStructuredStore(target.bb, target.store);
    expect(restored.listQuestions(source.task.id)).toEqual([answered]);
    expect(answered.history).toHaveLength(3);
    expect(answered.options[0]).toMatchObject({
      recommended: true,
      recommendationReason: "Primary platform",
    });
    expect(answered.history![0]!.options[0]).toMatchObject({
      recommended: true,
      recommendationReason: "Primary platform",
    });
    expect(answered.answerText).toBe("Windows later");
    expect(restored.listTemplates(source.project.id)).toEqual(
      structured.listTemplates(source.project.id),
    );
    expect(target.store.tasks.getComment(comment.id)).toEqual(comment);
    const again = join(await directory(), "again");
    await exportProject(target.bb, target.store, source.project.id, again);
    expect(await fileTree(again)).toEqual(await fileTree(out));
    await restored.handlers.answerQuestion({
      questionId: answered.id,
      selectedOptionIds: [],
      revision: answered.revision,
      authorName: "Other",
    });
    await expect(
      importProject(target.bb, target.store, out, false),
    ).rejects.toThrow("Import conflict");
    await importProject(target.bb, target.store, out, true);
    expect(restored.listQuestions(source.task.id)).toEqual([answered]);
    const path = join(out, "tasks", `${source.task.id}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    record.questions[0].options[0].label = "Renamed option";
    await writeFile(path, jsonText(record));
    await importProject(target.bb, target.store, out, true);
    expect(restored.listQuestions(source.task.id)[0]).toMatchObject({
      selectedOptionIds: answered.selectedOptionIds,
      options: [
        { id: answered.options[0]!.id, label: "Renamed option" },
        answered.options[1],
      ],
    });
    record.comments.find(
      (entry: { id: string }) => entry.id === comment.id,
    ).body = "Edited prior verdict";
    await writeFile(path, jsonText(record));
    await expect(
      importProject(target.bb, target.store, out, true),
    ).rejects.toThrow("append-only");
    expect(target.store.tasks.getComment(comment.id)).toEqual(comment);
  });

  it("imports legacy v1 archives without the new fields", async () => {
    const source = await seed();
    const out = join(await directory(), "legacy");
    await exportProject(source.bb, source.store, source.project.id, out);
    const manifestPath = join(out, "project.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    delete manifest.project.doneRequiresReview;
    delete manifest.project.doneFromStatuses;
    delete manifest.project.strictPlanning;
    delete manifest.project.specLabels;
    delete manifest.project.checkReadiness;
    manifest.version = 1;
    delete manifest.gitSync;
    delete manifest.project.statuses;
    delete manifest.templates;
    await writeFile(manifestPath, jsonText(manifest));
    for (const id of manifest.taskIds) {
      const path = join(out, "tasks", `${id}.json`);
      const record = JSON.parse(await readFile(path, "utf8"));
      delete record.questions;
      delete record.pullRequests;
      delete record.dependencies;
      await writeFile(path, jsonText(record));
    }
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(target.store.tasks.getTask(source.task.id)).toEqual(
      source.store.tasks.getTask(source.task.id),
    );
    const structured = createStructuredStore(target.bb, target.store);
    expect(structured.listQuestions(source.task.id)).toEqual([]);
    expect(structured.listTemplates(source.project.id)).toEqual([]);
  });
  it("imports v2 questions with defaults for custom answers and history", async () => {
    const source = await seed();
    const structured = createStructuredStore(source.bb, source.store);
    const { question } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
      taskId: source.task.id,
      prompt: "Legacy question",
      mode: "single",
      options: ["A", "B"],
    });
    const out = join(await directory(), "legacy-v2");
    await exportProject(source.bb, source.store, source.project.id, out);
    const path = join(out, "project.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    delete manifest.project.doneRequiresReview;
    delete manifest.project.doneFromStatuses;
    delete manifest.project.strictPlanning;
    delete manifest.project.specLabels;
    delete manifest.project.checkReadiness;
    manifest.version = 2;
    delete manifest.gitSync;
    for (const id of manifest.taskIds) { const taskFile = join(out, "tasks", `${id}.json`); const row = JSON.parse(await readFile(taskFile, "utf8")); delete row.pullRequests; delete row.dependencies; await writeFile(taskFile, jsonText(row)); }
    delete manifest.project.statuses;
    await writeFile(path, jsonText(manifest));
    const taskPath = join(out, "tasks", `${source.task.id}.json`);
    const record = JSON.parse(await readFile(taskPath, "utf8"));
    for (const field of ["allowOther", "answerText", "history"])
      delete record.questions[0][field];
    await writeFile(taskPath, jsonText(record));
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(
      createStructuredStore(target.bb, target.store).listQuestions(
        source.task.id,
      ),
    ).toEqual([{ ...question, allowOther: false }]);
  });

  it("round-trips a withdrawn question in v23 and refuses it in v22", async () => {
    const source = await seed();
    const h = createStructuredStore(source.bb, source.store).handlers;
    const { question } = await h.createQuestion({ taskId: source.task.id, kind: "decision", askedByThread: null, prompt: "Which layout?", options: ["A", "B"], mode: "single" });
    const withdrawn = await h.withdrawQuestion({ taskId: source.task.id, questionId: question.id, revision: 1, reason: "Review canceled", authorName: "Agent" });
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(createStructuredStore(target.bb, target.store).listQuestions(source.task.id)).toContainEqual(withdrawn.question);
    const path = join(out, "project.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    expect(manifest.version).toBe(30);
    delete manifest.project.doneRequiresReview;
    delete manifest.project.doneFromStatuses;
    delete manifest.project.strictPlanning;
    delete manifest.project.specLabels;
    delete manifest.project.checkReadiness;
    await writeFile(path, jsonText({ ...manifest, version: 22 }));
    await expect(importProject(target.bb, target.store, out, true)).rejects.toThrow("Withdrawn questions require archive v23");
  });

  it("exports withdrawn answered checks conditionally and keeps their decision reference without a live decision", async () => {
    const source = await seed();
    const taskId = source.task.id;
    const { handlers: h } = createStructuredStore(source.bb, source.store);
    const { question: check } = await h.createQuestion({ taskId, kind: "check", askedByThread: null, prompt: "Does the test page load?", options: [], mode: "single" });
    const { question: answered } = await h.answerQuestion({ questionId: check.id, revision: check.revision, selectedOptionIds: [check.options[0]!.id], authorName: "You" });
    const { question: pending } = await h.createQuestion({ taskId, kind: "decision", askedByThread: null, prompt: "Retire the requirement to check the test page?", options: ["Retire", "Keep"], mode: "single" });
    const { question: decision } = await h.answerQuestion({ questionId: pending.id, revision: pending.revision, selectedOptionIds: [pending.options[0]!.id], authorName: "You" });
    const ownerDecision = { id: decision.id, revision: decision.revision };
    const { question: withdrawn } = await h.withdrawQuestion({ taskId, questionId: check.id, revision: answered.revision, reason: "No longer needed", ownerDecision, authorName: "Agent" });
    await h.deleteQuestion({ questionId: decision.id, revision: decision.revision });
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const path = join(out, "project.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    expect(manifest.version).toBe(37);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(createStructuredStore(target.bb, target.store).listQuestions(taskId)).toEqual([withdrawn]);
    await writeFile(path, jsonText({ ...manifest, version: 36 }));
    await expect(importProject(target.bb, target.store, out, true)).rejects.toThrow("Withdrawn answered checks require archive v37");
  });

  it("keeps created-card records out of the archive without a version change and voids them on import", async () => {
    const source = await seed();
    const db = source.bb.storage.database();
    const split = source.store.tasks.createTask({ projectId: source.project.id, title: "Split card" });
    db.prepare("INSERT INTO card_provenance(id, source_id, target_id, project_id, creator_thread_id, source_tenure, created_at) VALUES ('rel_example', ?, ?, ?, 'thr_example', 'tenure_example', ?)")
      .run(source.task.id, split.id, source.project.id, new Date().toISOString());
    const everything = async (dir: string) => (await Promise.all([join(dir, "project.json"), join(dir, "tasks", `${source.task.id}.json`), join(dir, "tasks", `${split.id}.json`)].map((file) => readFile(file, "utf8")))).join("\n");
    // Without an answered withdrawal the version stays at the lower one, and a lower version still imports.
    const plain = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, plain);
    expect(JSON.parse(await readFile(join(plain, "project.json"), "utf8")).version).toBe(30);
    expect(await everything(plain)).not.toMatch(/rel_example|tenure_example|card_provenance|lead_tenure|creator_thread/);
    // With one, the version is the current high-water mark and nothing about the records is added.
    const taskId = source.task.id;
    const { handlers: h } = createStructuredStore(source.bb, source.store);
    const { question: check } = await h.createQuestion({ taskId, kind: "check", askedByThread: null, prompt: "Does the test page load?", options: [], mode: "single" });
    const { question: answered } = await h.answerQuestion({ questionId: check.id, revision: check.revision, selectedOptionIds: [check.options[0]!.id], authorName: "You" });
    const { question: pending } = await h.createQuestion({ taskId, kind: "decision", askedByThread: null, prompt: "Retire the requirement to check the test page?", options: ["Retire", "Keep"], mode: "single" });
    const { question: decision } = await h.answerQuestion({ questionId: pending.id, revision: pending.revision, selectedOptionIds: [pending.options[0]!.id], authorName: "You" });
    await h.withdrawQuestion({ taskId, questionId: check.id, revision: answered.revision, reason: "No longer needed", ownerDecision: { id: decision.id, revision: decision.revision }, authorName: "Agent" });
    const withdrawn = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, withdrawn);
    expect(JSON.parse(await readFile(join(withdrawn, "project.json"), "utf8")).version).toBe(ANSWERED_WITHDRAWAL_ARCHIVE_VERSION);
    expect(await everything(withdrawn)).not.toMatch(/rel_example|tenure_example|card_provenance|lead_tenure|creator_thread/);
    // Importing either card voids the local record before the imported rows apply; the record stays for display.
    await importProject(source.bb, source.store, plain, true);
    expect(db.prepare("SELECT voided_at FROM card_provenance WHERE id='rel_example'").get()).toMatchObject({ voided_at: expect.any(String) });
    // A new project database restores without any record.
    const target = setup();
    await importProject(target.bb, target.store, withdrawn, false);
    expect(target.bb.storage.database().prepare("SELECT COUNT(*) AS n FROM card_provenance").get()).toEqual({ n: 0 });
  });

  it("round-trips supersede links and refuses an import that would strand one", async () => {
    const source = await seed();
    const structured = createStructuredStore(source.bb, source.store);
    const ask = (prompt: string, supersedes?: { questionId: string; revision: number }) =>
      structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: source.task.id, prompt, mode: "single", options: [], ...(supersedes ? { supersedes } : {}) });
    const { question: old } = await ask("Does the page load?");
    await structured.handlers.answerQuestion({ questionId: old.id, revision: 1, selectedOptionIds: [], answerText: "Problem found", authorName: "Owner" });
    const { question: next } = await ask("Does the page load now?", { questionId: old.id, revision: 2 });
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const restored = createStructuredStore(target.bb, target.store);
    const imported = restored.listQuestions(source.task.id);
    expect(imported).toEqual(structured.listQuestions(source.task.id));
    expect(imported.map((question) => [question.supersedes, question.supersededBy])).toEqual([[undefined, next.id], [old.id, undefined]]);
    // An overwrite that drops the predecessor's link, from an archive without the successor, would strand the local successor.
    const path = join(out, "tasks", `${source.task.id}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    record.questions = record.questions.filter((question: { id: string }) => question.id !== next.id);
    delete record.questions[0].supersededBy;
    delete record.questions[0].supersededAt;
    await writeFile(path, jsonText(record));
    await expect(importProject(target.bb, target.store, out, true)).rejects.toThrow(`Question ${next.id} has a supersede link without its other end on the same card`);
    expect(restored.listQuestions(source.task.id)).toEqual(imported);
    // The links need v22; a v21 snapshot without them still imports.
    const manifestPath = join(out, "project.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    expect(manifest.version).toBe(30);
    delete manifest.project.doneRequiresReview;
    delete manifest.project.doneFromStatuses;
    delete manifest.project.strictPlanning;
    delete manifest.project.specLabels;
    delete manifest.project.checkReadiness;
    manifest.version = 21;
    await writeFile(manifestPath, jsonText(manifest));
    const linked = { ...record, questions: [{ ...record.questions[0], supersededBy: next.id, supersededAt: new Date().toISOString() }] };
    await writeFile(path, jsonText(linked));
    const refused = setup();
    await expect(importProject(refused.bb, refused.store, out, false)).rejects.toThrow("Question supersede links require archive v22");
    // Presence counts, whatever the value; a timestamp without its link is refused by the schema.
    for (const fields of [{ supersedes: next.id }, { supersededAt: "" }, { supersededAt: new Date().toISOString() }]) {
      await writeFile(path, jsonText({ ...record, questions: [{ ...record.questions[0], ...fields }] }));
      await expect(importProject(refused.bb, refused.store, out, false)).rejects.toThrow();
    }
    manifest.version = 22;
    await writeFile(manifestPath, jsonText(manifest));
    for (const fields of [{ supersededBy: next.id }, { supersededBy: next.id, supersededAt: "yesterday" }]) {
      await writeFile(path, jsonText({ ...record, questions: [{ ...record.questions[0], ...fields }] }));
      await expect(importProject(refused.bb, refused.store, out, false)).rejects.toThrow();
    }
    expect(refused.store.tasks.listProjects()).toEqual([]);
    manifest.version = 21;
    await writeFile(manifestPath, jsonText(manifest));
    await writeFile(path, jsonText(record));
    const legacy = setup();
    await importProject(legacy.bb, legacy.store, out, false);
    expect(createStructuredStore(legacy.bb, legacy.store).listQuestions(source.task.id).map((question) => question.id)).toEqual([old.id]);
  });

  describe("a check replaced across cards", () => {
    async function crossCard() {
      const source = await seed();
      const structured = createStructuredStore(source.bb, source.store);
      const second = source.store.tasks.createTask({ projectId: source.project.id, title: "Follow-up" });
      const third = source.store.tasks.createTask({ projectId: source.project.id, title: "Unrelated" });
      const [low, high] = [source.task.id, second.id].sort();
      source.bb.storage.database().prepare("INSERT INTO task_relations (task_id, related_task_id) VALUES (?, ?)").run(low, high);
      const ask = async (taskId: string, prompt: string, extra: object = {}) =>
        (await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId, prompt, mode: "single", options: [], ...extra })).question;
      const old = await ask(source.task.id, "Does the page load?");
      const rejected = (await structured.handlers.answerQuestion({
        questionId: old.id, revision: 1, selectedOptionIds: [old.options.find((option) => option.label === "Reject")!.id], answerText: "Does not load", authorName: "Owner",
      })).question;
      const { question: next } = await structured.handlers.createQuestion({
        kind: "check", askedByThread: null, taskId: second.id, prompt: "Does the follow-up load?", mode: "single", options: [], supersedes: { questionId: old.id, revision: rejected.revision, taskId: source.task.id },
      });
      const plain = await ask(third.id, "Does the list render?");
      const out = join(await directory(), "snapshot");
      await exportProject(source.bb, source.store, source.project.id, out);
      const read = async (id: string) => JSON.parse(await readFile(join(out, "tasks", `${id}.json`), "utf8"));
      const write = (id: string, record: unknown) => writeFile(join(out, "tasks", `${id}.json`), jsonText(record));
      const manifestPath = join(out, "project.json");
      const manifest = async () => JSON.parse(await readFile(manifestPath, "utf8"));
      const setManifest = async (change: (value: Record<string, unknown>) => void) => { const value = await manifest(); change(value); await writeFile(manifestPath, jsonText(value)); };
      return { ...source, structured, second, third, old: rejected, next, plain, out, read, write, manifest, setManifest };
    }

    it("writes v31 only for a snapshot that holds a cross-card link, and round-trips both ends", async () => {
      const f = await crossCard();
      expect((await f.manifest()).version).toBe(31);
      const target = setup();
      await importProject(target.bb, target.store, f.out, false);
      const restored = createStructuredStore(target.bb, target.store);
      expect(restored.listQuestions(f.task.id)).toEqual(f.structured.listQuestions(f.task.id));
      expect(restored.listQuestions(f.second.id)).toEqual(f.structured.listQuestions(f.second.id));
      expect(restored.listQuestions(f.task.id)[0]).toMatchObject({ supersededBy: f.next.id });
      expect(restored.listQuestions(f.second.id)[0]).toMatchObject({ supersedes: f.old.id });
      // A snapshot of a project without such a link stays v30.
      const plain = await seed();
      const again = join(await directory(), "snapshot");
      await exportProject(plain.bb, plain.store, plain.project.id, again);
      expect(JSON.parse(await readFile(join(again, "project.json"), "utf8")).version).toBe(30);
    });

    it("refuses a v30 archive that carries the link and malformed v31 graphs", async () => {
      const f = await crossCard();
      const fresh = setup();
      await f.setManifest((value) => { value.version = 30; });
      await expect(importProject(fresh.bb, fresh.store, f.out, false)).rejects.toThrow("question supersede links across cards require archive v31");
      expect(fresh.store.tasks.listProjects()).toEqual([]);
      await f.setManifest((value) => { value.version = 31; });
      const source = await f.read(f.task.id);
      const follow = await f.read(f.second.id);
      const attempts: Array<[string, () => Promise<void>, string | RegExp]> = [
        ["successor without its reciprocal", async () => { const copy = structuredClone(source); delete copy.questions[0].supersededBy; delete copy.questions[0].supersededAt; await f.write(f.task.id, copy); }, /without its other end/],
        ["predecessor that is not rejected", async () => {
          const copy = structuredClone(source);
          copy.questions[0].selectedOptionIds = []; copy.questions[0].answerText = null; copy.questions[0].answeredBy = null;
          await f.write(f.task.id, copy);
        }, /not a rejected check/],
        ["other end missing from the archive", async () => { const copy = structuredClone(follow); copy.questions = []; await f.write(f.second.id, copy); }, /without its other end/],
        ["question listed on two cards", async () => { const copy = structuredClone(follow); copy.questions.push(structuredClone(source.questions[0])); await f.write(f.second.id, copy); }, /duplicate question ID|belongs to another task/i],
        ["question owned by another task", async () => { const copy = structuredClone(follow); copy.questions[0].taskId = f.task.id; await f.write(f.second.id, copy); }, /belongs to another task/],
      ];
      for (const [name, change, message] of attempts) {
        await f.write(f.task.id, source);
        await f.write(f.second.id, follow);
        await change();
        const target = setup();
        await expect(importProject(target.bb, target.store, f.out, false), name).rejects.toThrow(message);
        expect(target.store.tasks.listProjects(), name).toEqual([]);
      }
    });

    it("checks the tracker's whole graph on import: an unrelated v30 record keeps local links, one that drops a link rolls back", async () => {
      const f = await crossCard();
      const target = setup();
      await importProject(target.bb, target.store, f.out, false);
      const local = createStructuredStore(target.bb, target.store);
      const before = [local.listQuestions(f.task.id), local.listQuestions(f.second.id), local.listQuestions(f.third.id)];
      const plain = await f.read(f.third.id);
      const source = await f.read(f.task.id);
      // An older snapshot of one unrelated card imports beside the intact local chain.
      await f.setManifest((value) => { value.version = 30; value.taskIds = [f.third.id]; });
      const manifest = await f.manifest();
      expect(manifest.taskIds).toEqual([f.third.id]);
      await f.write(f.third.id, { ...plain, task: { ...plain.task, title: "Renamed on import" } });
      await importProject(target.bb, target.store, f.out, true);
      expect(target.store.tasks.getTask(f.third.id)?.title).toBe("Renamed on import");
      expect(local.listQuestions(f.task.id)).toEqual(before[0]);
      expect(local.listQuestions(f.second.id)).toEqual(before[1]);
      // A v30 snapshot of a card whose cross-card question it does not carry keeps that local question and its link.
      const without = { ...structuredClone(source), questions: [], related: [] };
      without.task.title = "Renamed without its question";
      await f.write(f.task.id, without);
      await f.setManifest((value) => { value.taskIds = [f.task.id]; });
      await importProject(target.bb, target.store, f.out, true);
      expect(target.store.tasks.getTask(f.task.id)?.title).toBe("Renamed without its question");
      expect(local.listQuestions(f.task.id)).toEqual(before[0]);
      expect(local.listQuestions(f.second.id)).toEqual(before[1]);
      // A record that overwrites the predecessor without its link would strand the local successor: nothing of it is kept.
      const dropped = structuredClone(source);
      delete dropped.questions[0].supersededBy;
      delete dropped.questions[0].supersededAt;
      dropped.task.title = "Must not be written";
      dropped.related = [];
      await f.write(f.task.id, dropped);
      await f.setManifest((value) => { value.taskIds = [f.task.id]; });
      await expect(importProject(target.bb, target.store, f.out, true)).rejects.toThrow(`Question ${f.next.id} has a supersede link without its other end on the linked card`);
      expect(local.listQuestions(f.task.id)).toEqual(before[0]);
      expect(local.listQuestions(f.second.id)).toEqual(before[1]);
      expect(target.store.tasks.getTask(f.task.id)?.title).toBe("Renamed without its question");
    });
  });

  it("rejects foreign or invalid answers on import, even with overwrite", async () => {
    const source = await seed();
    const structured = createStructuredStore(source.bb, source.store);
    await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
      taskId: source.task.id,
      prompt: "Choose one",
      mode: "single",
      options: ["A", "B"],
    });
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const path = join(out, "tasks", `${source.task.id}.json`);
    const original = await readFile(path, "utf8");
    const target = setup();
    for (const mutation of ["owner", "single", "unknown", "secret"]) {
      const record = JSON.parse(original);
      const question = record.questions[0];
      if (mutation === "owner") question.taskId = source.child.id;
      if (mutation === "single")
        question.selectedOptionIds = question.options.map(
          (option: { id: string }) => option.id,
        );
      if (mutation === "unknown")
        question.selectedOptionIds = [source.child.id];
      if (mutation === "secret") question.prompt = "ghp_" + "a".repeat(36);
      await writeFile(path, jsonText(record));
      await expect(
        importProject(target.bb, target.store, out, true),
      ).rejects.toThrow();
      expect(target.store.tasks.listProjects()).toEqual([]);
    }
  });

  it("round-trips complete records and blobs by ID, with deterministic and idempotent output", async () => {
    const source = await seed();
    const root = await directory();
    const out = join(root, "export");
    const result = await exportProject(
      source.bb,
      source.store,
      source.project.id,
      out,
    );
    expect(result).toMatchObject({ tasks: 3, attachments: 2 });
    const first = await fileTree(out);
    expect(Object.keys(first).sort()).toEqual(
      [
        "project.json",
        ...[source.epic, source.task, source.child].map(
          (t) => `tasks/${t.id}.json`,
        ),
        ...[source.attachment, source.commentAttachment].map(
          (a) => `attachments/${a.id}`,
        ),
      ].sort(),
    );
    await exportProject(source.bb, source.store, source.project.id, out);
    expect(await fileTree(out)).toEqual(first);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(target.store.tasks.getTask(source.task.id)).toEqual(source.task);
    expect(target.store.tasks.getTask(source.child.id)).toEqual(source.child);
    expect(target.store.tasks.getProject(source.project.id)).toEqual(
      source.store.tasks.getProject(source.project.id),
    );
    expect(target.store.tasks.getTaskByKey("OLD-42")?.id).toBe(source.task.id);
    expect(target.store.tasks.listComments(source.task.id)).toEqual(
      source.store.tasks.listComments(source.task.id),
    );
    expect(target.store.tasks.listTaskThreads(source.task.id)).toEqual(
      source.store.tasks.listTaskThreads(source.task.id),
    );
    expect(
      (await readAttachmentContent(target.store.tasks, source.attachment.id))
        .content,
    ).toEqual(Buffer.from([0, 255, 42, 7]));
    const revision = target.bb.storage
      .database()
      .prepare("SELECT revision FROM task_list_revision")
      .get();
    await importProject(target.bb, target.store, out, false);
    expect(
      target.bb.storage
        .database()
        .prepare("SELECT revision FROM task_list_revision")
        .get(),
    ).toEqual(revision);
    const again = join(root, "restored-export");
    await exportProject(target.bb, target.store, source.project.id, again);
    expect(await fileTree(again)).toEqual(first);
    source.store.tasks.updateTask(source.task.id, { title: "Renamed task" });
    await exportProject(source.bb, source.store, source.project.id, out);
    expect(Object.keys(await fileTree(out)).sort()).toEqual(
      Object.keys(first).sort(),
    );
  });

  it("bounds concurrent task JSON reads and writes", async () => {
    const source = await seed();
    for (let i = 0; i < 9; i++) source.store.tasks.createTask({ projectId: source.project.id, title: `Task ${i}` });
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    await exportProject(source.bb, source.store, source.project.id, out);
    expect(source.io.peak).toBe(4);
    expect(source.io.blobPeak).toBe(1);
  });

  it("cleans replaced blobs after commit and preserves originals on rollback", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    const database = source.bb.storage.database();
    const root = dirname(database.prepare<[], { file: string }>("PRAGMA database_list").all()[0]!.file);
    const id = source.attachment.id;
    const original = source.store.tasks.getAttachment(id)!.blobPath;
    await exportProject(source.bb, source.store, source.project.id, out);
    await writeFile(join(root, original), Buffer.from([1, 2, 3, 4]));
    await expect(importProject(source.bb, source.store, out, false)).rejects.toThrow("Import conflict");
    expect(await readFile(join(root, original))).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(source.store.tasks.getAttachment(id)!.blobPath).toBe(original);
    await importProject(source.bb, source.store, out, true);
    const first = source.store.tasks.getAttachment(id)!.blobPath;
    expect(first).not.toBe(original);
    await expect(readFile(join(root, original))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(root, first), Buffer.from([5, 6, 7, 8]));
    await importProject(source.bb, source.store, out, true);
    const second = source.store.tasks.getAttachment(id)!.blobPath;
    expect(second).not.toBe(first);
    await expect(readFile(join(root, first))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, second))).toEqual(Buffer.from([0, 255, 42, 7]));
    database.prepare(`INSERT INTO attachments
      SELECT 'shared-blob-test', task_id, comment_id, file_name, mime, size_bytes, blob_path, is_image, created_at
      FROM attachments WHERE id = ?`).run(id);
    await writeFile(join(root, second), Buffer.from([9, 9, 9, 9]));
    await importProject(source.bb, source.store, out, true);
    expect(await readFile(join(root, second))).toEqual(Buffer.from([9, 9, 9, 9]));
  });

  it("rejects conflicting changes atomically and allows explicit overwrite without deleting omitted records", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    source.store.tasks.updateTask(source.task.id, {
      title: "Local newer title",
    });
    const localComment = source.store.tasks.createComment({
      taskId: source.task.id,
      kind: "user",
      authorName: "Local",
      body: "Keep this discussion",
    });
    const extra = source.store.tasks.createTask({
      projectId: source.project.id,
      title: "Not in snapshot",
    });
    await expect(
      importProject(source.bb, source.store, out, false),
    ).rejects.toThrow("Import conflict");
    expect(source.store.tasks.getTask(source.task.id)?.title).toBe(
      "Local newer title",
    );
    await importProject(source.bb, source.store, out, true);
    expect(source.store.tasks.getTask(source.task.id)?.title).toBe(
      source.task.title,
    );
    expect(source.store.tasks.getTask(extra.id)).toEqual(extra);
    expect(source.store.tasks.getComment(localComment.id)).toEqual(
      localComment,
    );
    expect(
      source.store.tasks.getProject(source.project.id)!.nextTaskNumber,
    ).toBeGreaterThan(extra.number);
  });

  it("imports new tasks and comments into an existing project without requiring overwrite", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const added = source.store.tasks.createTask({
      projectId: source.project.id,
      title: "Added later",
      epicId: source.epic.id,
    });
    const comment = source.store.tasks.createComment({
      taskId: source.task.id,
      kind: "user",
      authorName: "User",
      body: "New comment",
    });
    await exportProject(source.bb, source.store, source.project.id, out);
    await importProject(target.bb, target.store, out, false);
    expect(target.store.tasks.getTask(added.id)).toEqual(added);
    expect(target.store.tasks.getComment(comment.id)).toEqual(comment);
    expect(
      target.store.tasks.getProject(source.project.id)!.nextTaskNumber,
    ).toBeGreaterThan(added.number);
  });

  it("rolls back an import when a project prefix belongs to another project", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const target = setup();
    const existing = target.store.tasks.createProject({
      name: "Already here",
      prefix: "ARC",
      color: "blue",
    });
    await expect(
      importProject(target.bb, target.store, out, true),
    ).rejects.toThrow("UNIQUE constraint");
    expect(target.store.tasks.listProjects()).toEqual([existing]);
    expect(target.store.tasks.listTasks()).toEqual([]);
  });

  it.each(["write", "promote"] as const)(
    "keeps the previous export intact when %s fails",
    async (fault) => {
      const source = await seed();
      const out = join(await directory(), "snapshot");
      await exportProject(source.bb, source.store, source.project.id, out);
      const before = await fileTree(out);
      source.store.tasks.updateTask(source.task.id, { title: "New title" });
      source.faults[fault] = true;
      await expect(
        exportProject(source.bb, source.store, source.project.id, out),
      ).rejects.toThrow(fault === "write" ? "Disk full" : "Rename failed");
      expect(await fileTree(out)).toEqual(before);
    },
  );

  it("accepts a pre-created empty output directory", async () => {
    const source = await seed();
    const out = join(await directory(), "empty");
    await mkdir(out);
    await exportProject(source.bb, source.store, source.project.id, out);
    expect(
      (await readProjectArchive(source.bb, undefined, out)).records,
    ).toHaveLength(3);
  });

  it("refuses to replace directories with unmanaged files", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    await writeFile(join(out, "README.md"), "My file");
    await expect(
      exportProject(source.bb, source.store, source.project.id, out),
    ).rejects.toThrow("Unmanaged file");
    expect(await readFile(join(out, "README.md"), "utf8")).toBe("My file");
  });

  it("rejects damaged blobs, invalid IDs and invalid links without importing any records", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const target = setup();
    const blob = join(out, "attachments", source.attachment.id);
    const bytes = await readFile(blob);
    await writeFile(blob, "Damaged");
    await expect(
      importProject(target.bb, target.store, out, false),
    ).rejects.toThrow("integrity");
    expect(target.store.tasks.listProjects()).toEqual([]);
    await writeFile(blob, bytes);
    const manifestPath = join(out, "project.json");
    const originalManifest = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(originalManifest);
    manifest.taskIds = ["../../outside"];
    await writeFile(manifestPath, jsonText(manifest));
    await expect(
      importProject(target.bb, target.store, out, false),
    ).rejects.toThrow();
    expect(target.store.tasks.listProjects()).toEqual([]);
    await writeFile(manifestPath, originalManifest);
    const taskPath = join(out, "tasks", `${source.task.id}.json`);
    const record = JSON.parse(await readFile(taskPath, "utf8"));
    record.task.epicId = source.child.id;
    await writeFile(taskPath, jsonText(record));
    await expect(
      importProject(target.bb, target.store, out, false),
    ).rejects.toThrow("epic link");
    expect(target.store.tasks.listProjects()).toEqual([]);
    record.task.epicId = source.epic.id;
    record.attachments[0].mime = "text/html";
    record.attachments[0].isImage = true;
    await writeFile(taskPath, jsonText(record));
    await expect(
      importProject(target.bb, target.store, out, false),
    ).rejects.toThrow("Inline attachments");
    expect(target.store.tasks.listProjects()).toEqual([]);
  });

  it("rejects secrets in imported text even with overwrite enabled", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const target = setup();
    const taskPath = join(out, "tasks", `${source.task.id}.json`);
    const original = await readFile(taskPath, "utf8");
    const secret = "sk-proj-" + "a".repeat(80);
    for (const field of ["title", "description", "comment body"]) {
      const record = JSON.parse(original);
      if (field === "comment body") record.comments[0].body = secret;
      else record.task[field] = secret;
      await writeFile(taskPath, jsonText(record));
      await expect(
        importProject(target.bb, target.store, out, true),
      ).rejects.toThrow(`Cannot save ${field}`);
      expect(target.store.tasks.listProjects()).toEqual([]);
    }
  });

  it("keeps attachment IDs and links when restoring a missing local blob", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const old = source.store.tasks.getAttachment(source.attachment.id)!;
    const database = source.bb.storage
      .database()
      .prepare<[], { file: string }>("PRAGMA database_list")
      .all()[0]!;
    await rm(join(dirname(database.file), old.blobPath));
    await importProject(source.bb, source.store, out, true);
    expect(source.store.tasks.getAttachment(old.id)).toMatchObject({
      id: old.id,
      fileName: old.fileName,
      taskId: old.taskId,
    });
    expect(
      (await readAttachmentContent(source.store.tasks, old.id)).content,
    ).toEqual(Buffer.from([0, 255, 42, 7]));
  });

  it("merges new tasks through CLI and routes every archive file operation to the requested machine", async () => {
    const source = await seed();
    const out = join(await directory(), "snapshot");
    // The low-level export host is the same value resolved by the CLI's --machine path.
    await exportProject(
      source.bb,
      source.store,
      source.project.id,
      out,
      "host_export",
    );
    const target = setup();
    const result = await target.harness.runCli([
      "import",
      "--from",
      out,
      "--json",
    ]);
    expect(result, result.stderr).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      projectId: source.project.id,
      tasks: 3,
    });
    expect(
      source.harness.sdk.calls
        .filter((call) => call.path.startsWith("files."))
        .every(
          (call) =>
            (call.args[0] as { hostId: string }).hostId === "host_export",
        ),
    ).toBe(true);
    const exportResult = await target.harness.runCli([
      "export",
      "--project",
      source.project.id,
      "--out",
      join(dirname(out), "cli-export"),
      "--json",
    ]);
    expect(exportResult, exportResult.stderr).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(exportResult.stdout)).toMatchObject({
      tasks: 3,
      attachments: 2,
    });
  });
});

it("exports v17 typed questions and imports v16 owner tasks as plain tasks", async () => {
  const source = await seed();
  const structured = createStructuredStore(source.bb, source.store);
  await structured.handlers.createQuestion({ kind: "check", askedByThread: "thr_asker", taskId: source.task.id, prompt: "Validate?", mode: "single", options: [] });
  const out = join(await directory(), "v17");
  await exportProject(source.bb, source.store, source.project.id, out);
  const manifestPath = join(out, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  expect(manifest.version).toBe(30);
  expect(JSON.stringify(manifest)).not.toContain("report_type_routes");
  expect(JSON.stringify(manifest)).not.toContain("report_delivery_log");
  const path = join(out, "tasks", `${source.task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  expect(record.task).not.toHaveProperty("executionTarget");
  expect(record.task).not.toHaveProperty("requesterThreadId");
  expect(record.questions[0]).toMatchObject({ kind: "check", askedByThread: "thr_asker" });
  expect(record.questions[0]).not.toHaveProperty("verdict");
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(createStructuredStore(target.bb, target.store).listQuestions(source.task.id)).toEqual(structured.listQuestions(source.task.id));
  delete manifest.project.doneRequiresReview;
  delete manifest.project.doneFromStatuses;
  delete manifest.project.strictPlanning;
  delete manifest.project.specLabels;
  delete manifest.project.checkReadiness;
  manifest.version = 16;
  await writeFile(manifestPath, jsonText(manifest));
  record.task.executionTarget = "owner";
  record.task.requesterThreadId = "thr_legacy";
  delete record.questions[0].kind;
  delete record.questions[0].askedByThread;
  await writeFile(path, jsonText(record));
  const legacy = setup();
  await importProject(legacy.bb, legacy.store, out, false);
  expect(legacy.store.tasks.getTask(source.task.id)).toEqual(source.store.tasks.getTask(source.task.id));
  expect(createStructuredStore(legacy.bb, legacy.store).listQuestions(source.task.id)[0]).toMatchObject({ kind: "decision", askedByThread: null });
  expect(legacy.harness.sdk.callsTo("threads.send")).toHaveLength(0);
});


it("exports plans (v18+) with every version, refuses a differing local plan without --overwrite and ignores plans in older archives", async () => {
  const source = await seed();
  const author = { kind: "agent" as const, threadId: "thr_example", name: "agent (thr_example)" };
  const sourcePlans = createPlanStore(source.bb.storage.database(), source.store.tasks);
  const write = (plans: typeof sourcePlans, taskId: string, input: object) => plans.save({ taskId, summary: "Edit", author, ...input } as Parameters<typeof plans.save>[0]);
  write(sourcePlans, source.task.id, { op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\n- one\n" });
  write(sourcePlans, source.task.id, { op: "section", baseVersion: 1, section: "Steps", body: "## Steps\n- one\n- two\n" });
  sourcePlans.submit(source.task.id, author, "thr_reviewer");
  const out = join(await directory(), "plans-v18");
  await exportProject(source.bb, source.store, source.project.id, out);
  const manifestPath = join(out, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  expect(manifest.version).toBe(30);
  const recordPath = join(out, "tasks", `${source.task.id}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  expect(record.plan).toMatchObject({ format: "markdown", version: 2, state: "in_review", body: "# Plan\n\n## Steps\n- one\n- two\n", reviewer: { kind: "thread", threadId: "thr_reviewer" }, reviewVersion: 2 });
  expect(record.planReviews).toMatchObject([{ version: 2, reviewer: { kind: "thread", threadId: "thr_reviewer" }, outcome: "pending" }]);
  expect(record.plan.versions.map((version: { version: number; op: string }) => [version.version, version.op])).toEqual([[1, "create"], [2, "section"]]);
  expect(record.plan.versions[0].body).toBe("# Plan\n\n## Steps\n- one\n");

  const target = setup();
  await importProject(target.bb, target.store, out, false);
  const targetPlans = createPlanStore(target.bb.storage.database(), target.store.tasks);
  expect(targetPlans.capture(source.task.id)).toEqual(sourcePlans.capture(source.task.id));
  expect(targetPlans.captureReviews(source.task.id)).toEqual(sourcePlans.captureReviews(source.task.id));
  // The restored task logs (system comments) travel with it, and a second export is byte-identical.
  const again = join(await directory(), "plans-again");
  await exportProject(target.bb, target.store, source.project.id, again);
  expect(await readFile(join(again, "tasks", `${source.task.id}.json`), "utf8")).toBe(await readFile(recordPath, "utf8"));
  await importProject(target.bb, target.store, out, false);

  write(targetPlans, source.task.id, { op: "replace", baseVersion: 2, body: "# Local edit\n" });
  await expect(importProject(target.bb, target.store, out, false)).rejects.toThrow(/Import conflict: plan .* use --overwrite/);
  expect(targetPlans.head(source.task.id)?.version).toBe(3);
  await importProject(target.bb, target.store, out, true);
  expect(targetPlans.capture(source.task.id)).toEqual(sourcePlans.capture(source.task.id));
  expect(targetPlans.listVersions(source.task.id).versions).toHaveLength(2);

  // v17 archives have no plan key: they import and leave the local plan alone.
  delete manifest.project.doneRequiresReview;
  delete manifest.project.doneFromStatuses;
  delete manifest.project.strictPlanning;
  delete manifest.project.specLabels;
  delete manifest.project.checkReadiness;
  manifest.version = 17;
  await writeFile(manifestPath, jsonText(manifest));
  delete record.plan;
  delete record.planReviews;
  await writeFile(recordPath, jsonText(record));
  write(targetPlans, source.task.id, { op: "replace", baseVersion: 2, body: "# Newer local\n" });
  await importProject(target.bb, target.store, out, true);
  expect(targetPlans.get(source.task.id)?.requested.body).toBe("# Newer local\n");
  const fresh = setup();
  await importProject(fresh.bb, fresh.store, out, false);
  expect(createPlanStore(fresh.bb.storage.database(), fresh.store.tasks).head(source.task.id)).toBeNull();

  // v18 requires the key, older versions refuse real plan data, and a plan must be internally consistent.
  manifest.version = 18;
  await writeFile(manifestPath, jsonText(manifest));
  await expect(importProject(setup().bb, setup().store, out, false)).rejects.toThrow(/Archive v18 requires plan/);
  const { approvedVersion: _a, approvedAt: _t, scopeChangedAt: _c, recapBody: _h, recapRevision: _v, recapUpdatedAt: _u, recapUpdatedBy: _b, recapAckRevision: _ff, recapAckAt: _r, recapAckBy: _q, recapFirstAckAt: _g, recapBaselineBody: _bl, firstApprovedVersion: _f, recapGateApprovedRevision: _g1, recapGateApprovedAt: _g2, recapGateApprovedBy: _g3, recapRefreshRequired: _g4, recapChangesRevision: _g5, recapChangesComment: _g6, recapChangesAt: _g7, recapChangesBy: _g8, ...legacyPlan } = sourcePlans.capture(source.task.id)!;
  const inconsistent = { ...legacyPlan, version: 5 };
  await writeFile(recordPath, jsonText({ ...record, plan: inconsistent }));
  await expect(importProject(setup().bb, setup().store, out, false)).rejects.toThrow(/does not match its latest version/);
  manifest.version = 17;
  await writeFile(manifestPath, jsonText(manifest));
  await writeFile(recordPath, jsonText({ ...record, plan: sourcePlans.capture(source.task.id) }));
  await expect(importProject(setup().bb, setup().store, out, false)).rejects.toThrow(/require archive v18/);
});


it("exports v19 plan notes with their replies, refuses differing local notes without --overwrite and ignores notes in older archives", async () => {
  const source = await seed();
  const author = { kind: "agent" as const, threadId: "thr_example", name: "agent (thr_example)" };
  const person = { kind: "person" as const, threadId: null, name: "Owner" };
  const planStoreOf = (host: Awaited<ReturnType<typeof seed>>) => createPlanStore(host.bb.storage.database(), host.store.tasks);
  const notesOf = (host: Awaited<ReturnType<typeof seed>>) => createPlanNoteStore(host.bb.storage.database(), host.store.tasks, planStoreOf(host).head);
  const sourcePlans = planStoreOf(source);
  const sourceNotes = notesOf(source);
  sourcePlans.save({ taskId: source.task.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\n- one\n", summary: "First", author });
  sourceNotes.create({ taskId: source.task.id, kind: "comment", exact: "one", prefix: "Steps - ", suffix: "", headingPath: "Steps", body: "Say more.", authorName: "Owner" });
  sourceNotes.create({ taskId: source.task.id, kind: "general", body: "Add a rollback.", authorName: "Owner" });
  sourceNotes.sendFeedback(source.task.id, person);
  sourceNotes.reply({ taskId: source.task.id, number: 1, body: "Added detail.", addressed: true, author });
  const out = join(await directory(), "notes-v19");
  await exportProject(source.bb, source.store, source.project.id, out);
  const recordPath = join(out, "tasks", `${source.task.id}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  expect(record.planNotes.map((note: { number: number; state: string; taskId?: string }) => [note.number, note.state, note.taskId])).toEqual([[1, "addressed", undefined], [2, "sent", undefined]]);
  expect(record.planNotes[0]).toMatchObject({ kind: "comment", exact: "one", headingPath: "Steps", reply: "Added detail.", replyBy: author.name, addressedInVersion: 1, sentInVersion: 1 });

  const target = setup();
  await importProject(target.bb, target.store, out, false);
  const targetNotes = notesOf(target as never);
  expect(targetNotes.capture(source.task.id)).toEqual(sourceNotes.capture(source.task.id));
  const again = join(await directory(), "notes-again");
  await exportProject(target.bb, target.store, source.project.id, again);
  expect(await readFile(join(again, "tasks", `${source.task.id}.json`), "utf8")).toBe(await readFile(recordPath, "utf8"));
  await importProject(target.bb, target.store, out, false);

  targetNotes.create({ taskId: source.task.id, kind: "general", body: "Local note.", authorName: "Owner" });
  await expect(importProject(target.bb, target.store, out, false)).rejects.toThrow(/Import conflict: plan notes .* use --overwrite/);
  await importProject(target.bb, target.store, out, true);
  expect(targetNotes.capture(source.task.id)).toEqual(sourceNotes.capture(source.task.id));

  // v18 archives have no notes key: they import and leave local notes alone; v19 requires the key; older versions refuse notes.
  const manifestPath = join(out, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.project.doneRequiresReview;
  delete manifest.project.doneFromStatuses;
  delete manifest.project.strictPlanning;
  delete manifest.project.specLabels;
  delete manifest.project.checkReadiness;
  manifest.version = 18;
  await writeFile(manifestPath, jsonText(manifest));
  const { planNotes, ...withoutNotes } = record;
  // A v18 or v19 snapshot has no approved versions.
  delete withoutNotes.plan.approvedVersion;
  delete withoutNotes.plan.firstApprovedVersion;
  delete withoutNotes.plan.approvedAt;
  delete withoutNotes.plan.scopeQuestionId;
  delete withoutNotes.plan.scopeChangedAt;
  delete withoutNotes.plan.recapBody;
  delete withoutNotes.plan.recapRevision;
  delete withoutNotes.plan.recapUpdatedAt;
  delete withoutNotes.plan.recapUpdatedBy;
  delete withoutNotes.plan.recapAckRevision;
  delete withoutNotes.plan.recapAckAt;
  delete withoutNotes.plan.recapAckBy;
  delete withoutNotes.plan.recapFirstAckAt;
  await writeFile(recordPath, jsonText(withoutNotes));
  targetNotes.create({ taskId: source.task.id, kind: "general", body: "Newer local.", authorName: "Owner" });
  await importProject(target.bb, target.store, out, true);
  expect(targetNotes.list(source.task.id)).toHaveLength(3);
  manifest.version = 19;
  await writeFile(manifestPath, jsonText(manifest));
  await expect(importProject(setup().bb, setup().store, out, false)).rejects.toThrow(/Archive v19 requires planNotes/);
  manifest.version = 18;
  await writeFile(manifestPath, jsonText(manifest));
  await writeFile(recordPath, jsonText({ ...withoutNotes, planNotes }));
  await expect(importProject(setup().bb, setup().store, out, false)).rejects.toThrow(/Plan notes require archive v19/);
});


it("round-trips configurable project statuses, their order and custom task stages in v10", async () => {
  const source = await seed();
  const statuses: TaskStatusDefinition[] = DEFAULT_TASK_STATUSES.map((status) => ({ ...status }));
  statuses[2]!.name = "Development";
  statuses.splice(4, 0, { id: "in_testing", name: "In testing", icon: "testing", color: "steelblue" }, { id: "repair", name: "Repair" });
  const workflowPolicy = workflowPolicySchema.parse({ bugfixStatus: "repair" });
  // Planning off: an import that creates a planning project settles a Planning status, which this round trip does not cover.
  source.store.tasks.updateProject(source.project.id, { statuses, workflowPolicy, autoArchiveAfterDays: "14", planning: "off" });
  source.store.tasks.updateTask(source.task.id, { status: "in_testing" });
  source.bb.storage.database().prepare("INSERT OR IGNORE INTO task_activity_history(task_id) VALUES (?)").run(source.task.id);
  const out = join(await directory(), "statuses-v6");
  await exportProject(source.bb, source.store, source.project.id, out);
  const manifest = JSON.parse(await readFile(join(out, "project.json"), "utf8"));
  expect(manifest.version).toBe(30);
  expect(manifest.project.statuses).toEqual(statuses);
  expect(manifest.project).toMatchObject({ autoArchiveAfterDays: "14" });
  expect(manifest.project).not.toHaveProperty("staleIdleMinutes");
  expect(manifest.project).not.toHaveProperty("statusNotifications");
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getProject(source.project.id)?.statuses).toEqual(statuses);
  expect(target.store.tasks.getProject(source.project.id)?.workflowPolicy).toEqual(workflowPolicy);
  expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ autoArchiveAfterDays: "14" });
  expect(target.store.tasks.getTask(source.task.id)?.status).toBe("in_testing");
  expect(target.bb.storage.database().prepare("SELECT task_id FROM task_activity_history WHERE task_id=?").get(source.task.id)).toBeDefined();
  const again = join(await directory(), "again");
  await exportProject(target.bb, target.store, source.project.id, again);
  expect(await readFile(join(again, "project.json"), "utf8")).toBe(await readFile(join(out, "project.json"), "utf8"));
  for (const id of manifest.taskIds) expect(await readFile(join(again, "tasks", `${id}.json`), "utf8")).toBe(await readFile(join(out, "tasks", `${id}.json`), "utf8"));
  // Earlier exporters could already write status metadata under v8.
  delete manifest.project.doneRequiresReview;
  delete manifest.project.doneFromStatuses;
  delete manifest.project.strictPlanning;
  delete manifest.project.specLabels;
  delete manifest.project.checkReadiness;
  manifest.version = 8;
  for (const id of manifest.taskIds) { const taskFile = join(out, "tasks", `${id}.json`); const row = JSON.parse(await readFile(taskFile, "utf8")); delete row.dependencies; await writeFile(taskFile, jsonText(row)); }
  delete manifest.project.autoArchiveAfterDays;
  // Older exporters wrote two settings that were removed since; an import reads and drops them.
  Object.assign(manifest.project, { staleIdleMinutes: "120", statusNotifications: "all" });
  await writeFile(join(out, "project.json"), jsonText(manifest));
  const legacy = setup();
  await importProject(legacy.bb, legacy.store, out, false);
  expect(legacy.store.tasks.getProject(source.project.id)?.statuses).toEqual(statuses);
  expect(legacy.store.tasks.getProject(source.project.id)).toMatchObject({ autoArchiveAfterDays: "off" });
  expect(legacy.store.tasks.getProject(source.project.id)).not.toHaveProperty("staleIdleMinutes");
  expect(legacy.store.tasks.getProject(source.project.id)).not.toHaveProperty("statusNotifications");
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ autoArchiveAfterDays: "14" });
  delete manifest.project.statuses[4].icon;
  delete manifest.project.statuses[4].color;
  await writeFile(join(out, "project.json"), jsonText(manifest));
  const plainLegacy = setup();
  await importProject(plainLegacy.bb, plainLegacy.store, out, false);
  expect(plainLegacy.store.tasks.getProject(source.project.id)?.statuses).toEqual(manifest.project.statuses);
  const prior = target.store.tasks.getProject(source.project.id);
  manifest.project.statuses = DEFAULT_TASK_STATUSES;
  await writeFile(join(out, "project.json"), jsonText(manifest));
  await expect(importProject(target.bb, target.store, out, true)).rejects.toThrow(/status not defined/);
  expect(target.store.tasks.getProject(source.project.id)).toEqual(prior);
  if (process.env.TASKS_PLUS_SAMPLE_DIR) await exportProject(source.bb, source.store, source.project.id, process.env.TASKS_PLUS_SAMPLE_DIR);
});

it.each(["tasks-plus", "agent-board"])("imports %s archives and upgrades attachment URLs without losing blobs", async (sourcePlugin) => {
  const source = await seed();
  const out = join(await directory(), "legacy");
  const oldUrl = `/api/v1/plugins/${sourcePlugin}/http/attachments/download?attachmentId=${source.attachment.id}`;
  source.store.tasks.updateTask(source.task.id, { description: `[Artifact](${oldUrl})` });
  await exportProject(source.bb, source.store, source.project.id, out);
  const path = join(out, "project.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.format = `bb-${sourcePlugin}`;
  await writeFile(path, jsonText(manifest));
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getTask(source.task.id)?.description).toBe(`[Artifact](${oldUrl.replace(sourcePlugin, "work-board")})`);
  expect((await readAttachmentContent(target.store.tasks, source.attachment.id)).content).toEqual(Buffer.from([0, 255, 42, 7]));
});

// Reconstruct a legacy snapshot with the schedule metadata omitted by v25.
async function legacySnapshot(version: 23 | 24) {
  const fixtures = join(process.cwd(), "archive/fixtures/retired-schedules");
  const f = JSON.parse(await readFile(join(fixtures, `v${version}-fixture.json`), "utf8")) as ReturnType<typeof legacyBoard>;
  const source = setup(db => legacyBoard(db, f));
  const out = join(await directory(), "legacy");
  await cp(join(fixtures, `v${version}`), out, { recursive: true });
  return { source, f, out };
}

describe("retired schedule archives", () => {
  it.each([23, 24] as const)("reads v%i without restoring or resetting history", async version => {
    const { source, f, out } = await legacySnapshot(version);
    for (const overwrite of [false, true]) {
      for (const target of [setup(), source]) {
        const db = target.bb.storage.database();
        const before = scheduleHistory(db);
        const archive = await readProjectArchive(target.bb, undefined, out);
        // Exercise the restore transaction as a dry run, including its conflict checks.
        const original = target.store.tasks.getTask(f.template);
        expect(() => target.store.transaction(() => {
          restoreProject(target.bb, target.store, archive, new Map(), overwrite);
          expect(scheduleHistory(db)).toEqual(before);
          throw new Error("Rollback preview");
        })).toThrow("Rollback preview");
        expect(target.store.tasks.getTask(f.template)).toEqual(original);
        await importProject(target.bb, target.store, out, overwrite);
        expect(target.store.tasks.getTaskByKey("EXA-1")).toEqual(source.store.tasks.getTask(f.template));
        for (const id of [f.once, f.expired]) {
          expect(target.store.tasks.getTask(id)).toEqual(source.store.tasks.getTask(id));
        }
        expect(target.store.tasks.listTasks({ projectId: f.projectId })).toHaveLength(6);
        expect(scheduleHistory(db)).toEqual(before);
      }
    }
  });

  it("restores both current snapshots in either order after direct and family moves", async () => {
    const source = setup(legacyBoard);
    const f = source.fixture!;
    const targetProject = source.store.tasks.createProject({ prefix: "DST", name: "Destination", color: "blue" });
    source.store.tasks.moveTaskToProject(f.pending, targetProject.id);
    source.store.tasks.moveTaskToProject(f.parent, targetProject.id);
    const paths = [];
    for (const id of [f.projectId, targetProject.id]) {
      const path = join(await directory(), "snapshot");
      await exportProject(source.bb, source.store, id, path);
      const manifest = JSON.parse(await readFile(join(path, "project.json"), "utf8"));
      expect(manifest.version).toBe(30);
      for (const key of ["schedules", "scheduleSources", "scheduleRuns"]) expect(manifest).not.toHaveProperty(key);
      paths.push(path);
    }
    for (const order of [paths, [...paths].reverse()]) {
      const target = setup();
      for (const path of order) await importProject(target.bb, target.store, path, false);
      for (const id of [f.template, f.pending, f.completed, f.parent, f.once, f.expired]) expect(target.store.tasks.getTask(id)).toEqual(source.store.tasks.getTask(id));
      expect(scheduleHistory(target.bb.storage.database())).toEqual([[], [], []]);
    }
  });

  it.each([
    ["a template that belongs to another schedule", (m: any) => { m.scheduleSources.find((s: any) => s.role === "template").scheduleId = "00000000-0000-4000-8000-000000000001"; }],
    ["a schedule without its template source", (m: any) => { m.scheduleSources = m.scheduleSources.filter((s: any) => s.role !== "template"); }],
    ["a source for an unknown task", (m: any) => { m.scheduleSources[0].taskId = "task_missing"; }],
    ["a run from another project", (m: any) => { m.scheduleRuns[0].projectId = "other_project"; }],
    ["a run linked to an unrelated task", (m: any) => { m.scheduleRuns[0].taskId = m.taskIds.find((id: string) => !m.scheduleSources.some((s: any) => s.taskId === id)); }],
    ["a source that disagrees with its retained run", (m: any) => { m.scheduleSources.find((s: any) => s.runId).occurrenceKey = "slot:other"; }],
    ["duplicate occurrence keys", (m: any) => { m.scheduleRuns[1].occurrenceKey = m.scheduleRuns[0].occurrenceKey; m.scheduleRuns[1].scheduleId = m.scheduleRuns[0].scheduleId; }],
  ])("rejects %s before changing existing project data", async (_name, tamper) => {
    const { f, out } = await legacySnapshot(24);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    target.store.tasks.updateTask(f.parent, { title: "Local edit" });
    const before = target.store.tasks.listTasks({ projectId: f.projectId });
    const path = join(out, "project.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    tamper(manifest);
    await writeFile(path, jsonText(manifest));
    await expect(importProject(target.bb, target.store, out, true)).rejects.toThrow();
    expect(target.store.tasks.listTasks({ projectId: f.projectId })).toEqual(before);
  });

});

it("round-trips v16 current state and imports v15 without it", async () => {
  const source = await seed();
  source.store.tasks.updateTask(source.task.id, { progressNote: "Ready for review", authorName: "thr_responsible" });
  const db = source.bb.storage.database();
  db.prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?, 'info', 'manager')").run(source.project.id);
  db.prepare("INSERT INTO report_delivery_log(report_id,created_at,project_id,task_id,task_key,sender,kind,incident,route,target_role,target_thread,mode,outcome,reason) VALUES ('r','2026-01-01',?,?,?,'thr_example','info',0,'manager','manager','thr_manager','queue','sent','delivered')").run(source.project.id, source.task.id, source.task.key);
  const out = join(await directory(), "progress-v16");
  await exportProject(source.bb, source.store, source.project.id, out);
  const manifestPath = join(out, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  expect(manifest.version).toBe(30);
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getTask(source.task.id)).toEqual(source.store.tasks.getTask(source.task.id));
  delete manifest.project.doneRequiresReview;
  delete manifest.project.doneFromStatuses;
  delete manifest.project.strictPlanning;
  delete manifest.project.specLabels;
  delete manifest.project.checkReadiness;
  manifest.version = 15;
  await writeFile(manifestPath, jsonText(manifest));
  for (const id of manifest.taskIds) {
    const path = join(out, "tasks", `${id}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    delete record.task.progressNote;
    delete record.task.progressUpdatedAt;
    delete record.task.progressUpdatedBy;
    await writeFile(path, jsonText(record));
  }
  const legacy = setup();
  await importProject(legacy.bb, legacy.store, out, false);
  expect(legacy.store.tasks.getTask(source.task.id)).toMatchObject({ progressNote: null, progressKind: null, progressUpdatedAt: null, progressUpdatedBy: null });
  expect(legacy.bb.storage.database().prepare("SELECT * FROM report_type_routes").all()).toEqual([]);
  expect(legacy.bb.storage.database().prepare("SELECT * FROM report_delivery_log").all()).toEqual([]);
});

it("round-trips typed current state in archive v44", async () => {
  const source = await seed();
  source.store.tasks.updateTask(source.task.id, { progressNote: "Ready", authorName: "thr_example" });
  source.bb.storage.database().prepare("UPDATE tasks SET progress_kind='ready' WHERE id=?").run(source.task.id);
  const out = join(await directory(), "progress-v44");
  await exportProject(source.bb, source.store, source.project.id, out);
  const manifest = JSON.parse(await readFile(join(out, "project.json"), "utf8"));
  expect(manifest.version).toBe(44);
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getTask(source.task.id)?.progressKind).toBe("ready");
  const taskFile = join(out, "tasks", `${source.task.id}.json`);
  const record = JSON.parse(await readFile(taskFile, "utf8"));
  record.task.progressKind = "invalid!";
  await writeFile(taskFile, jsonText(record));
  await expect(readProjectArchive(source.bb, undefined, out)).rejects.toThrow();
});

describe("archive v20: reviewers, review history and planning", () => {
  const authorA = { kind: "agent" as const, threadId: "thr_example", name: "agent (thr_example)" };
  const reviewerA = { kind: "agent" as const, threadId: "thr_reviewer_a", name: "agent (thr_reviewer_a)" };
  const owner = { kind: "person" as const, threadId: null, name: "Owner" };

  /** A task whose plan went through two reviewers on the same version, with a reviewer note that was sent. */
  async function reviewed() {
    const source = await seed();
    const db = source.bb.storage.database();
    const plans = createPlanStore(db, source.store.tasks);
    const notes = createPlanNoteStore(db, source.store.tasks, plans.head);
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\n- one\n", summary: "Plan", author: authorA });
    plans.submit(source.task.id, authorA, "thr_reviewer_a");
    notes.createByReviewer({ taskId: source.task.id, by: reviewerA, version: 1, body: "Say more.", quote: "one" });
    plans.submit(source.task.id, authorA, "thr_reviewer_b");
    return { ...source, db, plans, notes };
  }
  /** Rewrites an exported v20 snapshot as a v19 one: no planning, reviewers, review history or note authors; legacy notes are resolved. */
  async function toV19(out: string) {
  const manifestPath = join(out, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.project.doneRequiresReview;
  delete manifest.project.doneFromStatuses;
  delete manifest.project.strictPlanning;
  delete manifest.project.specLabels;
  delete manifest.project.checkReadiness;
  manifest.version = 19;
  delete manifest.project.planning;
  await writeFile(manifestPath, jsonText(manifest));
  for (const id of manifest.taskIds) {
    const path = join(out, "tasks", `${id}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    delete record.planReviews;
    if (record.plan) {
      delete record.plan.reviewer;
      delete record.plan.reviewVersion;
      delete record.plan.approvedVersion;
      delete record.plan.firstApprovedVersion;
      delete record.plan.approvedAt;
      delete record.plan.scopeQuestionId;
      delete record.plan.scopeChangedAt;
      delete record.plan.recapBody;
      delete record.plan.recapRevision;
      delete record.plan.recapUpdatedAt;
      delete record.plan.recapUpdatedBy;
      delete record.plan.recapAckRevision;
      delete record.plan.recapAckAt;
      delete record.plan.recapAckBy;
      delete record.plan.recapFirstAckAt;
      record.plan.state = "in_review";
    }
    for (const note of record.planNotes ?? []) {
      delete note.authorKind;
      delete note.authorThread;
      // An old owner's draft would block the owner's approval; the legacy note here is already resolved.
      note.state = "resolved";
      note.sentInVersion = 1;
      note.sentAt = note.createdAt;
    }
    await writeFile(path, jsonText(record));
  }
  }

  const exported = async (source: Awaited<ReturnType<typeof seed>>, name: string) => {
    const out = join(await directory(), name);
    await exportProject(source.bb, source.store, source.project.id, out);
    return out;
  };

  it("round-trips an off project with its setting, plans, notes with their authors, and both reviewers' attempts", async () => {
    const source = await reviewed();
    source.store.tasks.updateProject(source.project.id, { planning: "off" });
    const out = await exported(source, "v20-off");
    const record = JSON.parse(await readFile(join(out, "tasks", `${source.task.id}.json`), "utf8"));
    expect(JSON.parse(await readFile(join(out, "project.json"), "utf8")).project.planning).toBe("off");
    expect(record.plan.reviewer).toEqual({ kind: "thread", threadId: "thr_reviewer_b" });
    expect(record.planNotes[0]).toMatchObject({ authorKind: "thread", authorThread: "thr_reviewer_a" });
    expect(record.planReviews.map((review: { reviewer: { threadId: string }; outcome: string }) => [review.reviewer.threadId, review.outcome])).toEqual([["thr_reviewer_a", "reassigned"], ["thr_reviewer_b", "pending"]]);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(target.store.tasks.getProject(source.project.id)!.planning).toBe("off");
    const targetPlans = createPlanStore(target.bb.storage.database(), target.store.tasks);
    expect(targetPlans.capture(source.task.id)).toEqual(source.plans.capture(source.task.id));
    expect(targetPlans.captureReviews(source.task.id)).toEqual(source.plans.captureReviews(source.task.id));
    expect(createPlanNoteStore(target.bb.storage.database(), target.store.tasks, targetPlans.head).capture(source.task.id)).toEqual(source.notes.capture(source.task.id));
    // A second export of the imported project is byte-identical.
    const again = join(await directory(), "v20-again");
    await exportProject(target.bb, target.store, source.project.id, again);
    expect(await readFile(join(again, "tasks", `${source.task.id}.json`), "utf8")).toBe(await readFile(join(out, "tasks", `${source.task.id}.json`), "utf8"));
  });

  it("never changes the planning of an existing project, or when and from what it changed, with or without --overwrite", async () => {
    const source = await reviewed();
    source.store.tasks.updateProject(source.project.id, { planning: "off" });
    const out = await exported(source, "v20-keep");
    // The snapshot carries the change record, and a fresh import takes it.
    const snapshot = JSON.parse(await readFile(join(out, "project.json"), "utf8")).project;
    expect(snapshot).toMatchObject({ planning: "off", planningPrevious: "optional", planningChangedAt: expect.any(String) });
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ planning: "off", planningPrevious: "optional", planningChangedAt: snapshot.planningChangedAt });
    target.store.tasks.updateProject(source.project.id, { planning: "required" });
    const local = target.store.tasks.getProject(source.project.id)!;
    expect(local.planningPrevious).toBe("off");
    await importProject(target.bb, target.store, out, false);
    expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ planning: "required", planningPrevious: "off", planningChangedAt: local.planningChangedAt });
    await importProject(target.bb, target.store, out, true);
    expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ planning: "required", planningPrevious: "off", planningChangedAt: local.planningChangedAt });
  });

  it("refuses, before writing anything, a v19 overwrite that would rewind a plan below its local review history, and a v20 round trip still works", async () => {
    const source = await reviewed();
    const out = await exported(source, "v19-rewind");
    await toV19(out);
    // Locally the plan moved on to v2 and was submitted again.
    source.plans.save({ taskId: source.task.id, op: "replace", baseVersion: 1, body: "# Plan\n\n## Steps\n- one\n- two\n", summary: "Second", author: authorA });
    source.plans.submit(source.task.id, authorA, "thr_reviewer_b");
    const history = source.plans.captureReviews(source.task.id);
    expect(history.map((review) => review.version)).toEqual([1, 1, 2]);
    await expect(importProject(source.bb, source.store, out, true)).rejects.toThrow(/would be rewound to v1.*review history refers to v2/);
    expect(source.plans.head(source.task.id)?.version).toBe(2);
    expect(source.plans.captureReviews(source.task.id)).toEqual(history);
    const again = await exported(source, "v20-after-refusal");
    const target = setup();
    await importProject(target.bb, target.store, again, false);
    expect(createPlanStore(target.bb.storage.database(), target.store.tasks).captureReviews(source.task.id)).toEqual(history);
  });

  describe("planning status and open decisions", () => {
    const editProject = async (out: string, edit: (manifest: Record<string, any>) => void) => {
      const path = join(out, "project.json");
      const manifest = JSON.parse(await readFile(path, "utf8"));
      edit(manifest);
      await writeFile(path, jsonText(manifest));
    };
    const projectRow = (bb: { storage: { database(): ReturnType<typeof setup>["bb"]["storage"]["database"] extends () => infer D ? D : never } }, id: string) =>
      bb.storage.database().prepare("SELECT statuses, workflow_policy FROM projects WHERE id = ?").get(id);

    it("reads a v20 snapshot with a pending thread review and an open decision as paused, with no stored fields, and its last answer sends the resume wake", async () => {
      const source = await reviewed();
      await createStructuredStore(source.bb, source.store).handlers.createQuestion({ taskId: source.task.id, kind: "decision", askedByThread: null, prompt: "Which one?", steps: [], options: ["A", "B"], mode: "single" });
      const out = await exported(source, "v20-paused");
      await editProject(out, (manifest) => {
        delete manifest.project.doneRequiresReview;
        delete manifest.project.doneFromStatuses;
        delete manifest.project.strictPlanning;
        delete manifest.project.specLabels;
        delete manifest.project.checkReadiness;
        manifest.version = 20;
        delete manifest.project.archiveThreadsOnClose;
        delete manifest.project.archiveReviewerOnApproval;
      });
      const recordPath = join(out, "tasks", `${source.task.id}.json`);
      const record = JSON.parse(await readFile(recordPath, "utf8"));
      delete record.plan.approvedVersion;
      delete record.plan.firstApprovedVersion;
      delete record.plan.approvedAt;
      delete record.plan.scopeQuestionId;
      delete record.plan.scopeChangedAt;
      delete record.plan.recapBody;
      delete record.plan.recapRevision;
      delete record.plan.recapUpdatedAt;
      delete record.plan.recapUpdatedBy;
      delete record.plan.recapAckRevision;
      delete record.plan.recapAckAt;
      delete record.plan.recapAckBy;
      delete record.plan.recapFirstAckAt;
      await writeFile(recordPath, jsonText(record));
      expect(JSON.stringify(record.plan)).not.toMatch(/paus/i);
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      target.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
      const plans = createPlanStore(target.bb.storage.database(), target.store.tasks);
      expect(plans.paused(source.task.id)).toBe(true);
      const handlers = createStructuredStore(target.bb, target.store).handlers;
      const [question] = (await handlers.listQuestions({ taskId: source.task.id })).questions;
      const settled = await handlers.answerQuestion({ questionId: question!.id, revision: question!.revision, selectedOptionIds: [question!.options[0]!.id], authorName: "Owner" });
      expect(settled.planWake).toMatchObject({ event: "resumed" });
      const sends = target.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>;
      expect(sends.map((call) => call[0].threadId)).toContain("thr_reviewer_b");
      expect(sends.find((call) => call[0].threadId === "thr_reviewer_b")![0].input[0]!.text).toContain("the owner's decision is settled");
      expect(plans.paused(source.task.id)).toBe(false);
    });

    it("settles Planning on the proposed project: an older snapshot without the column still validates a local card in Planning, and a repeated import changes nothing", async () => {
      const source = await reviewed();
      const out = await exported(source, "planning-older");
      source.store.tasks.createTask({ projectId: source.project.id, title: "Local", status: "planning" });
      await editProject(out, (manifest) => {
        manifest.project.statuses = manifest.project.statuses.filter((status: { id: string }) => status.id !== "planning");
        if (manifest.project.workflowPolicy) manifest.project.workflowPolicy.planningStatus = null;
      });
      for (const file of await readdir(join(out, "tasks"))) {
        const path = join(out, "tasks", file);
        const task = JSON.parse(await readFile(path, "utf8"));
        if (task.task.status === "planning") task.task.status = "todo";
        await writeFile(path, jsonText(task));
      }
      const before = projectRow(source.bb as never, source.project.id);
      await importProject(source.bb, source.store, out, true);
      expect(projectRow(source.bb as never, source.project.id)).toEqual(before);
      expect(source.store.tasks.getProject(source.project.id)!.statuses!.map((status) => status.id)).toContain("planning");
      expect(source.store.tasks.getProject(source.project.id)!.workflowPolicy?.planningStatus).toBe("planning");
      expect(source.store.tasks.listTasks({ projectId: source.project.id }).filter((task) => task.status === "planning").map((task) => task.title)).toEqual(["Local"]);
      await importProject(source.bb, source.store, out, true);
      expect(projectRow(source.bb as never, source.project.id)).toEqual(before);
    });

    it("gives a project that a legacy archive creates as optional its Planning status", async () => {
      const source = await reviewed();
      const out = await exported(source, "planning-legacy");
      await toV19(out);
      await editProject(out, (manifest) => {
        manifest.project.statuses = manifest.project.statuses.filter((status: { id: string }) => status.id !== "planning");
        if (manifest.project.workflowPolicy) manifest.project.workflowPolicy.planningStatus = null;
      });
      for (const file of await readdir(join(out, "tasks"))) {
        const path = join(out, "tasks", file);
        const task = JSON.parse(await readFile(path, "utf8"));
        if (task.task.status === "planning") task.task.status = "todo";
        await writeFile(path, jsonText(task));
      }
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      const imported = target.store.tasks.getProject(source.project.id)!;
      expect(imported.planning).toBe("optional");
      expect(imported.statuses!.map((status) => status.id)).toEqual(["backlog", "todo", "planning", "in_progress", "in_review", "done", "canceled"]);
      expect(imported.workflowPolicy?.planningStatus).toBe("planning");
    });

    it("restores an unchanged snapshot of a planning-off project whose stored policy predates planningStatus, without --overwrite", async () => {
      const source = await seed();
      source.store.tasks.updateProject(source.project.id, { planning: "off" });
      source.bb.storage.database().prepare("UPDATE projects SET workflow_policy = ? WHERE id = ?").run(
        JSON.stringify({ bugfixStatus: "bugfix", doneStatus: "done", inProgressStatus: "in_progress", reviewStatus: "in_review", testingStatus: "in_testing", earlyStatuses: ["todo"], ownerDecisionLabel: "owner decision" }),
        source.project.id,
      );
      const out = await exported(source, "policy-predates");
      await importProject(source.bb, source.store, out, false);
      expect(source.store.tasks.getProject(source.project.id)!.workflowPolicy).toMatchObject({ bugfixStatus: "bugfix", earlyStatuses: ["todo"], planningStatus: null });
    });

    it("imports a project whose policy maps the absent id planning to Done without inserting a Planning column", async () => {
      const source = await seed();
      source.bb.storage.database().prepare("UPDATE projects SET planning = 'optional', statuses = ?, workflow_policy = ? WHERE id = ?").run(
        JSON.stringify(DEFAULT_TASK_STATUSES),
        JSON.stringify(workflowPolicySchema.parse({ doneStatus: "planning" })),
        source.project.id,
      );
      const out = await exported(source, "planning-id-claimed");
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      const imported = target.store.tasks.getProject(source.project.id)!;
      expect(imported.statuses!.map((status) => status.id)).toEqual(DEFAULT_TASK_STATUSES.map((status) => status.id));
      expect(planningStatusOf(imported)).toBeNull();
    });

    it.each([
      ["a pending attempt of an older version", (review: { version: number; reviewer: { threadId: string } }) => void (review.version = 1)],
      ["a pending attempt that names another reviewer", (review: { version: number; reviewer: { threadId: string } }) => void (review.reviewer.threadId = "thr_other")],
    ])("treats the review as not paused, and wakes nobody, when the history has %s", async (_label, tamper) => {
      const source = await reviewed();
      source.plans.save({ taskId: source.task.id, op: "replace", baseVersion: 1, body: "# Plan\n\n## Steps\n- two\n", summary: "Plan v2", author: authorA });
      source.plans.submit(source.task.id, authorA, "thr_reviewer_b");
      await createStructuredStore(source.bb, source.store).handlers.createQuestion({ taskId: source.task.id, kind: "decision", askedByThread: null, prompt: "Which one?", steps: [], options: ["A", "B"], mode: "single" });
      const out = await exported(source, "inconsistent-history");
      const path = join(out, "tasks", `${source.task.id}.json`);
      const record = JSON.parse(await readFile(path, "utf8"));
      tamper(record.planReviews.filter((review: { outcome: string }) => review.outcome === "pending").at(-1));
      await writeFile(path, jsonText(record));
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      target.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
      const plans = createPlanStore(target.bb.storage.database(), target.store.tasks);
      expect(plans.head(source.task.id)).toMatchObject({ version: 2, state: "in_review" });
      expect(plans.paused(source.task.id)).toBe(false);
      const handlers = createStructuredStore(target.bb, target.store).handlers;
      const [question] = (await handlers.listQuestions({ taskId: source.task.id })).questions;
      const settled = await handlers.answerQuestion({ questionId: question!.id, revision: question!.revision, selectedOptionIds: [question!.options[0]!.id], authorName: "Owner" });
      expect(settled.planWake).toBeUndefined();
      // The answer's own notice to the asker is not a plan wake: no send mentions the plan review.
      const texts = (target.harness.sdk.callsTo("threads.send") as Array<[{ input: Array<{ text: string }> }]>).map((call) => call[0].input[0]!.text);
      expect(texts.filter((text) => /plan v\d/.test(text))).toEqual([]);
    });

    it("reads the submitter of the resume copy from the bound attempt, not from a same-version row of another reviewer", async () => {
      const source = await reviewed();
      await createStructuredStore(source.bb, source.store).handlers.createQuestion({ taskId: source.task.id, kind: "decision", askedByThread: null, prompt: "Which one?", steps: [], options: ["A", "B"], mode: "single" });
      const out = await exported(source, "same-version-rows");
      const path = join(out, "tasks", `${source.task.id}.json`);
      const record = JSON.parse(await readFile(path, "utf8"));
      const pending = record.planReviews.filter((review: { outcome: string }) => review.outcome === "pending").at(-1);
      // The bound attempt was submitted by a thread other than the version's author; a later pending row of another reviewer was not.
      pending.submittedByThread = "thr_submitter";
      record.planReviews.push({ ...pending, reviewer: { kind: "thread", threadId: "thr_other" }, submittedByThread: "thr_other_submitter" });
      await writeFile(path, jsonText(record));
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      target.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
      target.harness.sdk.stub("threads.send", async () => undefined);
      const handlers = createStructuredStore(target.bb, target.store).handlers;
      const [question] = (await handlers.listQuestions({ taskId: source.task.id })).questions;
      const settled = await handlers.answerQuestion({ questionId: question!.id, revision: question!.revision, selectedOptionIds: [question!.options[0]!.id], authorName: "Owner" });
      expect(settled.planWake).toMatchObject({ event: "resumed", delivered: "sent" });
      const told = (target.harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>).filter((call) => /plan v\d/.test(call[0].input[0]!.text)).map((call) => call[0].threadId);
      // The reviewer of the bound attempt, its submitter and the version's author; nobody of the other row.
      expect(told.sort()).toEqual(["thr_example", "thr_reviewer_b", "thr_submitter"]);
    });

    it("enables and imports a board whose Done is named Planning, with the id planning free, and keeps its statuses unchanged", async () => {
      const source = await seed();
      const statuses = DEFAULT_TASK_STATUSES.map((status) => (status.id === "done" ? { ...status, name: "Planning" } : { ...status }));
      source.store.tasks.updateProject(source.project.id, { planning: "off", statuses, workflowPolicy: workflowPolicySchema.parse({ ...getWorkflowPolicy(source.store.tasks.getProject(source.project.id)!), planningStatus: null }) });
      source.store.tasks.updateProject(source.project.id, { planning: "optional" });
      const enabled = source.store.tasks.getProject(source.project.id)!;
      expect(enabled.statuses).toEqual(statuses);
      expect(planningStatusOf(enabled)).toBeNull();
      const out = await exported(source, "planning-done-named");
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      expect(target.store.tasks.getProject(source.project.id)!.statuses).toEqual(statuses);
      expect(planningStatusOf(target.store.tasks.getProject(source.project.id)!)).toBeNull();
    });
  });

  describe("status flags", () => {
    const flagged = (project: { statuses?: Array<{ id: string; requiresApprovedPlan?: boolean }> }) => (project.statuses ?? []).filter((status) => status.requiresApprovedPlan).map((status) => status.id);
    const unmark = (store: Awaited<ReturnType<typeof seed>>["store"], projectId: string, id: string) =>
      store.tasks.updateProject(projectId, { statuses: store.tasks.getProject(projectId)!.statuses!.map((status) => (status.id === id ? { ...status, requiresApprovedPlan: false } : status)) });
    const editSnapshot = async (out: string, edit: (project: Record<string, any>) => void) => {
      const path = join(out, "project.json");
      const manifest = JSON.parse(await readFile(path, "utf8"));
      edit(manifest.project);
      await writeFile(path, jsonText(manifest));
    };

    it("carries flags and their marker in the export, and a fresh import takes them", async () => {
      const source = await reviewed();
      source.store.tasks.updateProject(source.project.id, { planning: "required" });
      unmark(source.store, source.project.id, "done");
      const out = await exported(source, "flags-roundtrip");
      const snapshot = JSON.parse(await readFile(join(out, "project.json"), "utf8")).project;
      expect(flagged(snapshot)).toEqual(["in_progress", "in_review"]);
      expect(snapshot.planFlagsInitialized).toBe(true);
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ planning: "required", planFlagsInitialized: true });
      expect(flagged(target.store.tasks.getProject(source.project.id)!)).toEqual(["in_progress", "in_review"]);
    });

    it("keeps an existing project's flags and marker: a flag-only difference is no conflict and no write, with or without --overwrite", async () => {
      const source = await reviewed();
      source.store.tasks.updateProject(source.project.id, { planning: "required" });
      const out = await exported(source, "flags-keep");
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      // The owner changes the flags locally; the snapshot still has the old ones.
      unmark(target.store, source.project.id, "in_review");
      target.store.tasks.updateProject(source.project.id, { statuses: target.store.tasks.getProject(source.project.id)!.statuses!.map((status) => (status.id === "backlog" ? { ...status, requiresApprovedPlan: true } : status)) });
      const local = target.store.tasks.getProject(source.project.id)!;
      for (const overwrite of [false, true]) {
        await importProject(target.bb, target.store, out, overwrite);
        expect(flagged(target.store.tasks.getProject(source.project.id)!)).toEqual(["backlog", "in_progress", "done"]);
        expect(target.store.tasks.getProject(source.project.id)!.planFlagsInitialized).toBe(local.planFlagsInitialized);
      }
    });

    it("gives a status that is new to the project the default, and forces a marked canceled to false", async () => {
      const source = await reviewed();
      source.store.tasks.updateProject(source.project.id, { planning: "required" });
      const out = await exported(source, "flags-new");
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      // The snapshot adds a status after Done that it marks false, and marks canceled; the local project is required.
      await editSnapshot(out, (project) => {
        project.statuses.splice(project.statuses.findIndex((status: { id: string }) => status.id === "canceled"), 0, { id: "after_done", name: "After done", requiresApprovedPlan: false });
        for (const status of project.statuses) if (status.id === "canceled") status.requiresApprovedPlan = true;
      });
      // A genuinely new status is a real difference, so this import needs --overwrite; the flags are merged either way.
      await importProject(target.bb, target.store, out, true);
      const merged = target.store.tasks.getProject(source.project.id)!;
      expect(flagged(merged)).toEqual(["in_progress", "in_review", "done", "after_done"]);
      expect(merged.statuses!.find((status) => status.id === "canceled")).not.toHaveProperty("requiresApprovedPlan");
      // A fresh import also forces canceled to false.
      const fresh = setup();
      await importProject(fresh.bb, fresh.store, out, false);
      expect(fresh.store.tasks.getProject(source.project.id)!.statuses!.find((status) => status.id === "canceled")).not.toHaveProperty("requiresApprovedPlan");
    });

    it("starts a legacy fresh import uninitialized, so its prefill happens at the first activation", async () => {
      const source = await reviewed();
      const out = await exported(source, "flags-legacy");
      await editSnapshot(out, (project) => {
        delete project.planFlagsInitialized;
        delete project.planning;
        for (const status of project.statuses) delete status.requiresApprovedPlan;
      });
      const fresh = setup();
      await importProject(fresh.bb, fresh.store, out, false);
      expect(fresh.store.tasks.getProject(source.project.id)).toMatchObject({ planning: "optional", planFlagsInitialized: false });
      expect(flagged(fresh.store.tasks.getProject(source.project.id)!)).toEqual([]);
      fresh.store.tasks.updateProject(source.project.id, { planning: "required" });
      expect(flagged(fresh.store.tasks.getProject(source.project.id)!)).toEqual(["in_progress", "in_review", "done"]);
    });

    it("does not bring a flag back after clearing all of them, switching to optional, an export, a restore and a second required", async () => {
      const source = await reviewed();
      source.store.tasks.updateProject(source.project.id, { planning: "required" });
      for (const id of ["in_progress", "in_review", "done"]) unmark(source.store, source.project.id, id);
      source.store.tasks.updateProject(source.project.id, { planning: "optional" });
      const out = await exported(source, "flags-cleared");
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      target.store.tasks.updateProject(source.project.id, { planning: "required" });
      expect(flagged(target.store.tasks.getProject(source.project.id)!)).toEqual([]);
    });
  });

  async function pendingV19(name: string, edit: (record: { plan: any }) => void) {
    const source = await reviewed();
    const out = await exported(source, name);
    await toV19(out);
    for (const id of JSON.parse(await readFile(join(out, "project.json"), "utf8")).taskIds) {
      const path = join(out, "tasks", `${id}.json`);
      const record = JSON.parse(await readFile(path, "utf8"));
      if (record.plan) edit(record);
      await writeFile(path, jsonText(record));
    }
    return { source, out };
  }

  it("refuses a v19 overwrite that would replace the head of a plan with a pending attempt, so the reviewer can still act", async () => {
    // The snapshot has the same version in_review but different text: restoring it would detach the recorded reviewer.
    const { source, out } = await pendingV19("v19-detach", (record) => {
      record.plan.body = "# Plan\n\n## Steps\n- other\n";
      record.plan.versions[0].body = record.plan.body;
    });
    const history = source.plans.captureReviews(source.task.id);
    await expect(importProject(source.bb, source.store, out, true)).rejects.toThrow(/pending review of v1 that this import would detach/);
    expect(source.plans.head(source.task.id)).toMatchObject({ state: "in_review", reviewer: { kind: "thread", threadId: "thr_reviewer_b" }, reviewVersion: 1 });
    expect(source.plans.captureReviews(source.task.id)).toEqual(history);
    // The recorded reviewer's command still works, and a decision closes the one pending attempt.
    const reviewerB = { kind: "agent" as const, threadId: "thr_reviewer_b", name: "agent (thr_reviewer_b)" };
    expect(() => source.notes.createByReviewer({ taskId: source.task.id, by: reviewerB, version: 1, body: "Still reviewing." })).not.toThrow();
    source.plans.setState(source.task.id, "approved", owner);
    expect(source.plans.captureReviews(source.task.id).filter((review) => review.outcome === "pending")).toEqual([]);
    const again = await exported(source, "v20-after-detach-refusal");
    const target = setup();
    await importProject(target.bb, target.store, again, false);
    expect(createPlanStore(target.bb.storage.database(), target.store.tasks).captureReviews(source.task.id)).toEqual(source.plans.captureReviews(source.task.id));
  });

  it("refuses a same-text v19 import whose version history names the pending reviewer as an author, leaving the plan and attempt intact", async () => {
    const { source, out } = await pendingV19("v19-reviewer-author", (record) => {
      record.plan.versions[0].summary = "Rewritten summary";
      record.plan.versions[0].author = { kind: "agent", threadId: "thr_reviewer_b", name: "agent (thr_reviewer_b)" };
    });
    const history = source.plans.captureReviews(source.task.id);
    const before = source.plans.capture(source.task.id);
    await expect(importProject(source.bb, source.store, out, true)).rejects.toThrow(/names as the author of a plan version/);
    expect(source.plans.capture(source.task.id)).toEqual(before);
    expect(source.plans.captureReviews(source.task.id)).toEqual(history);
    expect(source.plans.head(source.task.id)).toMatchObject({ state: "in_review", reviewer: { threadId: "thr_reviewer_b" }, reviewVersion: 1 });
  });

  it("keeps the review binding of a pending attempt when a v19 import replaces the head with the same text and version", async () => {
    // Same text and version, but the version record differs, so the head really is replaced.
    const { source, out } = await pendingV19("v19-same-text", (record) => {
      record.plan.versions[0].summary = "Rewritten summary";
      record.plan.state = "draft";
    });
    await importProject(source.bb, source.store, out, true);
    expect(source.plans.listVersions(source.task.id).versions[0]!.summary).toBe("Rewritten summary");
    expect(source.plans.head(source.task.id)).toMatchObject({ state: "in_review", reviewer: { kind: "thread", threadId: "thr_reviewer_b" }, reviewVersion: 1 });
    const reviewerB = { kind: "agent" as const, threadId: "thr_reviewer_b", name: "agent (thr_reviewer_b)" };
    expect(() => source.notes.createByReviewer({ taskId: source.task.id, by: reviewerB, version: 1, body: "Still bound." })).not.toThrow();
    expect(source.plans.captureReviews(source.task.id).filter((review) => review.outcome === "pending")).toHaveLength(1);
  });

  it("refuses a v18 overwrite that would rewind below a retained note, and the refused project stays exportable and restorable", async () => {
    const source = await seed();
    const plans = createPlanStore(source.bb.storage.database(), source.store.tasks);
    const notes = createPlanNoteStore(source.bb.storage.database(), source.store.tasks, plans.head);
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 0, body: "# Plan\n\nOne.\n", summary: "One", author: authorA });
    const out = await exported(source, "v18-note-rewind");
    await toV19(out);
    const manifestPath = join(out, "project.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    delete manifest.project.doneRequiresReview;
    delete manifest.project.doneFromStatuses;
    delete manifest.project.strictPlanning;
    delete manifest.project.specLabels;
    delete manifest.project.checkReadiness;
    manifest.version = 18;
    await writeFile(manifestPath, jsonText(manifest));
    for (const id of manifest.taskIds) {
      const path = join(out, "tasks", `${id}.json`);
      const record = JSON.parse(await readFile(path, "utf8"));
      delete record.planNotes;
      await writeFile(path, jsonText(record));
    }
    // Locally the plan moved on to v2 and the owner left a note on it.
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 1, body: "# Plan\n\nTwo.\n", summary: "Two", author: authorA });
    notes.create({ taskId: source.task.id, kind: "general", body: "A note on v2.", authorName: "You" });
    await expect(importProject(source.bb, source.store, out, true)).rejects.toThrow(/rewound to v1, but its local notes refer to v2/);
    expect(plans.head(source.task.id)?.version).toBe(2);
    const again = await exported(source, "v20-after-note-refusal");
    const target = setup();
    await importProject(target.bb, target.store, again, false);
    expect(createPlanStore(target.bb.storage.database(), target.store.tasks).head(source.task.id)?.version).toBe(2);
  });

  it("reads a v19 snapshot as the owner's, infers optional for a fresh project with a plan, and keeps local review history", async () => {
    const source = await reviewed();
    const out = await exported(source, "v19-legacy");
    await toV19(out);
    // A fresh project comes up optional because the snapshot has a plan; the plan is reviewable by the owner at once.
    const fresh = setup();
    await importProject(fresh.bb, fresh.store, out, false);
    expect(fresh.store.tasks.getProject(source.project.id)!.planning).toBe("optional");
    const head = (await fresh.harness.callRpc("getTaskPlan", { taskId: source.task.id })) as { plan: { state: string; reviewer: unknown } };
    expect(head.plan).toMatchObject({ state: "in_review", reviewer: { kind: "owner", threadId: null } });
    expect(await fresh.harness.callRpc("approvePlan", { taskId: source.task.id, author: owner })).toMatchObject({ ok: true, plan: { state: "approved" } });
    expect(createPlanStore(fresh.bb.storage.database(), fresh.store.tasks).captureReviews(source.task.id)).toEqual([]);

    // Over a task with local review history, the v19 snapshot leaves that history alone, even with --overwrite.
    const local = source;
    const history = local.plans.captureReviews(local.task.id);
    expect(history).toHaveLength(2);
    local.store.tasks.updateProject(local.project.id, { planning: "optional" });
    await importProject(local.bb, local.store, out, true);
    expect(local.plans.captureReviews(local.task.id)).toEqual(history);
    expect(local.store.tasks.getProject(local.project.id)!.planning).toBe("optional");
    // The imported note is the owner's note of a legacy export.
    const imported = createPlanNoteStore(local.bb.storage.database(), local.store.tasks, local.plans.head).capture(local.task.id);
    expect(imported.every((note) => note.authorKind === "person" && note.authorThread === null)).toBe(true);
  });
});

describe("archive v21: thread-archive settings and links", () => {
  const exportOf = async (source: Awaited<ReturnType<typeof seed>>, name: string) => {
    const out = join(await directory(), name);
    await exportProject(source.bb, source.store, source.project.id, out);
    return out;
  };
  const asV20 = async (out: string) => {
    const path = join(out, "project.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    delete manifest.project.doneRequiresReview;
    delete manifest.project.doneFromStatuses;
    delete manifest.project.strictPlanning;
    delete manifest.project.specLabels;
    delete manifest.project.checkReadiness;
    manifest.version = 20;
    delete manifest.project.archiveThreadsOnClose;
    delete manifest.project.archiveReviewerOnApproval;
    await writeFile(path, jsonText(manifest));
  };

  it("round-trips both settings into a new project", async () => {
    const source = await seed();
    source.store.tasks.updateProject(source.project.id, { archiveThreadsOnClose: "off", archiveReviewerOnApproval: "off" });
    const out = await exportOf(source, "v21-settings");
    const manifest = JSON.parse(await readFile(join(out, "project.json"), "utf8"));
    expect(manifest.version).toBe(30);
    expect(manifest.project).toMatchObject({ archiveThreadsOnClose: "off", archiveReviewerOnApproval: "off" });
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ archiveThreadsOnClose: "off", archiveReviewerOnApproval: "off" });
  });

  it("gives a v20 snapshot's new project the defaults and never changes an existing project's own settings", async () => {
    const source = await seed();
    const out = await exportOf(source, "v20-defaults");
    await asV20(out);
    const fresh = setup();
    await importProject(fresh.bb, fresh.store, out, false);
    expect(fresh.store.tasks.getProject(source.project.id)).toMatchObject({ archiveThreadsOnClose: "on", archiveReviewerOnApproval: "on" });
    fresh.store.tasks.updateProject(source.project.id, { archiveThreadsOnClose: "off", archiveReviewerOnApproval: "off" });
    await importProject(fresh.bb, fresh.store, out, false);
    await importProject(fresh.bb, fresh.store, out, true);
    expect(fresh.store.tasks.getProject(source.project.id)).toMatchObject({ archiveThreadsOnClose: "off", archiveReviewerOnApproval: "off" });
    // A v21 snapshot with other values does not overwrite them either.
    const v21 = await exportOf(source, "v21-other");
    await importProject(fresh.bb, fresh.store, v21, true);
    expect(fresh.store.tasks.getProject(source.project.id)).toMatchObject({ archiveThreadsOnClose: "off", archiveReviewerOnApproval: "off" });
  });

  it("imports a closed card's links as never archivable and replays no close action", async () => {
    const source = await seed();
    source.store.tasks.upsertTaskThread({ taskId: source.task.id, threadId: "thr_example", presetName: "Preset", title: "Worker", liveStatus: "idle", linkOrigin: "delegate_spawn", createdForTask: true });
    source.store.tasks.updateTask(source.task.id, { status: "done" });
    const out = await exportOf(source, "v21-links");
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const db = target.bb.storage.database();
    expect(db.prepare("SELECT thread_id, created_for_task, link_origin FROM task_threads ORDER BY thread_id").all()).toEqual([
      { thread_id: "thr_example", created_for_task: 0, link_origin: null },
      { thread_id: "thr_saved_worker", created_for_task: 0, link_origin: null },
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_closures").get()).toEqual({ n: 0 });
    expect(target.harness.sdk.callsTo("threads.archive")).toEqual([]);
  });

  it("C1.3: an overwrite that gives a link id to another thread drops the local authority to archive it", async () => {
    const source = await seed();
    const link = source.store.tasks.upsertTaskThread({ taskId: source.task.id, threadId: "thr_one", presetName: "Preset", title: "Worker", liveStatus: "idle" });
    const target = setup();
    await importProject(target.bb, target.store, await exportOf(source, "link-one"), false);
    const targetDb = target.bb.storage.database();
    targetDb.prepare("UPDATE task_threads SET created_for_task = 1, link_origin = 'delegate_spawn' WHERE id = ?").run(link.id);
    source.bb.storage.database().prepare("UPDATE task_threads SET thread_id = 'thr_two' WHERE id = ?").run(link.id);
    await importProject(target.bb, target.store, await exportOf(source, "link-two"), true);
    expect(targetDb.prepare("SELECT thread_id, created_for_task, link_origin FROM task_threads WHERE id = ?").get(link.id)).toEqual({ thread_id: "thr_two", created_for_task: 0, link_origin: null });
  });
});

it("never exports manager-attention state, and an import, --overwrite included, changes no mode, ack, ledger, manager or link", async () => {
  const source = await seed();
  const db = source.bb.storage.database();
  const { requestMode } = await import("../attention/modes");
  requestMode(db, { trackerId: source.project.id, mode: "live" });
  db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, 'thr_example', ?, NULL)").run(source.project.id, new Date().toISOString());
  db.prepare("INSERT INTO attention_acks(tracker_id, kind, token, generation, direction, fence_id, ids_hash, result_json) VALUES (?, 'stale-status', 't1', 1, 'to_live', 'f1', 'h', '{}')").run(source.project.id);
  const out = join(await directory(), "snapshot");
  await exportProject(source.bb, source.store, source.project.id, out);
  const archive = await readProjectArchive(source.bb, undefined, out);
  expect(JSON.stringify(archive)).not.toMatch(/attention|manager_attention|thr_example|fence/i);
  source.store.tasks.updateTask(source.task.id, { title: "Changed locally" });
  const tables = ["attention_modes", "attention_acks", "attention_manager", "attention_rev", "manager_attention", "attention_attempts", "attention_handback"];
  const state = () => JSON.stringify([tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()), source.store.tasks.getProject(source.project.id)?.linkedBbProjectId]);
  const before = state();
  await importProject(source.bb, source.store, out, false).catch(() => undefined);
  await importProject(source.bb, source.store, out, true);
  expect(source.store.tasks.getTask(source.task.id)?.title).not.toBe("Changed locally");
  expect(state()).toBe(before);
  expect(source.store.tasks.getProject(source.project.id)?.linkedBbProjectId).toBe("proj_original");
});

it("C1.1: a restore cannot relink a bound tracker or add a second tracker to a bound BB project", async () => {
  const source = await seed();
  const { requestMode } = await import("../attention/modes");
  const out = join(await directory(), "snapshot");
  await exportProject(source.bb, source.store, source.project.id, out);
  const relink = async (link: string) => {
    const path = join(out, "project.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.project.linkedBbProjectId = link;
    await writeFile(path, jsonText(manifest));
  };
  // An overwrite whose snapshot names another BB project must not relink a bound tracker.
  requestMode(source.bb.storage.database(), { trackerId: source.project.id, mode: "live" });
  await relink("proj_elsewhere");
  await expect(importProject(source.bb, source.store, out, true)).rejects.toThrow(/notices are on/);
  expect(source.store.tasks.getProject(source.project.id)?.linkedBbProjectId).toBe("proj_original");
  // A new import that carries the link of a bound BB project is a second tracker on it.
  await relink("proj_original");
  const target = setup();
  const bound = target.store.tasks.createProject({ name: "Bound", prefix: "BND", color: "blue", linkedBbProjectId: "proj_original" });
  requestMode(target.bb.storage.database(), { trackerId: bound.id, mode: "live" });
  await expect(importProject(target.bb, target.store, out, false)).rejects.toThrow(/sends stale-status notices/);
  expect(target.store.tasks.getProject(source.project.id)).toBeUndefined();
});

describe("plan debt and imports", () => {
  const debtor = async () => {
    const f = setup();
    const project = f.store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    f.store.tasks.updateProject(project.id, { planning: "optional" });
    const task = f.store.tasks.createTask({ projectId: project.id, title: "Debt", status: "in_progress" });
    const db = f.bb.storage.database();
    const episodes = () => db.prepare<[string], { id: number; since: string; ended_at: string | null }>("SELECT * FROM plan_debt_episodes WHERE task_id = ? ORDER BY id").all(task.id);
    const exported = async (name: string) => { const out = join(await directory(), name); await exportProject(f.bb, f.store, project.id, out); return out; };
    return { ...f, project, task, db, episodes, exported };
  };

  it("does not create even a closed debt episode when an exempt snapshot overwrites an approved plan", async () => {
    const f = await debtor();
    f.store.tasks.updateProject(f.project.id, { planExemptionPolicy: "manager" });
    f.db.prepare("INSERT INTO task_plan_exemptions(task_id, reason, by_thread_id, at) VALUES (?, ?, ?, ?)").run(f.task.id, "small change", "thr_manager", new Date().toISOString());
    const snapshot = await f.exported("exempt");
    const plans = createPlanStore(f.db, f.store.tasks);
    plans.save({ taskId: f.task.id, op: "replace", baseVersion: 0, body: "# Plan\n", summary: "Plan", author: { kind: "person", threadId: null, name: "Owner" } });
    plans.setState(f.task.id, "approved", { kind: "person", threadId: null, name: "Owner" });
    f.store.tasks.updateProject(f.project.id, { planning: "required" });
    const episodes = f.episodes();
    const events = f.db.prepare("SELECT * FROM plan_debt_events").all();
    await importProject(f.bb, f.store, snapshot, true);
    expect(f.episodes()).toEqual(episodes);
    expect(f.db.prepare("SELECT * FROM plan_debt_events").all()).toEqual(events);
    expect(f.store.tasks.planExemptions([f.store.tasks.getTask(f.task.id)!]).get(f.task.id)?.active).toBe(true);
  });

  it("settles episodes inside the import, so moving a debtor to Done and back keeps no stale deadline", async () => {
    const f = await debtor();
    const inWork = await f.exported("in-work");
    f.store.tasks.updatePosition(f.task.id, { status: "done" });
    const closed = await f.exported("closed");
    // The card is back in progress without a plan while planning is required: the debt of the card is open.
    f.db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(f.task.id);
    f.store.tasks.updateProject(f.project.id, { planning: "required" });
    const first = f.episodes();
    expect(first).toMatchObject([{ ended_at: null }]);
    // No scan between the imports: the import itself closes and opens the episodes.
    await importProject(f.bb, f.store, closed, true);
    expect(f.episodes()).toMatchObject([{ ended_at: expect.any(String) }]);
    await importProject(f.bb, f.store, inWork, true);
    const after = f.episodes();
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ ended_at: null });
    expect(after[1]!.id).not.toBe(first[0]!.id);
  });

  it("records a newly confirmed PR link against the open episode, once", async () => {
    const f = await debtor();
    const now = new Date().toISOString();
    const git = createGitSyncStore(f.db);
    git.saveLink(prLinkSchema.parse({ repository: "owner/repo", number: 7, url: "https://github.com/owner/repo/pull/7", taskId: f.task.id, source: "manual", role: "delivers", part: null, confirmed: true, excluded: false, remoteId: null, createdAt: now, updatedAt: now }));
    const withLink = await f.exported("with-link");
    f.db.prepare("DELETE FROM task_pr_links WHERE task_id = ?").run(f.task.id);
    f.store.tasks.updateProject(f.project.id, { planning: "required" });
    const events = () => f.db.prepare("SELECT trigger FROM plan_debt_events").all();
    expect(events()).toEqual([]);
    await importProject(f.bb, f.store, withLink, true);
    expect(events()).toEqual([{ trigger: `pr:${prIdentity({ repository: "owner/repo", number: 7 })}` }]);
    await importProject(f.bb, f.store, withLink, true);
    expect(events()).toHaveLength(1);
  });
});

it("restores a deleted status with --overwrite and refuses the conflicting import without it, keeping the deletion history", async () => {
  const f = setup();
  const named = DEFAULT_TASK_STATUSES.map((status) => (status.id === "todo" ? { ...status, name: "Run-up" } : { ...status }));
  const project = f.store.tasks.createProject({ name: "Statuses", prefix: "STA", color: "blue" });
  f.store.tasks.updateProject(project.id, { statuses: named });
  const card = f.store.tasks.createTask({ projectId: project.id, title: "A", status: "todo" });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  f.store.tasks.updateProject(project.id, { statuses: named.filter((status) => status.id !== "todo"), statusMoves: { todo: "backlog" } });
  await expect(importProject(f.bb, f.store, out, false)).rejects.toThrow("Import conflict");
  expect(f.store.tasks.getProject(project.id)!.statuses?.map((status) => status.id)).not.toContain("todo");
  expect(f.store.tasks.getTask(card.id)?.status).toBe("backlog");
  await importProject(f.bb, f.store, out, true);
  expect(f.store.tasks.getProject(project.id)!.statuses?.map((status) => status.id)).toContain("todo");
  expect(f.store.tasks.getTask(card.id)?.status).toBe("todo");
  expect(f.store.tasks.listComments(card.id).map((comment) => comment.body)).toContain("Status: Run-up → Backlog (status deleted)");
});

it("round-trips a project without todo, keeps the export version, and refuses a crafted snapshot whose card is in a status its own list lacks", async () => {
  const f = setup();
  const project = f.store.tasks.createProject({ name: "No todo", prefix: "NTD", color: "blue" });
  f.store.tasks.updateProject(project.id, { statuses: DEFAULT_TASK_STATUSES.filter((status) => status.id !== "todo").map((status) => ({ ...status })) });
  const card = f.store.tasks.createTask({ projectId: project.id, title: "A" });
  f.store.tasks.updateTask(card.id, { status: "in_progress" });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  const manifestPath = join(out, "project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  expect(manifest.version).toBe(30);
  expect(manifest.project.statuses.map((status: { id: string }) => status.id)).not.toContain("todo");
  // a round trip into a fresh database
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getProject(project.id)!.statuses?.map((status) => status.id)).not.toContain("todo");
  expect(target.store.tasks.getTask(card.id)?.status).toBe("in_progress");
  // crafted: the card's own status is missing from the snapshot's list; refused before any write, even with --overwrite
  manifest.project.statuses = manifest.project.statuses.filter((status: { id: string }) => status.id !== "in_progress");
  await writeFile(manifestPath, jsonText(manifest));
  const before = JSON.stringify(f.store.tasks.getProject(project.id));
  await expect(importProject(f.bb, f.store, out, true)).rejects.toThrow("Task has a status not defined by its project");
  expect(JSON.stringify(f.store.tasks.getProject(project.id))).toBe(before);
  expect(f.store.tasks.getTask(card.id)?.status).toBe("in_progress");
});

it("refuses an overwrite whose status list would strand a local card, before any write", async () => {
  const f = setup();
  const project = f.store.tasks.createProject({ name: "Stranded", prefix: "STR", color: "blue" });
  f.store.tasks.updateProject(project.id, { statuses: DEFAULT_TASK_STATUSES.filter((status) => status.id !== "todo").map((status) => ({ ...status })) });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  f.store.tasks.updateProject(project.id, { statuses: DEFAULT_TASK_STATUSES.map((status) => ({ ...status })) });
  const local = f.store.tasks.createTask({ projectId: project.id, title: "Local", status: "todo" });
  await expect(importProject(f.bb, f.store, out, true)).rejects.toThrow("Imported workflow removes a status used by retained tasks");
  expect(f.store.tasks.getProject(project.id)!.statuses?.map((status) => status.id)).toContain("todo");
  expect(f.store.tasks.getTask(local.id)?.status).toBe("todo");
});

it("rolls back a snapshot workflow that would complete an omitted local DoD card", async () => {
  const f = setup();
  const project = f.store.tasks.createProject({ name: "Snapshot", prefix: "SNP", color: "blue" });
  const original = getWorkflowPolicy(project);
  f.store.tasks.updateProject(project.id, { workflowPolicy: { ...original, closedStatuses: ["todo", "done", "canceled"] } });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  f.store.tasks.updateProject(project.id, { workflowPolicy: original, dodEnabled: "on" });
  const card = f.store.tasks.createTask({ projectId: project.id, title: "Local", status: "todo", dodItems: ["finish"] });
  const before = JSON.stringify(f.store.tasks.getProject(project.id));
  const comments = JSON.stringify(f.store.tasks.listComments(card.id));
  const closures = JSON.stringify(f.bb.storage.database().prepare("SELECT * FROM task_closures ORDER BY id").all());
  await expect(importProject(f.bb, f.store, out, true)).rejects.toThrow(/finish/);
  expect(JSON.stringify(f.store.tasks.getProject(project.id))).toBe(before);
  expect(JSON.stringify(f.store.tasks.listComments(card.id))).toBe(comments);
  expect(JSON.stringify(f.bb.storage.database().prepare("SELECT * FROM task_closures ORDER BY id").all())).toBe(closures);
  expect(f.store.tasks.getTask(card.id)?.status).toBe("todo");
});

it("rolls back snapshot status changes that would complete a local DoD card", async () => {
  const f = setup();
  const project = f.store.tasks.createProject({ name: "Snapshot", prefix: "SNP", color: "blue" });
  const card = f.store.tasks.createTask({ projectId: project.id, title: "Local", status: "done" });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  f.store.tasks.updateTask(card.id, { status: "todo" });
  createDod(f.bb.storage.database(), f.store.tasks, card.id, ["finish"], false, "Work Board");
  const db = f.bb.storage.database();
  db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at,previous) VALUES (?,?,?,NULL)").run(project.id, "thr_manager", new Date().toISOString());
  const request = dodService(f.bb, f.store).overrideRequest(f.store.tasks.getTask(card.id)!, "done", "accepted");
  const grant = issueGrant(db, "thr_manager", project.id, request);
  const before = JSON.stringify(f.store.tasks.listComments(card.id));
  const projectBefore = JSON.stringify(f.store.tasks.getProject(project.id));
  const closures = JSON.stringify(f.bb.storage.database().prepare("SELECT * FROM task_closures ORDER BY id").all());
  await expect(importProject(f.bb, f.store, out, true)).rejects.toThrow(/finish/);
  expect(f.store.tasks.getTask(card.id)?.status).toBe("todo");
  expect(JSON.stringify(f.store.tasks.listComments(card.id))).toBe(before);
  expect(JSON.stringify(f.store.tasks.getProject(project.id))).toBe(projectBefore);
  expect(JSON.stringify(f.bb.storage.database().prepare("SELECT * FROM task_closures ORDER BY id").all())).toBe(closures);
  expect(consumeGrant(db, grant.reference, project.id, request)).toBe("thr_manager");
});

it("revokes an override when a retained snapshot card's unchanged status is reclassified and restored", async () => {
  const f = setup();
  const project = f.store.tasks.createProject({ name: "Snapshot", prefix: "SNP", color: "blue" });
  const card = f.store.tasks.createTask({ projectId: project.id, title: "Local", status: "todo" });
  const original = getWorkflowPolicy(project);
  f.store.tasks.updateProject(project.id, { workflowPolicy: { ...original, closedStatuses: ["todo", "done", "canceled"] } });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  f.store.tasks.updateProject(project.id, { workflowPolicy: original });
  const db = f.bb.storage.database();
  createDod(db, f.store.tasks, card.id, ["finish"], false, "Work Board");
  setDodChecked(db, f.store.tasks, card.id, readDod(db, card.id)!.items[0]!.id, true, "https://example.com/proof", "Work Board");
  db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at,previous) VALUES (?,?,?,NULL)").run(project.id, "thr_manager", new Date().toISOString());
  const request = dodService(f.bb, f.store).overrideRequest(f.store.tasks.getTask(card.id)!, "done", "accepted");
  const grant = issueGrant(db, "thr_manager", project.id, request);
  await importProject(f.bb, f.store, out, true);
  expect(f.store.tasks.getTask(card.id)?.status).toBe("todo");
  expect(db.prepare("SELECT 1 FROM session_role_grants WHERE digest=?").get(createHash("sha256").update(grant.reference).digest("hex"))).toBeUndefined();
  f.store.tasks.updateProject(project.id, { workflowPolicy: original });
  const restored = dodService(f.bb, f.store).overrideRequest(f.store.tasks.getTask(card.id)!, "done", "accepted");
  expect(restored).toEqual(request);
  expect(() => consumeGrant(db, grant.reference, project.id, restored)).toThrow(/unknown/);
});

it("revokes an override when snapshot reclassifies its unchanged source from open to canceled", async () => {
  const f = setup();
  const project = f.store.tasks.createProject({ name: "Snapshot", prefix: "SNP", color: "blue" });
  const original = { ...getWorkflowPolicy(project), closedStatuses: ["done"], canceledStatus: "canceled" };
  const card = f.store.tasks.createTask({ projectId: project.id, title: "Local", status: "todo" });
  f.store.tasks.updateProject(project.id, { workflowPolicy: { ...original, canceledStatus: "todo" } });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  f.store.tasks.updateProject(project.id, { workflowPolicy: original });
  const db = f.bb.storage.database();
  createDod(db, f.store.tasks, card.id, ["finish"], false, "Work Board");
  db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at,previous) VALUES (?,?,?,NULL)").run(project.id, "thr_manager", new Date().toISOString());
  const request = dodService(f.bb, f.store).overrideRequest(f.store.tasks.getTask(card.id)!, "done", "accepted");
  const grant = issueGrant(db, "thr_manager", project.id, request);
  await importProject(f.bb, f.store, out, true);
  expect(f.store.tasks.getTask(card.id)?.status).toBe("todo");
  expect(db.prepare("SELECT 1 FROM session_role_grants WHERE digest=?").get(createHash("sha256").update(grant.reference).digest("hex"))).toBeUndefined();
  expect(() => consumeGrant(db, grant.reference, project.id, request)).toThrow(/unknown/);
});

it("does not revive an override after a snapshot status move and return", async () => {
  const f = setup();
  const project = f.store.tasks.createProject({ name: "Snapshot", prefix: "SNP", color: "blue" });
  const card = f.store.tasks.createTask({ projectId: project.id, title: "Local", status: "in_progress" });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  f.store.tasks.updateTask(card.id, { status: "todo" });
  const db = f.bb.storage.database();
  createDod(db, f.store.tasks, card.id, ["finish"], false, "Work Board");
  db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at,previous) VALUES (?,?,?,NULL)").run(project.id, "thr_manager", new Date().toISOString());
  const request = dodService(f.bb, f.store).overrideRequest(f.store.tasks.getTask(card.id)!, "done", "accepted");
  const grant = issueGrant(db, "thr_manager", project.id, request);
  await importProject(f.bb, f.store, out, true);
  expect(f.store.tasks.getTask(card.id)?.status).toBe("in_progress");
  expect(db.prepare("SELECT 1 FROM session_role_grants WHERE digest=?").get(createHash("sha256").update(grant.reference).digest("hex"))).toBeUndefined();
  f.store.tasks.updateTask(card.id, { status: "todo" });
  const restored = dodService(f.bb, f.store).overrideRequest(f.store.tasks.getTask(card.id)!, "done", "accepted");
  expect(restored).toEqual(request);
  expect(() => consumeGrant(db, grant.reference, project.id, restored)).toThrow(/unknown/);
});

it("refuses a retained unchecked snapshot card when its unchanged status becomes completion", async () => {
  const f = setup();
  const project = f.store.tasks.createProject({ name: "Snapshot", prefix: "SNP", color: "blue" });
  const card = f.store.tasks.createTask({ projectId: project.id, title: "Local", status: "todo" });
  const original = getWorkflowPolicy(project);
  f.store.tasks.updateProject(project.id, { workflowPolicy: { ...original, closedStatuses: ["todo", "done", "canceled"] } });
  const out = join(await directory(), "snapshot");
  await exportProject(f.bb, f.store, project.id, out);
  f.store.tasks.updateProject(project.id, { workflowPolicy: original });
  createDod(f.bb.storage.database(), f.store.tasks, card.id, ["finish"], false, "Work Board");
  const projectBefore = JSON.stringify(f.store.tasks.getProject(project.id));
  const commentsBefore = JSON.stringify(f.store.tasks.listComments(card.id));
  const closuresBefore = JSON.stringify(f.bb.storage.database().prepare("SELECT * FROM task_closures ORDER BY id").all());
  await expect(importProject(f.bb, f.store, out, true)).rejects.toThrow(/finish/);
  expect(f.store.tasks.getTask(card.id)?.status).toBe("todo");
  expect(JSON.stringify(f.store.tasks.getProject(project.id))).toBe(projectBefore);
  expect(JSON.stringify(f.store.tasks.listComments(card.id))).toBe(commentsBefore);
  expect(JSON.stringify(f.bb.storage.database().prepare("SELECT * FROM task_closures ORDER BY id").all())).toBe(closuresBefore);
});


describe("archive v30: the Overview field of the plan", () => {
  const agent = { kind: "agent" as const, threadId: "thr_example", name: "agent (thr_example)" };
  const reviewer = { kind: "agent" as const, threadId: "thr_reviewer_a", name: "agent (thr_reviewer_a)" };
  const BODY = "# Plan\n\n## Steps\n- one\n";
  const SECTION = "You get one table. Out of scope: the UI.";
  const LEGACY_BODY = `# Plan\n\n## Recap\n${SECTION}\n\n## Steps\n- one\n`;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const V30 = ["recapBody", "recapRevision", "recapUpdatedAt", "recapUpdatedBy", "recapAckRevision", "recapAckAt", "recapAckBy", "recapFirstAckAt", "recapBaselineBody"];
  const V29 = ["recapConfirmedHash", "recapConfirmedVersion", "recapConfirmedAt", "recapConfirmedBy", "recapFirstConfirmedAt", "recapRequestedVersion", "recapRequestedBy"];

  /** An approved plan with a Recap the owner read (r1), then a scope change and a newer, unread Recap (r2). */
  async function scoped(body = BODY) {
    const source = await seed();
    const db = source.bb.storage.database();
    const plans = createPlanStore(db, source.store.tasks);
    const notes = createPlanNoteStore(db, source.store.tasks, plans.head);
    source.store.tasks.updateProject(source.project.id, { strictPlanning: "on" });
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 0, body, summary: "Plan", author: agent });
    plans.submit(source.task.id, agent, "thr_reviewer_a");
    notes.approve(source.task.id, reviewer, undefined, 1);
    return { ...source, db, plans };
  }
  async function withRecap() {
    const source = await scoped();
    seedRecap(source.db, source.task.id, SECTION);
    seedRecapRead(source.db, source.task.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    source.plans.save({ taskId: source.task.id, op: "replace", baseVersion: 1, body: BODY.replace("one", "two"), summary: "Scope", author: agent, editKind: "scope" });
    seedRecap(source.db, source.task.id, "You get two tables.");
    return source;
  }
  const exportOf = async (source: { bb: ReturnType<typeof setup>["bb"]; store: ReturnType<typeof setup>["store"]; project: { id: string } }, name: string) => {
    const out = join(await directory(), name);
    await exportProject(source.bb, source.store, source.project.id, out);
    return out;
  };
  const edit = async (out: string, change: (manifest: Record<string, any>, records: Record<string, any>[]) => void) => {
    const manifestPath = join(out, "project.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const paths = (manifest.taskIds as string[]).map((id) => join(out, "tasks", `${id}.json`));
    const records = await Promise.all(paths.map(async (path) => JSON.parse(await readFile(path, "utf8"))));
    change(manifest, records);
    await writeFile(manifestPath, jsonText(manifest));
    await Promise.all(paths.map((path, index) => writeFile(path, jsonText(records[index]))));
  };
  /** Rewrites an export as the v29 exporter wrote it: the confirmation columns instead of the Recap field. */
  const asV29 = (out: string, legacy: Record<string, unknown>) => edit(out, (manifest, records) => {
    manifest.version = 29;
    for (const record of records) if (record.plan) {
      for (const field of V30) delete record.plan[field];
      Object.assign(record.plan, { recapConfirmedHash: null, recapConfirmedVersion: null, recapConfirmedAt: null, recapConfirmedBy: null, recapFirstConfirmedAt: null, recapRequestedVersion: null, recapRequestedBy: null, ...legacy });
    }
  });
  const importedHead = async (out: string, taskId: string) => {
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    return createPlanStore(target.bb.storage.database(), target.store.tasks);
  };

  it("round-trips the Overview field, its acknowledgement and the scope change exactly, with no v29 column", async () => {
    const source = await withRecap();
    const out = await exportOf(source, "v30");
    const manifest = JSON.parse(await readFile(join(out, "project.json"), "utf8"));
    // A held acknowledged text is what makes the snapshot v35.
    expect(manifest.version).toBe(35);
    expect(manifest.project).toMatchObject({ strictPlanning: "on" });
    const plan = JSON.parse(await readFile(join(out, "tasks", `${source.task.id}.json`), "utf8")).plan;
    expect(plan).toMatchObject({ recapBaselineBody: SECTION, recapBody: "You get two tables.", recapRevision: 2, recapUpdatedBy: agent.name, recapAckRevision: 1, recapAckBy: "Owner", recapAckAt: expect.any(String), recapFirstAckAt: expect.any(String), scopeChangedAt: expect.any(String) });
    for (const field of V29) expect(plan).not.toHaveProperty(field);
    const before = source.plans.head(source.task.id)!;
    expect(before).toMatchObject({ version: 2, state: "draft", approvedVersion: 1 });
    const targetPlans = await importedHead(out, source.task.id);
    expect(targetPlans.head(source.task.id)).toEqual(before);
    expect(targetPlans.capture(source.task.id)).toEqual(source.plans.capture(source.task.id));
  });

  it("keeps v30 for a snapshot with no held baseline, and refuses the baseline field below v35 and a v35 plan that breaks its pair", async () => {
    const source = await scoped();
    seedRecap(source.db, source.task.id, SECTION);
    const plain = await exportOf(source, "v30-plain");
    expect(JSON.parse(await readFile(join(plain, "project.json"), "utf8")).version).toBe(30);
    expect(JSON.parse(await readFile(join(plain, "tasks", `${source.task.id}.json`), "utf8")).plan).not.toHaveProperty("recapBaselineBody");
    const held = await withRecap();
    const out = await exportOf(held, "v35-rules");
    for (const version of [34, 33, 32, 31, 30]) {
      const older = await exportOf(held, `v${version}-with-baseline`);
      await edit(older, (manifest) => { manifest.version = version; });
      await expect(importProject(setup().bb, setup().store, older, false)).rejects.toThrow(/requires archive v35/);
    }
    const missing = await exportOf(held, "v35-missing");
    await edit(missing, (_manifest, records) => { for (const record of records) if (record.plan) delete record.plan.recapBaselineBody; });
    await expect(importProject(setup().bb, setup().store, missing, false)).rejects.toThrow(/Archive v35 requires recapBaselineBody/);
    const noAck = await exportOf(held, "v35-no-ack");
    await edit(noAck, (_manifest, records) => { for (const record of records) if (record.plan) { record.plan.recapAckRevision = null; record.plan.recapAckAt = null; record.plan.recapAckBy = null; } });
    await expect(importProject(setup().bb, setup().store, noAck, false)).rejects.toThrow(/needs text within 4096 bytes and an acknowledged revision/);
    const huge = await exportOf(held, "v35-huge");
    await edit(huge, (_manifest, records) => { for (const record of records) if (record.plan) record.plan.recapBaselineBody = "x".repeat(4097); });
    await expect(importProject(setup().bb, setup().store, huge, false)).rejects.toThrow(/needs text within 4096 bytes/);
    const current = await exportOf(held, "v35-current");
    await edit(current, (_manifest, records) => { for (const record of records) if (record.plan) { record.plan.recapAckRevision = 2; record.plan.recapBaselineBody = "Some other text."; } });
    await expect(importProject(setup().bb, setup().store, current, false)).rejects.toThrow(/is not the acknowledged current text/);
    // The untouched export still imports, with the pair intact.
    const target = await importedHead(out, held.task.id);
    expect(target.capture(held.task.id)).toMatchObject({ recapAckRevision: 1, recapBaselineBody: SECTION, recapRevision: 2 });
  });

  it("infers the baseline of an older snapshot only when its acknowledged revision is the current text, and never keeps a local one", async () => {
    // r1 read and current: the text is the baseline. r1 read, r2 current: not held.
    const read = await scoped();
    seedRecap(read.db, read.task.id, SECTION);
    seedRecapRead(read.db, read.task.id);
    const same = await exportOf(read, "v34-same");
    await edit(same, (manifest, records) => { manifest.version = 34; for (const record of records) if (record.plan) delete record.plan.recapBaselineBody; });
    expect((await importedHead(same, read.task.id)).capture(read.task.id)).toMatchObject({ recapRevision: 1, recapAckRevision: 1, recapBaselineBody: SECTION });
    const moved = await withRecap();
    // The target has this plan with a local baseline (r1). An older snapshot that says r2 is acknowledged replaces the pair with the text it carries (r2),
    // and one that leaves r1 acknowledged keeps the local pair, which is the same acknowledgement.
    const target = setup();
    const local = createPlanStore(target.bb.storage.database(), target.store.tasks);
    await importProject(target.bb, target.store, await exportOf(moved, "v35-first"), false);
    expect(local.capture(moved.task.id)).toMatchObject({ recapRevision: 2, recapAckRevision: 1, recapBaselineBody: SECTION });
    const older = await exportOf(moved, "v32-moved");
    await edit(older, (manifest, records) => { manifest.version = 32; for (const record of records) if (record.plan) { delete record.plan.recapBaselineBody; record.plan.recapAckRevision = 2; } });
    await importProject(target.bb, target.store, older, true);
    expect(local.capture(moved.task.id)).toMatchObject({ recapRevision: 2, recapAckRevision: 2, recapBaselineBody: "You get two tables." });
    const lost = await exportOf(moved, "v32-lost");
    await edit(lost, (manifest, records) => { manifest.version = 32; for (const record of records) if (record.plan) { delete record.plan.recapBaselineBody; record.plan.recapRevision = 3; } });
    await importProject(target.bb, target.store, lost, true);
    expect(local.capture(moved.task.id)).toMatchObject({ recapRevision: 3, recapAckRevision: 1, recapBaselineBody: null });
  });

  it("maps a v29 plan the way the migration does: the Overview section becomes revision 1, a matching confirmation its acknowledgement", async () => {
    const source = await scoped(LEGACY_BODY);
    const out = await exportOf(source, "v29-match");
    await asV29(out, { recapConfirmedHash: sha(SECTION), recapConfirmedVersion: 1, recapConfirmedAt: "2026-01-02T00:00:00.000Z", recapConfirmedBy: "Owner", recapFirstConfirmedAt: "2026-01-02T00:00:00.000Z" });
    const plans = await importedHead(out, source.task.id);
    const head = plans.head(source.task.id)!;
    expect(plans.capture(source.task.id)).toMatchObject({ recapBody: SECTION, recapRevision: 1, recapUpdatedAt: head.updatedAt, recapUpdatedBy: agent.name, recapAckRevision: 1, recapAckAt: "2026-01-02T00:00:00.000Z", recapAckBy: "Owner", recapFirstAckAt: "2026-01-02T00:00:00.000Z" });
    // The body keeps its section: a plan body is never rewritten.
    expect(plans.capture(source.task.id)!.body).toBe(LEGACY_BODY);
  });

  it("maps a v29 plan without a matching confirmation as unread, and keeps recapFirstConfirmedAt as the first acknowledgement whether or not a section matches or exists", async () => {
    const source = await scoped(LEGACY_BODY);
    const first = "2026-01-02T00:00:00.000Z";
    // No confirmation at all: unread.
    const unread = await exportOf(source, "v29-unread");
    await asV29(unread, {});
    expect((await importedHead(unread, source.task.id)).capture(source.task.id)).toMatchObject({ recapBody: SECTION, recapRevision: 1, recapAckRevision: null, recapAckAt: null, recapFirstAckAt: null });
    // The section was edited after the confirmation (hash mismatch): unread, the cohort marker kept.
    const edited = await exportOf(source, "v29-edited");
    await asV29(edited, { recapConfirmedHash: sha("An older text."), recapConfirmedVersion: 1, recapConfirmedAt: first, recapConfirmedBy: "Owner", recapFirstConfirmedAt: first });
    expect((await importedHead(edited, source.task.id)).capture(source.task.id)).toMatchObject({ recapBody: SECTION, recapAckRevision: null, recapAckAt: null, recapFirstAckAt: first });
    // The section is gone and a Russian heading never counts: nothing to read, the marker kept.
    for (const [name, body] of [["deleted", BODY], ["russian", "# Plan\n\n## Рекап\nВы получаете одну таблицу.\n\n## Steps\n- one\n"]] as const) {
      const gone = await scoped(body);
      const out = await exportOf(gone, `v29-${name}`);
      await asV29(out, { recapConfirmedHash: sha(SECTION), recapConfirmedVersion: 1, recapConfirmedAt: first, recapConfirmedBy: "Owner", recapFirstConfirmedAt: first });
      expect((await importedHead(out, gone.task.id)).capture(gone.task.id)).toMatchObject({ recapBody: null, recapRevision: 0, recapAckRevision: null, recapFirstAckAt: first });
    }
  });

  it("accepts a v28 snapshot: specLabels is ignored, a pending scopeQuestionId becomes scopeChangedAt and there is no Overview", async () => {
    const source = await withRecap();
    const out = await exportOf(source, "v28-in");
    const approvedAt = source.plans.head(source.task.id)!.approvedAt;
    await edit(out, (manifest, records) => {
      manifest.version = 28;
      manifest.project.specLabels = ["Yes", "No"];
      for (const record of records) {
        if (!record.plan) continue;
        for (const field of ["scopeChangedAt", ...V30]) delete record.plan[field];
        record.plan.scopeQuestionId = "01EXAMPLEQUESTION";
      }
    });
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const head = createPlanStore(target.bb.storage.database(), target.store.tasks).capture(source.task.id)!;
    expect(head).toMatchObject({ approvedVersion: 1, scopeChangedAt: approvedAt, recapBody: null, recapRevision: 0, recapAckRevision: null });
    expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ strictPlanning: "on" });
  });

  it("refuses a field of a newer version, and a v29 or v30 plan that lacks its fields or carries the other version's", async () => {
    const source = await withRecap();
    const old = await exportOf(source, "v29-with-v30");
    await edit(old, (manifest) => { manifest.version = 29; });
    await expect(importProject(setup().bb, setup().store, old, false)).rejects.toThrow(/Archive v29 requires scopeChangedAt.*no scopeQuestionId and no v30 recap field/);
    const carrying = await exportOf(source, "v28-carrying");
    await edit(carrying, (manifest, records) => { manifest.version = 28; for (const record of records) if (record.plan) record.plan.scopeQuestionId = null; });
    await expect(importProject(setup().bb, setup().store, carrying, false)).rejects.toThrow(/Overview confirmation of a plan requires archive v29/);
    const missing = await exportOf(source, "v30-missing");
    await edit(missing, (_manifest, records) => { for (const record of records) if (record.plan) delete record.plan.recapFirstAckAt; });
    await expect(importProject(setup().bb, setup().store, missing, false)).rejects.toThrow(/Archive v30 requires scopeChangedAt and the Overview fields/);
    const legacy = await exportOf(source, "v30-legacy");
    await edit(legacy, (_manifest, records) => { for (const record of records) if (record.plan) record.plan.recapRequestedBy = null; });
    await expect(importProject(setup().bb, setup().store, legacy, false)).rejects.toThrow(/no v29 `recap` field/);
    const question = await exportOf(source, "v30-question");
    await edit(question, (_manifest, records) => { for (const record of records) if (record.plan) record.plan.scopeQuestionId = null; });
    await expect(importProject(setup().bb, setup().store, question, false)).rejects.toThrow(/no scopeQuestionId/);
    const unmatched = await exportOf(source, "v30-ack");
    await edit(unmatched, (_manifest, records) => { for (const record of records) if (record.plan) record.plan.recapAckRevision = 9; });
    await expect(importProject(setup().bb, setup().store, unmatched, false)).rejects.toThrow(/Overview revisions of .* do not fit/);
    const mismatch = await exportOf(source, "v30-mismatch");
    await edit(mismatch, (_manifest, records) => { for (const record of records) if (record.plan) { record.plan.approvedVersion = null; record.plan.firstApprovedVersion = null; } });
    await expect(importProject(setup().bb, setup().store, mismatch, false)).rejects.toThrow(/has a scope change but was never approved/);
  });

  it("imports a v27 snapshot with strict planning off, derived approved versions and no Overview state", async () => {
    const source = await withRecap();
    const out = await exportOf(source, "v27-in");
    await edit(out, (manifest, records) => {
      manifest.version = 27;
      delete manifest.project.strictPlanning;
      for (const record of records) {
        for (const question of record.questions) { delete question.spec; for (const entry of question.history) delete entry.spec; }
        if (!record.plan) continue;
        for (const field of ["approvedVersion", "approvedAt", "firstApprovedVersion", "scopeChangedAt", ...V30]) delete record.plan[field];
      }
    });
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(target.store.tasks.getProject(source.project.id)?.strictPlanning).toBe("off");
    expect(createPlanStore(target.bb.storage.database(), target.store.tasks).capture(source.task.id)).toMatchObject({ approvedVersion: 1, scopeChangedAt: null, recapBody: null, recapRevision: 0 });
  });

  it("carries a stored understanding question of release 0.126.0 through a v29 and a v28 import as a plain decision", async () => {
    const source = await seed();
    const db = source.bb.storage.database();
    const plans = createPlanStore(db, source.store.tasks);
    source.store.tasks.updateProject(source.project.id, { strictPlanning: "on" });
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 0, body: BODY, summary: "Plan", author: agent });
    const [first, second, id] = [createUlid(), createUlid(), createUlid()];
    const now = new Date().toISOString();
    db.prepare("INSERT INTO task_questions (id, task_id, payload) VALUES (?, ?, ?)").run(id, source.task.id, JSON.stringify({
      id, taskId: source.task.id, kind: "decision", spec: true, askedByThread: null, prompt: "You get one table.", steps: [], mode: "single",
      options: [{ id: first, label: "Confirm" }, { id: second, label: "Correct" }], allowOther: true, selectedOptionIds: [first], answerText: "Fine.", answeredBy: "Owner",
      revision: 2, createdAt: now, updatedAt: now, history: [],
    }));
    for (const version of [29, 28]) {
      const out = join(await directory(), `legacy-${version}`);
      await exportProject(source.bb, source.store, source.project.id, out);
      if (version === 29) await asV29(out, {});
      else
        await edit(out, (manifest, records) => {
          manifest.version = 28;
          for (const record of records) if (record.plan) {
            for (const field of ["scopeChangedAt", ...V30]) delete record.plan[field];
            record.plan.scopeQuestionId = null;
          }
        });
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      const questions = (await createStructuredStore(target.bb, target.store).handlers.listQuestions({ taskId: source.task.id })).questions;
      expect(questions[0]).toMatchObject({ spec: true, answerText: "Fine." });
      expect(createPlanStore(target.bb.storage.database(), target.store.tasks).capture(source.task.id)).toMatchObject({ recapBody: null, recapAckRevision: null });
    }
  });

  describe("session roles", () => {
    const setRole = (bb: { storage: { database(): any } }, threadId: string, role: string | null) => bb.storage.database().prepare("UPDATE task_threads SET role=? WHERE thread_id=?").run(role, threadId);
    const rolesOf = (bb: { storage: { database(): any } }) => bb.storage.database().prepare("SELECT thread_id, role FROM task_threads ORDER BY thread_id").all();
    const catalogOf = (bb: { storage: { database(): any } }) => bb.storage.database().prepare("SELECT roles, revision FROM session_roles").all();
    async function rolesSnapshot() {
      const source = await seed();
      setRole(source.bb, "thr_saved_worker", "reader");
      source.bb.storage.database().prepare("INSERT INTO session_roles(project_id, roles, revision, updated_at) VALUES (?, ?, 4, ?)")
        .run(source.project.id, JSON.stringify([{ key: "executor", label: "Implementer" }]), new Date().toISOString());
      const out = join(await directory(), "snapshot");
      await exportProject(source.bb, source.store, source.project.id, out);
      const manifestPath = join(out, "project.json");
      const recordPath = join(out, "tasks", `${source.task.id}.json`);
      return { ...source, out, manifestPath, recordPath, manifest: async () => JSON.parse(await readFile(manifestPath, "utf8")), record: async () => JSON.parse(await readFile(recordPath, "utf8")) };
    }

    it("writes v32 only when a role or a custom catalog exists, and round-trips a role the catalog no longer lists", async () => {
      const f = await rolesSnapshot();
      const manifest = await f.manifest();
      expect(manifest).toMatchObject({ version: 32, sessionRoles: [{ key: "executor", label: "Implementer" }] });
      expect((await f.record()).threads).toEqual([expect.objectContaining({ threadId: "thr_saved_worker", role: "reader" })]);
      const target = setup();
      await importProject(target.bb, target.store, f.out, false);
      expect(rolesOf(target.bb)).toEqual([{ thread_id: "thr_saved_worker", role: "reader" }]); // retired: not in the imported catalog
      expect(catalogOf(target.bb)).toEqual([{ roles: JSON.stringify([{ key: "executor", label: "Implementer" }]), revision: 1 }]);
      // A project with neither keeps the older version and writes no role fields.
      const plain = await seed();
      const again = join(await directory(), "snapshot");
      await exportProject(plain.bb, plain.store, plain.project.id, again);
      expect(JSON.parse(await readFile(join(again, "project.json"), "utf8"))).not.toHaveProperty("sessionRoles");
      expect(JSON.parse(await readFile(join(again, "tasks", `${plain.task.id}.json`), "utf8")).threads[0]).not.toHaveProperty("role");
      expect(JSON.parse(await readFile(join(again, "project.json"), "utf8")).version).toBe(30);
      // A default catalog written explicitly is not a custom one.
      plain.bb.storage.database().prepare("INSERT INTO session_roles(project_id, roles, revision, updated_at) VALUES (?, ?, 1, ?)").run(plain.project.id, JSON.stringify([
        { key: "lead", label: "Lead" }, { key: "planner", label: "Planner" }, { key: "critic", label: "Critic" }, { key: "designer", label: "Designer" },
        { key: "executor", label: "Executor" }, { key: "reader", label: "Reader" }, { key: "qa", label: "QA" }, { key: "scout", label: "Scout" }]), new Date().toISOString());
      await rm(again, { recursive: true, force: true });
      await exportProject(plain.bb, plain.store, plain.project.id, again);
      expect(JSON.parse(await readFile(join(again, "project.json"), "utf8")).version).toBe(30);
    });

    it("refuses role fields in an older format and malformed v32 data, importing nothing", async () => {
      const f = await rolesSnapshot();
      const record = await f.record();
      const manifest = await f.manifest();
      const attempts: Array<[string, () => Promise<void>, RegExp]> = [
        ["role in v31", async () => { await writeFile(f.manifestPath, jsonText({ ...manifest, version: 31, sessionRoles: undefined })); }, /require archive v32/],
        ["catalog in v31", async () => { await writeFile(f.recordPath, jsonText({ ...record, threads: record.threads.map(({ role: _role, ...rest }: any) => rest) })); await writeFile(f.manifestPath, jsonText({ ...manifest, version: 31 })); }, /require archive v32/],
        ["bad key", async () => { await writeFile(f.manifestPath, jsonText({ ...manifest, sessionRoles: [{ key: "Bad Key", label: "x" }] })); }, /key/],
        ["duplicate key", async () => { await writeFile(f.manifestPath, jsonText({ ...manifest, sessionRoles: [{ key: "a", label: "x" }, { key: "a", label: "y" }] })); }, /duplicate key/],
        ["bad role on a thread", async () => { await writeFile(f.recordPath, jsonText({ ...record, threads: [{ ...record.threads[0], role: "Not A Slug" }] })); }, /role/],
        ["two leads", async () => { await writeFile(f.recordPath, jsonText({ ...record, threads: [{ ...record.threads[0], role: "lead" }, { ...record.threads[0], id: createUlid(), threadId: "thr_second", role: "lead" }] })); }, /more than one current lead/],
      ];
      for (const [name, change, message] of attempts) {
        await writeFile(f.manifestPath, jsonText(manifest));
        await writeFile(f.recordPath, jsonText(record));
        await change();
        const target = setup();
        await expect(importProject(target.bb, target.store, f.out, false), name).rejects.toThrow(message);
        expect(target.store.tasks.listProjects(), name).toEqual([]);
      }
    });

    it("round-trips a current and a former lead on one card, and refuses an inconsistent marker", async () => {
      const f = await rolesSnapshot();
      f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_current", presetName: "Preset", title: "Current", liveStatus: "idle" });
      f.bb.storage.database().prepare("UPDATE task_threads SET role='lead', historical_lead=1 WHERE thread_id='thr_saved_worker'").run();
      f.bb.storage.database().prepare("UPDATE task_threads SET role='lead' WHERE thread_id='thr_current'").run();
      await rm(f.out, { recursive: true, force: true });
      await exportProject(f.bb, f.store, f.project.id, f.out);
      const record = await f.record();
      expect(record.threads.map((thread: { threadId: string; role: string; historicalLead: boolean }) => [thread.threadId, thread.role, thread.historicalLead]).sort()).toEqual([["thr_current", "lead", false], ["thr_saved_worker", "lead", true]]);
      const target = setup();
      await importProject(target.bb, target.store, f.out, false);
      expect(target.bb.storage.database().prepare("SELECT thread_id, role, historical_lead FROM task_threads ORDER BY thread_id").all()).toEqual([
        { thread_id: "thr_current", role: "lead", historical_lead: 0 }, { thread_id: "thr_saved_worker", role: "lead", historical_lead: 1 }]);
      // The marker needs the lead role, and an older format carries none, so an older snapshot cannot set or erase it.
      const bad = [
        async () => writeFile(f.recordPath, jsonText({ ...record, threads: record.threads.map((thread: any) => thread.historicalLead ? { ...thread, role: "reader" } : thread) })),
        async () => { await writeFile(f.manifestPath, jsonText({ ...(await f.manifest()), version: 31, sessionRoles: undefined })); await writeFile(f.recordPath, jsonText({ ...record, threads: record.threads.map(({ role: _role, ...rest }: any) => rest) })); },
      ];
      for (const change of bad) {
        await writeFile(f.recordPath, jsonText(record));
        await change();
        await expect(importProject(setup().bb, setup().store, f.out, false)).rejects.toThrow(/former lead without the lead role|require archive v32/);
      }
      const older = JSON.parse(JSON.stringify(record));
      older.threads = older.threads.map(({ role: _role, historicalLead: _marker, ...rest }: any) => rest);
      delete older.retiredLeads;
      await writeFile(f.recordPath, jsonText(older));
      await writeFile(f.manifestPath, jsonText({ ...(await f.manifest()), version: 30, sessionRoles: undefined }));
      await importProject(target.bb, target.store, f.out, true);
      expect(target.bb.storage.database().prepare("SELECT thread_id, historical_lead FROM task_threads ORDER BY thread_id").all()).toEqual([{ thread_id: "thr_current", historical_lead: 0 }, { thread_id: "thr_saved_worker", historical_lead: 1 }]);
    });

    it("keeps the local roles and catalog when an older snapshot is imported over them", async () => {
      const f = await rolesSnapshot();
      const target = setup();
      await importProject(target.bb, target.store, f.out, false);
      // What a v30 export of the same project holds: no role on a thread, no catalog.
      const out = f.out;
      const record = await f.record();
      await writeFile(f.recordPath, jsonText((({ retiredLeads: _retired, ...kept }: any) => ({ ...kept, threads: record.threads.map(({ role: _role, historicalLead: _marker, ...rest }: any) => rest) }))(record)));
      const { sessionRoles: _catalog, ...manifest } = await f.manifest();
      await writeFile(f.manifestPath, jsonText({ ...manifest, version: 30 }));
      await importProject(target.bb, target.store, out, true);
      expect(rolesOf(target.bb)).toEqual([{ thread_id: "thr_saved_worker", role: "reader" }]);
      expect(catalogOf(target.bb)).toHaveLength(1);
    });

    it("carries a retired lead as history: v32 without any catalog, imported once, never next to a live link of the same session", async () => {
      const source = await seed();
      setRole(source.bb, "thr_saved_worker", "lead");
      const link = source.store.tasks.getTaskThreadByThreadId(source.task.id, "thr_saved_worker")!;
      source.store.tasks.retireTaskThread(link.id, "archived"); // automatic cleanup removed the link of an archived lead
      const out = join(await directory(), "snapshot");
      await exportProject(source.bb, source.store, source.project.id, out);
      expect(JSON.parse(await readFile(join(out, "project.json"), "utf8")).version).toBe(32);
      const record = JSON.parse(await readFile(join(out, "tasks", `${source.task.id}.json`), "utf8"));
      expect(record.threads).toEqual([]);
      expect(record.retiredLeads).toEqual([expect.objectContaining({ id: link.id, threadId: "thr_saved_worker", role: "lead", historicalLead: true, reason: "archived" })]);
      const retiredOf = (bb: { storage: { database(): any } }) => bb.storage.database().prepare("SELECT id, thread_id, reason, attached_at FROM task_retired_leads").all();
      const target = setup();
      await importProject(target.bb, target.store, out, false);
      expect(retiredOf(target.bb)).toEqual([{ id: link.id, thread_id: "thr_saved_worker", reason: "archived", attached_at: link.attachedAt }]);
      expect(rolesOf(target.bb)).toEqual([]);
      await importProject(target.bb, target.store, out, false); // the same snapshot again changes nothing
      expect(retiredOf(target.bb)).toHaveLength(1);
      // The same session attached again locally is live: the imported record is not kept as a second line.
      const live = setup();
      live.store.tasks.createProject({ name: "x", prefix: "ZZZ", color: "blue" });
      await importProject(live.bb, live.store, out, false);
      live.store.tasks.upsertTaskThread({ taskId: source.task.id, threadId: "thr_saved_worker", presetName: "Preset", title: "Again", liveStatus: "idle" });
      expect(retiredOf(live.bb)).toEqual([]);
      // An older snapshot of the project leaves the local record alone; older formats and an attached-and-retired session are refused.
      const older = JSON.parse(JSON.stringify(record));
      delete older.retiredLeads;
      await writeFile(join(out, "tasks", `${source.task.id}.json`), jsonText(older));
      await importProject(target.bb, target.store, out, true);
      expect(retiredOf(target.bb)).toHaveLength(1);
      await writeFile(join(out, "tasks", `${source.task.id}.json`), jsonText(record));
      const manifest = JSON.parse(await readFile(join(out, "project.json"), "utf8"));
      await writeFile(join(out, "project.json"), jsonText({ ...manifest, version: 31 }));
      await expect(importProject(setup().bb, setup().store, out, false)).rejects.toThrow(/Retired leads require archive v32/);
      await writeFile(join(out, "project.json"), jsonText(manifest));
      await writeFile(join(out, "tasks", `${source.task.id}.json`), jsonText({ ...record, threads: [{ ...link, role: "lead", historicalLead: true }] }));
      await expect(importProject(setup().bb, setup().store, out, false)).rejects.toThrow(/as attached and as a retired lead/);
    });

    it("hands a lead over within one import, and rolls back a merge that would leave two leads", async () => {
      const f = await rolesSnapshot();
      const target = setup();
      setRole(f.bb, "thr_saved_worker", "lead");
      const second = f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_second", presetName: "Preset", title: "Second", liveStatus: "idle" });
      await rm(f.out, { recursive: true, force: true });
      await exportProject(f.bb, f.store, f.project.id, f.out);
      await importProject(target.bb, target.store, f.out, false);
      expect(rolesOf(target.bb)).toEqual([{ thread_id: "thr_saved_worker", role: "lead" }, { thread_id: "thr_second", role: null }]);
      // The snapshot hands the lead to the other session: the locally held lead is released first.
      setRole(f.bb, "thr_saved_worker", null);
      setRole(f.bb, "thr_second", "lead");
      await rm(f.out, { recursive: true, force: true });
      await exportProject(f.bb, f.store, f.project.id, f.out);
      await importProject(target.bb, target.store, f.out, true);
      expect(rolesOf(target.bb)).toEqual([{ thread_id: "thr_saved_worker", role: null }, { thread_id: "thr_second", role: "lead" }]);
      // A local lead that the snapshot does not release collides with the snapshot's lead: nothing of the import stays.
      setRole(target.bb, "thr_second", null);
      setRole(target.bb, "thr_saved_worker", "lead");
      const before = JSON.stringify([rolesOf(target.bb), catalogOf(target.bb)]);
      const record = JSON.parse(await readFile(join(f.out, "tasks", `${f.task.id}.json`), "utf8"));
      record.threads = record.threads.filter((thread: { threadId: string }) => thread.threadId === "thr_second");
      await writeFile(join(f.out, "tasks", `${f.task.id}.json`), jsonText(record));
      await writeFile(f.manifestPath, jsonText({ ...(await f.manifest()), sessionRoles: [{ key: "lead", label: "Boss" }] }));
      await expect(importProject(target.bb, target.store, f.out, true)).rejects.toThrow(/two current lead sessions/);
      expect(JSON.stringify([rolesOf(target.bb), catalogOf(target.bb)])).toBe(before);
      expect(second.role).toBeNull();
    });
  });

  describe("plan exemption", () => {
    const exempt = (bb: { storage: { database(): any } }, taskId: string, reason = "small change", by = "thr_manager") =>
      bb.storage.database().prepare("INSERT OR REPLACE INTO task_plan_exemptions(task_id, reason, by_thread_id, at) VALUES (?, ?, ?, ?)").run(taskId, reason, by, "2026-12-03T10:00:00.000Z");
    const recordsOf = (bb: { storage: { database(): any } }) => bb.storage.database().prepare("SELECT task_id, reason, by_thread_id FROM task_plan_exemptions ORDER BY task_id").all();
    async function exemptSnapshot() {
      const source = await seed();
      exempt(source.bb, source.task.id);
      source.bb.storage.database().prepare("UPDATE projects SET plan_exemption_policy='lead_or_manager' WHERE id=?").run(source.project.id);
      const out = join(await directory(), "snapshot");
      await exportProject(source.bb, source.store, source.project.id, out);
      const manifestPath = join(out, "project.json");
      const recordPath = join(out, "tasks", `${source.task.id}.json`);
      return { ...source, out, manifestPath, recordPath, manifest: async () => JSON.parse(await readFile(manifestPath, "utf8")), record: async () => JSON.parse(await readFile(recordPath, "utf8")) };
    }

    it("writes v33 only when a record exists, never exports the policy, and round-trips the record", async () => {
      const f = await exemptSnapshot();
      const manifest = await f.manifest();
      expect(manifest.version).toBe(33);
      expect(JSON.stringify(manifest)).not.toMatch(/planExemptionPolicy|plan_exemption_policy|lead_or_manager/);
      expect((await f.record()).planExemption).toEqual({ reason: "small change", byThreadId: "thr_manager", at: "2026-12-03T10:00:00.000Z" });
      const target = setup();
      await importProject(target.bb, target.store, f.out, false);
      expect(recordsOf(target.bb)).toEqual([{ task_id: f.task.id, reason: "small change", by_thread_id: "thr_manager" }]);
      // The policy is local: the restored record acts only once this machine enables it.
      expect(target.store.tasks.getProject(f.project.id)?.planExemptionPolicy).toBe("off");
      expect(target.store.tasks.planExemptions([target.store.tasks.getTask(f.task.id)!]).get(f.task.id)).toMatchObject({ active: false });
      // Without a record the version selection is what it was, and no field is written.
      const plain = await seed();
      const again = join(await directory(), "snapshot");
      await exportProject(plain.bb, plain.store, plain.project.id, again);
      expect(JSON.parse(await readFile(join(again, "project.json"), "utf8")).version).toBe(30);
      expect(JSON.parse(await readFile(join(again, "tasks", `${plain.task.id}.json`), "utf8"))).not.toHaveProperty("planExemption");
      // A role keeps v32 and a record raises it to v33.
      plain.bb.storage.database().prepare("UPDATE task_threads SET role='reader'").run();
      await rm(again, { recursive: true, force: true });
      await exportProject(plain.bb, plain.store, plain.project.id, again);
      expect(JSON.parse(await readFile(join(again, "project.json"), "utf8")).version).toBe(32);
    });

    it("refuses an older manifest, a record with a plan, malformed actor metadata and an unsafe reason, importing nothing", async () => {
      const f = await exemptSnapshot();
      const record = await f.record();
      const manifest = await f.manifest();
      const planned = createPlanStore(f.bb.storage.database(), f.store.tasks);
      planned.save({ taskId: f.child.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nDo it.\n", summary: "Plan", author: { kind: "person", threadId: null, name: "Owner" } });
      const withPlan = JSON.parse(JSON.stringify(planned.capture(f.child.id)));
      const attempts: Array<[string, () => Promise<void>, RegExp]> = [
        ["v32", async () => { await writeFile(f.manifestPath, jsonText({ ...manifest, version: 32 })); }, /requires archive v33/],
        ["a plan", async () => { await writeFile(f.recordPath, jsonText({ ...record, plan: withPlan })); }, /exemption and a plan/],
        ["actor", async () => { await writeFile(f.recordPath, jsonText({ ...record, planExemption: { ...record.planExemption, byThreadId: "someone" } })); }, /malformed plan exemption/],
        ["secret", async () => { await writeFile(f.recordPath, jsonText({ ...record, planExemption: { ...record.planExemption, reason: "ghp_" + "a".repeat(36) } })); }, /malformed plan exemption/],
        ["lines", async () => { await writeFile(f.recordPath, jsonText({ ...record, planExemption: { ...record.planExemption, reason: "two\nlines" } })); }, /malformed plan exemption/],
        ["empty", async () => { await writeFile(f.recordPath, jsonText({ ...record, planExemption: { ...record.planExemption, reason: " " } })); }, /malformed plan exemption/],
        ["time", async () => { await writeFile(f.recordPath, jsonText({ ...record, planExemption: { ...record.planExemption, at: "yesterday" } })); }, /malformed plan exemption/],
        ["extra field", async () => { await writeFile(f.recordPath, jsonText({ ...record, planExemption: { ...record.planExemption, active: true } })); }, /active|Unrecognized/],
        ["policy", async () => { await writeFile(f.manifestPath, jsonText({ ...manifest, project: { ...manifest.project, planExemptionPolicy: "manager" } })); }, /planExemptionPolicy|Unrecognized/],
      ];
      for (const [name, change, message] of attempts) {
        await writeFile(f.manifestPath, jsonText(manifest));
        await writeFile(f.recordPath, jsonText(record));
        await change();
        const target = setup();
        await expect(importProject(target.bb, target.store, f.out, false), name).rejects.toThrow(message);
        expect(target.store.tasks.listProjects(), name).toEqual([]);
      }
    });

    it("leaves local records alone for an older snapshot, replaces them for v33, and lets an imported plan end the exemption", async () => {
      const f = await exemptSnapshot();
      const target = setup();
      await importProject(target.bb, target.store, f.out, false);
      exempt(target.bb, f.child.id, "local only");
      // A v30 snapshot of the same project says nothing about exemptions.
      const older = await seed();
      const olderOut = join(await directory(), "older");
      await exportProject(older.bb, older.store, older.project.id, olderOut);
      const olderTarget = setup();
      await importProject(olderTarget.bb, olderTarget.store, olderOut, false);
      exempt(olderTarget.bb, older.task.id, "kept");
      await importProject(olderTarget.bb, olderTarget.store, olderOut, true);
      expect(recordsOf(olderTarget.bb)).toEqual([{ task_id: older.task.id, reason: "kept", by_thread_id: "thr_manager" }]);
      // A v33 snapshot is the whole truth: a card without a record has none afterwards.
      await importProject(target.bb, target.store, f.out, true);
      expect(recordsOf(target.bb)).toEqual([{ task_id: f.task.id, reason: "small change", by_thread_id: "thr_manager" }]);
      // An older snapshot that carries a plan for the card ends a local exemption, whatever it says about exemptions.
      const planOut = join(await directory(), "planned");
      const holder = setup();
      await importProject(holder.bb, holder.store, olderOut, false);
      exempt(holder.bb, older.task.id, "will end");
      createPlanStore(older.bb.storage.database(), older.store.tasks).save({ taskId: older.task.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nDo it.\n", summary: "Plan", author: { kind: "person", threadId: null, name: "Owner" } });
      await exportProject(older.bb, older.store, older.project.id, planOut);
      expect(JSON.parse(await readFile(join(planOut, "project.json"), "utf8")).version).toBe(30);
      await importProject(holder.bb, holder.store, planOut, true);
      expect(recordsOf(holder.bb)).toEqual([]);
    });
  });
});

describe("archive v34: the Overview gate facts", () => {
  const agentAuthor = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" } as const;
  const ownerAuthor = { kind: "person", threadId: null, name: "Owner" } as const;
  /** A project with a plan approved by the critic, Recap r1, and the owner's Approve of it recorded with the gate on. */
  async function gateSnapshot(facts: boolean) {
    const source = await seed();
    source.store.tasks.updateProject(source.project.id, { planning: "required", strictPlanning: "on" });
    const plans = createPlanStore(source.bb.storage.database(), source.store.tasks);
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nDo it.\n", summary: "Plan", author: agentAuthor });
    plans.setState(source.task.id, "approved", ownerAuthor);
    const db = source.bb.storage.database();
    seedRecap(db, source.task.id, "You get one table.");
    if (facts) seedRecapRead(db, source.task.id, { approved: true });
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const manifestPath = join(out, "project.json");
    const recordPath = join(out, "tasks", `${source.task.id}.json`);
    return { ...source, plans, out, manifestPath, recordPath, manifest: async () => JSON.parse(await readFile(manifestPath, "utf8")), record: async () => JSON.parse(await readFile(recordPath, "utf8")) };
  }
  const row = (bb: { storage: { database(): any } }, taskId: string) => bb.storage.database().prepare("SELECT * FROM task_plans WHERE task_id=?").get(taskId);

  it("writes the gate facts only for a plan that has them, exports no project switch and round-trips the facts", async () => {
    const f = await gateSnapshot(true);
    const manifest = await f.manifest();
    // An Approve also reads the Recap, so its text is the held baseline: the snapshot is v35, which still carries the gate facts.
    expect(manifest.version).toBe(35);
    expect(JSON.stringify(manifest)).not.toMatch(/requireRecapApproval|require_recap_approval/);
    expect((await f.record()).plan).toMatchObject({ recapGateApprovedRevision: 1, recapRefreshRequired: false, recapChangesRevision: null, recapBaselineBody: expect.any(String) });
    const target = setup();
    await importProject(target.bb, target.store, f.out, false);
    expect(row(target.bb, f.task.id)).toMatchObject({ recap_gate_approved_revision: 1, recap_refresh_required: 0 });
    // An import over the same snapshot finds no conflict.
    await importProject(target.bb, target.store, f.out, true);
    // Without any fact the snapshot keeps its older version and writes no field.
    const plain = await gateSnapshot(false);
    expect((await plain.manifest()).version).toBe(30);
    expect((await plain.record()).plan).not.toHaveProperty("recapGateApprovedRevision");
  });

  it("round-trips an owed refresh and a request for changes", async () => {
    const f = await gateSnapshot(false);
    f.bb.storage.database().prepare("UPDATE task_plans SET recap_refresh_required=1, recap_changes_revision=1, recap_changes_comment='Cut it.', recap_changes_at='2026-12-03T10:00:00.000Z', recap_changes_by='Owner' WHERE task_id=?").run(f.task.id);
    const out = join(await directory(), "snapshot");
    await exportProject(f.bb, f.store, f.project.id, out);
    expect(JSON.parse(await readFile(join(out, "project.json"), "utf8")).version).toBe(34);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    expect(row(target.bb, f.task.id)).toMatchObject({ recap_refresh_required: 1, recap_changes_revision: 1, recap_changes_comment: "Cut it.", recap_changes_by: "Owner" });
  });

  it("refuses the facts in an older manifest, an approval that is not an acknowledged revision or is newer than the Overview, and a request without a comment", async () => {
    const f = await gateSnapshot(true);
    const manifest = await f.manifest();
    const record = await f.record();
    const attempts: Array<[string, () => Promise<void>, RegExp]> = [
      ["v33", async () => { await writeFile(f.manifestPath, jsonText({ ...manifest, version: 33 })); }, /require archive v34/],
      ["not acknowledged", async () => { await writeFile(f.recordPath, jsonText({ ...record, plan: { ...record.plan, recapAckRevision: null, recapAckAt: null, recapAckBy: null } })); }, /not an acknowledged one/],
      ["newer than the Overview", async () => { await writeFile(f.recordPath, jsonText({ ...record, plan: { ...record.plan, recapGateApprovedRevision: 2, recapAckRevision: 2 } })); }, /newer than the Overview|do not fit/],
      ["no comment", async () => { await writeFile(f.recordPath, jsonText({ ...record, plan: { ...record.plan, recapChangesRevision: 1, recapChangesComment: " " } })); }, /no comment/],
      ["changes beyond the Overview", async () => { await writeFile(f.recordPath, jsonText({ ...record, plan: { ...record.plan, recapChangesRevision: 3, recapChangesComment: "x" } })); }, /does not fit its Overview/],
    ];
    for (const [name, change, message] of attempts) {
      await writeFile(f.manifestPath, jsonText(manifest));
      await writeFile(f.recordPath, jsonText(record));
      await change();
      const target = setup();
      await expect(importProject(target.bb, target.store, f.out, false), name).rejects.toThrow(message);
      expect(target.store.tasks.listProjects(), name).toEqual([]);
    }
  });

  it("keeps local role guidance when importing an archive that omits the setting", async () => {
    const f = await gateSnapshot(false);
    const target = setup();
    await importProject(target.bb, target.store, f.out, false);
    target.store.tasks.updateProject(f.project.id, { sessionRoleInstructions: "Review role assignments before closing." });
    await importProject(target.bb, target.store, f.out, false);
    expect(target.store.tasks.getProject(f.project.id)?.sessionRoleInstructions).toBe("Review role assignments before closing.");
    const out = join(await directory(), "role-instructions");
    await exportProject(target.bb, target.store, f.project.id, out);
    const manifest = JSON.parse(await readFile(join(out, "project.json"), "utf8"));
    expect(manifest.version).toBe(30);
    expect(manifest.project).not.toHaveProperty("sessionRoleInstructions");
  });

  it("imports an older snapshot with no approval: absent facts never approve", async () => {
    const f = await gateSnapshot(false);
    const target = setup();
    await importProject(target.bb, target.store, f.out, false);
    expect(row(target.bb, f.task.id)).toMatchObject({ recap_gate_approved_revision: null, recap_refresh_required: 0, recap_changes_revision: null });
  });
});

it("omits the deployment branch selection from archives and keeps the local value on import", async () => {
  const f = await seed();
  const git = createGitSyncStore(f.bb.storage.database());
  const config = git.config(f.project.id);
  git.setConfig(f.project.id, { ...config, postMergeBranches: ["main"], postMergeWorkflows: ["Publish"] });
  const out = join(await directory(), "deployment-bases");
  await exportProject(f.bb, f.store, f.project.id, out);
  const manifest = JSON.parse(await readFile(join(out, "project.json"), "utf8"));
  expect(manifest.version).toBe(30);
  expect(manifest.gitSync).not.toHaveProperty("postMergeBranches");
  git.setConfig(f.project.id, { ...config, postMergeBranches: ["release/stable"] });
  await importProject(f.bb, f.store, out, true);
  expect(git.config(f.project.id)).toMatchObject({ postMergeBranches: ["release/stable"], postMergeWorkflows: ["Publish"] });
});

describe("Overview notes in an archive", () => {
  const author = { kind: "agent" as const, threadId: "thr_plan", name: "agent (thr_plan)" };
  async function withNotes() {
    const source = await seed();
    source.store.tasks.updateProject(source.project.id, { strictPlanning: "on" });
    const db = source.bb.storage.database();
    const plans = createPlanStore(db, source.store.tasks);
    plans.save({ taskId: source.task.id, op: "replace", baseVersion: 0, body: "# Plan\n\nSteps.", summary: "First", author } as Parameters<typeof plans.save>[0]);
    seedRecap(db, source.task.id, "You get one table.\n\nOut of scope: the UI.", author.name);
    seedRecapNotes(db, source.task.id);
    const notes = createRecapNoteStore(db);
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const recordPath = join(out, "tasks", `${source.task.id}.json`);
    return { ...source, out, notes, db, manifestPath: join(out, "project.json"), recordPath, record: async () => JSON.parse(await readFile(recordPath, "utf8")), manifest: async () => JSON.parse(await readFile(join(out, "project.json"), "utf8")) };
  }

  it("writes v36 only where a card has notes, without receipts, and round-trips them", async () => {
    const f = await withNotes();
    expect(await f.manifest()).toMatchObject({ version: 36 });
    const record = await f.record();
    expect(record.recapNotes).toHaveLength(2);
    expect(JSON.stringify(record)).not.toContain("receipt");
    const target = setup();
    await importProject(target.bb, target.store, f.out, false);
    const imported = createRecapNoteStore(target.bb.storage.database()).capture(f.task.id);
    expect(imported).toEqual(f.notes.capture(f.task.id));
    expect(imported.map((note) => note.state)).toEqual(["addressed", "sent"]);
    // An import never replays a send: no receipt arrives.
    expect(target.bb.storage.database().prepare("SELECT COUNT(*) AS n FROM task_recap_send_receipts").get()).toEqual({ n: 0 });
    // A project without notes keeps its older version and writes no field.
    const plain = await seed();
    const again = join(await directory(), "snapshot");
    await exportProject(plain.bb, plain.store, plain.project.id, again);
    expect(JSON.parse(await readFile(join(again, "project.json"), "utf8")).version).toBe(30);
    expect(JSON.parse(await readFile(join(again, "tasks", `${plain.task.id}.json`), "utf8"))).not.toHaveProperty("recapNotes");
  });

  it("refuses the field in an older format and inconsistent records, importing nothing", async () => {
    const f = await withNotes();
    const record = await f.record();
    const manifest = await f.manifest();
    const note = record.recapNotes[0];
    const attempts: Array<[string, () => Promise<void>, RegExp]> = [
      ["v35", async () => { await writeFile(f.manifestPath, jsonText({ ...manifest, version: 35 })); }, /require archive v36/],
      ["revision beyond the Overview", async () => { await writeFile(f.recordPath, jsonText({ ...record, recapNotes: [{ ...note, madeOnRevision: 5 }, record.recapNotes[1]] })); }, /does not have/],
      ["duplicate number", async () => { await writeFile(f.recordPath, jsonText({ ...record, recapNotes: [note, { ...record.recapNotes[1], number: 1 }] })); }, /appears twice/],
      ["duplicate id", async () => { await writeFile(f.recordPath, jsonText({ ...record, recapNotes: [note, { ...record.recapNotes[1], id: note.id }] })); }, /appears twice/],
      ["draft with a send record", async () => { await writeFile(f.recordPath, jsonText({ ...record, recapNotes: [{ ...note, state: "draft" }, record.recapNotes[1]] })); }, /draft/],
      ["sent without a send record", async () => { await writeFile(f.recordPath, jsonText({ ...record, recapNotes: [{ ...record.recapNotes[1], sentInRevision: null, sentAt: null }, note] })); }, /sent/],
      ["no plan", async () => { await writeFile(f.recordPath, jsonText({ ...record, plan: null })); }, /need a plan/],
      ["a secret", async () => { await writeFile(f.recordPath, jsonText({ ...record, recapNotes: [{ ...note, body: `leak ghp_${"a".repeat(36)}` }, record.recapNotes[1]] })); }, /ghp|secret|GitHub/i],
    ];
    for (const [name, change, message] of attempts) {
      await writeFile(f.manifestPath, jsonText(manifest));
      await writeFile(f.recordPath, jsonText(record));
      await change();
      const target = setup();
      await expect(importProject(target.bb, target.store, f.out, false), name).rejects.toThrow(message);
      expect(target.store.tasks.listProjects(), name).toEqual([]);
    }
  });

  it("merges: a differing local set is a conflict without --overwrite and is replaced with it; an older snapshot leaves local notes alone", async () => {
    const f = await withNotes();
    const before = JSON.stringify(f.notes.capture(f.task.id));
    f.db.prepare("UPDATE task_recap_notes SET body = 'Changed locally.' WHERE number = 1").run();
    await expect(importProject(f.bb, f.store, f.out, false)).rejects.toThrow(/Overview notes .* --overwrite/);
    expect(f.notes.capture(f.task.id)[0]!.body).toBe("Changed locally.");
    await importProject(f.bb, f.store, f.out, true);
    expect(JSON.stringify(f.notes.capture(f.task.id))).toBe(before);
    // A v35 snapshot (no Recap notes) imported over the same project keeps them.
    const manifest = await f.manifest();
    const record = await f.record();
    const { recapNotes: _dropped, ...rest } = record;
    await writeFile(f.manifestPath, jsonText({ ...manifest, version: 35 }));
    await writeFile(f.recordPath, jsonText(rest));
    await importProject(f.bb, f.store, f.out, true);
    expect(JSON.stringify(f.notes.capture(f.task.id))).toBe(before);
  });

  it("refuses a snapshot whose plan would replace the Overview the local notes were written on", async () => {
    const f = await withNotes();
    const manifest = await f.manifest();
    const record = await f.record();
    const { recapNotes: _dropped, ...rest } = record;
    const plan = { ...rest.plan, recapBody: "Entirely new.", recapRevision: 1, recapAckRevision: null, recapAckAt: null, recapAckBy: null };
    // The same revision count keeps the notes valid; a snapshot with no Recap at all does not.
    await writeFile(f.manifestPath, jsonText({ ...manifest, version: 35 }));
    await writeFile(f.recordPath, jsonText({ ...rest, plan: { ...plan, recapBody: null, recapRevision: 0, recapUpdatedAt: null, recapUpdatedBy: null } }));
    await expect(importProject(f.bb, f.store, f.out, true)).rejects.toThrow(/would replace the Overview/);
    expect(f.notes.capture(f.task.id)).toHaveLength(2);
  });
});

describe("Staffing history in an archive", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const digest = "a".repeat(64);
  async function withStaffing() {
    const source = await seed();
    const db = source.bb.storage.database();
    db.prepare("INSERT INTO staffing_rounds(id, task_id, number, state, revision, declared_by, created_at) VALUES ('round-1', ?, 1, 'open', 4, 'thr_lead', ?)").run(source.task.id, at);
    const quota = JSON.stringify({ unavailable: true, observedAt: at });
    const role = db.prepare("INSERT INTO staffing_roles(round_id, role, state, reason, lead_profile, lead_reason, lead_by, lead_at, lead_quota, lead_catalog, planner_profile, planner_reason, planner_by, planner_at, planner_quota, planner_catalog, inputs, above_default_reason, agreed_profile, agreed_how, agreed_by, agreed_at, agreed_reason) VALUES ('round-1', ?, ?, 'Work', 'standard', 'Fits', 'thr_lead', ?, ?, ?, 'standard', 'Same', 'thr_planner', ?, ?, ?, ?, 'SENTINEL_ABOVE_DEFAULT', ?, 'match', 'Work Board', ?, 'Both proposals match.')");
    const inputs = JSON.stringify({ task: "SENTINEL_TASK_TEXT" });
    role.run("executor", "started", at, quota, digest, at, quota, digest, inputs, "standard", at);
    role.run("qa", "agreed", at, quota, digest, at, quota, digest, inputs, "standard", at);
    db.prepare("INSERT INTO staffing_roles(round_id, role, state, reason) VALUES ('round-1', 'designer', 'waiting', 'Mockups')").run();
    db.prepare("INSERT INTO staffing_launches(attempt_id, task_id, round_id, role, kind, profile_key, thread_id, tier, provider_id, model_id, effort, catalog_revision, fallback_reason, attachment, created_at, env_kind, env_base_branch, task_sha256, brief_sha256, fence_released_at) VALUES ('attempt-1', ?, 'round-1', 'executor', 'automatic', 'standard', 'thr_child', 'medium', 'provider-a', 'model-a', 'high', ?, NULL, 'unconfirmed', ?, 'worktree', 'release/example', ?, NULL, NULL)").run(source.task.id, digest, at, digest);
    db.prepare("INSERT INTO staffing_outcomes(attempt_id, task_id, version, data, created_at) VALUES ('attempt-1', ?, 1, ?, ?)").run(source.task.id, JSON.stringify({ role: "executor", profileKey: "standard", threadId: "thr_child", actual: { providerId: "provider-a", modelId: "model-a", effort: "high", tier: "medium" }, observedAt: at, cost: { usd: 1.5, partial: false }, reviewRounds: { value: 0, scope: "card", note: "text" }, defects: { unavailable: true, reason: "text" }, sources: ["tokenomos costs.sum"] }), at);
    const event = db.prepare("INSERT INTO staffing_events(task_id, round_id, role, kind, actor, data, created_at) VALUES (?, 'round-1', ?, ?, ?, ?, ?)");
    event.run(source.task.id, null, "roles_declared", "thr_lead", JSON.stringify({ roles: [{ role: "executor", reason: "Work" }], acting: false }), at);
    event.run(source.task.id, "executor", "claim", "Work Board", JSON.stringify({ attemptId: "attempt-1", kind: "automatic", roundRevision: 2 }), at);
    event.run(source.task.id, "qa", "hold", "Spawn Gate", JSON.stringify({ attemptId: "attempt-2", code: "project_active_card_limit", message: "SENTINEL_RPC_TOKEN" }), at);
    event.run(source.task.id, "executor", "started", "Spawn Gate", JSON.stringify({ attemptId: "attempt-1", kind: "automatic", profile: "standard", threadId: "thr_child", actual: { providerId: "provider-a", modelId: "model-a", effort: "high", tier: "medium" }, catalogRevision: digest, fallbackReason: null, attachment: "unconfirmed" }), at);
    // Local, never exported: the attempt of the role that has not started.
    db.prepare("INSERT INTO staffing_attempts(attempt_id, task_id, round_id, role, kind, role_revision, scope_epoch, binding, state, created_at, updated_at) VALUES ('attempt-2', ?, 'round-1', 'qa', 'automatic', 1, 0, '{}', 'claimed', ?, ?)").run(source.task.id, at, at);
    const out = join(await directory(), "snapshot");
    await exportProject(source.bb, source.store, source.project.id, out);
    const recordPath = join(out, "tasks", `${source.task.id}.json`);
    return { ...source, db, out, recordPath, manifestPath: join(out, "project.json"), record: async () => JSON.parse(await readFile(recordPath, "utf8")), manifest: async () => JSON.parse(await readFile(join(out, "project.json"), "utf8")) };
  }

  it("writes v38 only where a card has staffing history, and no claim, local attempt, input or peer text", async () => {
    const f = await withStaffing();
    expect(await f.manifest()).toMatchObject({ version: 38 });
    const record = await f.record();
    expect(record.staffing.rounds[0].roles.map((role: { role: string }) => role.role).sort()).toEqual(["designer", "executor", "qa"]);
    expect(record.staffing.events.map((event: { kind: string }) => event.kind)).toEqual(["roles_declared", "hold", "started"]);
    expect(record.staffing.events[1].data).toEqual({ code: "project_active_card_limit" });
    expect(record.staffing.launches[0]).toMatchObject({ providerId: "provider-a", modelId: "model-a", effort: "high", attachment: "unconfirmed", identity: { environment: { kind: "worktree", baseBranch: "release/example" }, taskSha256: digest, briefSha256: null } });
    const text = JSON.stringify(record);
    for (const absent of ["attempt-2", "SENTINEL_RPC_TOKEN", "SENTINEL_TASK_TEXT", "SENTINEL_ABOVE_DEFAULT", "roundRevision", '"inputs"', '"message"']) expect(text, absent).not.toContain(absent);
    const plain = await seed();
    const again = join(await directory(), "snapshot");
    await exportProject(plain.bb, plain.store, plain.project.id, again);
    expect(JSON.parse(await readFile(join(again, "project.json"), "utf8")).version).toBe(30);
    expect(JSON.parse(await readFile(join(again, "tasks", `${plain.task.id}.json`), "utf8"))).not.toHaveProperty("staffing");
  });

  it("redacts historical secrets from role, event and launch text before export", async () => {
    const f = await withStaffing();
    const vectors = ["ghp_" + "a".repeat(36), "sk-" + "b".repeat(30), "xox" + "b-" + "1".repeat(20), "pass" + "word = " + "g".repeat(14), "AI" + "za" + "d".repeat(35)];
    const event = f.db.prepare("INSERT INTO staffing_events(task_id, round_id, role, kind, actor, data, created_at) VALUES (?, 'round-1', 'executor', 'decision', 'thr_lead', ?, ?)");
    event.run(f.task.id, JSON.stringify({ profile: "standard", how: "lead_keep", reason: "placeholder" }), at);
    for (const vector of vectors) {
      const text = `note ${vector}`;
      f.db.prepare("UPDATE staffing_roles SET reason=?, lead_reason=?, planner_reason=?, agreed_reason=?").run(text, text, text, text);
      f.db.prepare("UPDATE staffing_launches SET fallback_reason=?, env_base_branch=?").run(text, text);
      f.db.prepare("UPDATE staffing_events SET data=? WHERE kind='decision'").run(JSON.stringify({ profile: "standard", how: "lead_keep", reason: text }));
      const history = captureStaffingProject(f.db, f.project.id).get(f.task.id)!;
      expect(JSON.stringify(history)).not.toContain(vector);
      expect(history.rounds[0]!.roles[0]!.reason).toContain("withheld");
      expect(history.launches[0]!.fallbackReason).toContain("withheld");
    }
  });

  it("imports the history as closed rounds with the confirmed tuple and identity, and nothing that could start a session", async () => {
    const f = await withStaffing();
    const target = setup();
    await importProject(target.bb, target.store, f.out, false);
    const db = target.bb.storage.database();
    expect(db.prepare("SELECT state, imported FROM staffing_rounds").all()).toEqual([{ state: "closed", imported: 1 }]);
    expect(db.prepare("SELECT role, state FROM staffing_roles ORDER BY role").all()).toEqual([{ role: "designer", state: "withdrawn" }, { role: "executor", state: "started" }, { role: "qa", state: "withdrawn" }]);
    expect(db.prepare("SELECT provider_id, model_id, effort, attachment, task_sha256, env_kind, env_base_branch FROM staffing_launches").all()).toEqual([{ provider_id: "provider-a", model_id: "model-a", effort: "high", attachment: "unconfirmed", task_sha256: digest, env_kind: "worktree", env_base_branch: "release/example" }]);
    for (const table of ["staffing_attempts", "staffing_notices", "staffing_projects"]) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM staffing_roles WHERE inputs IS NOT NULL OR above_default_reason IS NOT NULL").get()).toEqual({ n: 0 });
    // The imported identity re-exports byte for byte: a new snapshot of the imported project carries the same staffing block.
    const again = join(await directory(), "snapshot");
    await exportProject(target.bb, target.store, f.project.id, again);
    const second = JSON.parse(await readFile(join(again, "tasks", `${f.task.id}.json`), "utf8"));
    const first = await f.record();
    expect(second.staffing.launches).toEqual(first.staffing.launches);
    expect(second.staffing.outcomes).toEqual(first.staffing.outcomes);
  });

  it("preserves open v2 history and requires the compatibility opt-in", async () => {
    const f = await withStaffing();
    f.db.prepare("UPDATE staffing_rounds SET protocol=2 WHERE id='round-1'").run();
    f.db.prepare("DELETE FROM staffing_outcomes").run();
    f.db.prepare("DELETE FROM staffing_launches").run();
    f.db.prepare("DELETE FROM staffing_events").run();
    f.db.prepare("DELETE FROM staffing_roles").run();
    f.db.prepare("INSERT INTO staffing_roles(round_id, role, state, reason) VALUES ('round-1', 'executor', 'waiting', 'Work')").run();
    const out = join(await directory(), "v2");
    await expect(exportProject(f.bb, f.store, f.project.id, out)).rejects.toThrow(/--staffing-v2/);
    await exportProject(f.bb, f.store, f.project.id, out, undefined, { staffingV2: true });
    const archive = await readProjectArchive(f.bb, undefined, out);
    expect(archive.manifest.version).toBe(39);
    expect(archive.records.find(r => r.task.id === f.task.id)?.staffing?.rounds[0]).toMatchObject({ state: "open", protocol: 2 });
    expect(f.db.prepare("SELECT state FROM staffing_rounds WHERE id='round-1'").get()).toEqual({ state: "open" });
  });

  async function seedV2(f: Awaited<ReturnType<typeof withStaffing>>) {
    const pair = JSON.stringify({ strength: "strong", effort: "high" });
    f.db.prepare("UPDATE staffing_rounds SET protocol=2 WHERE id='round-1'").run();
    f.db.prepare("UPDATE staffing_roles SET lead_profile=NULL, planner_profile=NULL, agreed_profile=NULL, lead_pair=?, planner_pair=?, agreed_pair=? WHERE role IN ('executor','qa')").run(pair, pair, pair);
    f.db.prepare("UPDATE staffing_launches SET profile_key=NULL, host_id='host_example', environment_id='env_example', family_key='family-example'").run();
    f.db.prepare("DELETE FROM staffing_events").run();
    f.db.prepare("DELETE FROM staffing_outcomes").run();
    return pair;
  }

  it("round trips v2 pairs and placement without creating runnable attempts", async () => {
    const f = await withStaffing();
    const pair = await seedV2(f);
    const out = join(await directory(), "v2-pairs");
    await exportProject(f.bb, f.store, f.project.id, out, undefined, { staffingV2: true });
    const archive = await readProjectArchive(f.bb, undefined, out);
    expect(archive.manifest.version).toBe(39);
    const history = archive.records.find(r => r.task.id === f.task.id)!.staffing!;
    expect(history.rounds[0]!.roles.find(r => r.role === "executor")).toMatchObject({ leadProposal: { pair: JSON.parse(pair) }, plannerProposal: { pair: JSON.parse(pair) }, agreed: { pair: JSON.parse(pair) } });
    expect(history.launches[0]!.placement).toEqual({ hostId: "host_example", environmentId: "env_example", familyKey: "family-example" });
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const db = target.bb.storage.database();
    expect(db.prepare("SELECT lead_pair, planner_pair, agreed_pair FROM staffing_roles WHERE role='executor'").get()).toEqual({ lead_pair: pair, planner_pair: pair, agreed_pair: pair });
    expect(db.prepare("SELECT host_id, environment_id, family_key FROM staffing_launches").get()).toEqual({ host_id: "host_example", environment_id: "env_example", family_key: "family-example" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM staffing_attempts").get()).toEqual({ n: 0 });
  });

  it("enforces v2 size limits on export and v39/v41/v43/v44 reads, and permits paging", async () => {
    const f = await withStaffing();
    await seedV2(f);
    const out = join(await directory(), "v2-limits");
    await exportProject(f.bb, f.store, f.project.id, out, undefined, { staffingV2: true });
    const path = join(out, "tasks", `${f.task.id}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    record.task.description = "x".repeat(TASK_MAX_BYTES);
    await writeFile(path, jsonText(record));
    const manifestPath = join(out, "project.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    for (const version of [39, 41, 43, 44]) {
      await writeFile(manifestPath, jsonText({ ...manifest, version }));
      await expect(readProjectArchive(f.bb, undefined, out), `v${version}`).rejects.toThrow(/size limit/);
    }
    f.db.prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(TASK_MAX_BYTES), f.task.id);
    const large = join(await directory(), "large");
    await expect(exportProject(f.bb, f.store, f.project.id, large, undefined, { staffingV2: true })).rejects.toThrow(/size limit/);
    await exportProject(f.bb, f.store, f.project.id, large, undefined, { staffingV2: true, pageLargeTaskRecords: true });
    const header = JSON.parse(await readFile(join(large, "project.json"), "utf8"));
    expect(header).toMatchObject({ version: 40, recordVersion: 39 });
    const archive = await readProjectArchive(f.bb, undefined, large);
    expect(archive.records.find(r => r.task.id === f.task.id)?.staffing?.launches[0]?.placement).toBeTruthy();
  });

  it.each([1, 2])("preserves a fast-path emergency in v%s history through export and import", async (protocol) => {
    const f = await withStaffing();
    if (protocol === 2) await seedV2(f);
    f.db.prepare("INSERT INTO staffing_events(task_id, round_id, role, kind, actor, data, created_at) VALUES (?, 'round-1', 'executor', 'emergency_requested', 'thr_lead', ?, ?)").run(f.task.id, JSON.stringify({ reason: "Continue", selection: { kind: "explicit", providerId: "provider-a", modelId: "model-a", effort: "high" }, acting: false, previous: "fast_path" }), at);
    const out = join(await directory(), "fast-path");
    await exportProject(f.bb, f.store, f.project.id, out, undefined, { staffingV2: protocol === 2 });
    const archive = await readProjectArchive(f.bb, undefined, out);
    expect(archive.manifest.version).toBe(protocol === 2 ? 39 : 38);
    const history = archive.records.find(r => r.task.id === f.task.id)!.staffing!;
    expect(history.events.find(e => e.kind === "emergency_requested")?.data).toMatchObject({ previous: "fast_path" });
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const event = target.bb.storage.database().prepare("SELECT data FROM staffing_events WHERE kind='emergency_requested'").get() as { data: string };
    expect(JSON.parse(event.data)).toMatchObject({ previous: "fast_path" });
  });

  it("keeps a confirmed successor chain in v41 while the local round stays open", async () => {
    const f = await withStaffing();
    f.db.prepare(`INSERT INTO staffing_launches(attempt_id, task_id, round_id, role, kind, profile_key, thread_id, tier, provider_id, model_id, effort, catalog_revision, fallback_reason, attachment, created_at, env_kind, env_base_branch, task_sha256, brief_sha256, fence_released_at)
      SELECT 'attempt-3', task_id, round_id, role, kind, profile_key, 'thr_next', tier, provider_id, model_id, effort, catalog_revision, fallback_reason, attachment, created_at, env_kind, env_base_branch, task_sha256, brief_sha256, fence_released_at FROM staffing_launches WHERE attempt_id='attempt-1'`).run();
    f.db.prepare("INSERT INTO staffing_events(task_id, round_id, role, kind, actor, data, created_at) VALUES (?, 'round-1', 'executor', 'successor_requested', 'thr_lead', ?, ?)").run(f.task.id, JSON.stringify({ attemptId: 'attempt-3', previousAttemptId: 'attempt-1', previousThreadId: 'thr_child', reason: 'Continue', selection: { kind: 'profile', profileKey: 'standard' }, acting: false }), at);
    f.db.prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(TASK_MAX_BYTES), f.task.id);
    const out = join(await directory(), "successor");
    await exportProject(f.bb, f.store, f.project.id, out);
    expect((await readFile(join(out, "tasks", `${f.task.id}.json`))).length).toBeGreaterThan(TASK_MAX_BYTES);
    const archive = await readProjectArchive(f.bb, undefined, out);
    expect(archive.manifest.version).toBe(41);
    const history = archive.records.find(r => r.task.id === f.task.id)?.staffing;
    expect(history?.rounds[0]?.state).toBe("open");
    expect(history?.launches).toHaveLength(2);
    expect(history?.events.some(e => e.kind === "successor_requested")).toBe(true);
    expect(f.db.prepare("SELECT state FROM staffing_rounds WHERE id='round-1'").get()).toEqual({ state: "open" });
  });

  it("keeps a card's local staffing records when the same card is imported again", async () => {
    const f = await withStaffing();
    f.db.prepare("UPDATE staffing_rounds SET revision=9").run();
    await importProject(f.bb, f.store, f.out, true);
    expect(f.db.prepare("SELECT revision, state, imported FROM staffing_rounds").all()).toEqual([{ revision: 9, state: "open", imported: 0 }]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM staffing_attempts").get()).toEqual({ n: 1 });
  });

  it("refuses an id that already belongs to another card in this store, with a diagnostic, importing nothing", async () => {
    const f = await withStaffing();
    const target = setup();
    const project = target.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
    const card = target.store.tasks.createTask({ projectId: project.id, title: "Holder" });
    const db = target.bb.storage.database();
    db.prepare("INSERT INTO staffing_rounds(id, task_id, number, state, declared_by, created_at) VALUES ('round-1', ?, 1, 'closed', 'thr_lead', ?)").run(card.id, at);
    await expect(importProject(target.bb, target.store, f.out, false)).rejects.toThrow(/round round-1 already exists on another card in this store/);
    expect(target.store.tasks.listProjects().map((entry) => entry.prefix)).toEqual(["OTH"]);
    db.prepare("DELETE FROM staffing_rounds").run();
    db.prepare("INSERT INTO staffing_launches(attempt_id, task_id, round_id, role, kind, thread_id, provider_id, model_id, effort, attachment, created_at) VALUES ('attempt-1', ?, 'r', 'executor', 'automatic', 'thr_x', 'p', 'm', 'high', 'confirmed', ?)").run(card.id, at);
    await expect(importProject(target.bb, target.store, f.out, false)).rejects.toThrow(/attempt attempt-1 already exists on another card in this store/);
    expect(target.store.tasks.listProjects().map((entry) => entry.prefix)).toEqual(["OTH"]);
  });

  it("refuses the field in an older format, duplicate roles or outcome versions, unknown keys, peer text and a secret, importing nothing", async () => {
    const f = await withStaffing();
    const record = await f.record();
    const manifest = await f.manifest();
    const role = record.staffing.rounds[0].roles[0];
    const attempts: Array<[string, () => Promise<void>, RegExp]> = [
      ["v37", async () => { await writeFile(f.manifestPath, jsonText({ ...manifest, version: 37 })); }, /requires archive v38/],
      ["a role twice", async () => { await writeFile(f.recordPath, jsonText({ ...record, staffing: { ...record.staffing, rounds: [{ ...record.staffing.rounds[0], roles: [role, role] }] } })); }, /lists a role twice/],
      ["an outcome version twice", async () => { await writeFile(f.recordPath, jsonText({ ...record, staffing: { ...record.staffing, outcomes: [record.staffing.outcomes[0], record.staffing.outcomes[0]] } })); }, /repeat attempt attempt-1 version 1/],
      ["event of another round", async () => { await writeFile(f.recordPath, jsonText({ ...record, staffing: { ...record.staffing, events: [{ ...record.staffing.events[0], roundId: "other" }] } })); }, /round the card does not have/],
      ["a claim event", async () => { await writeFile(f.recordPath, jsonText({ ...record, staffing: { ...record.staffing, events: [{ ...record.staffing.events[0], kind: "claim", data: {} }] } })); }, /./],
      ["peer text in a hold", async () => { await writeFile(f.recordPath, jsonText({ ...record, staffing: { ...record.staffing, events: [{ ...record.staffing.events[1], data: { code: "project_active_card_limit", message: "text" } }] } })); }, /./],
      ["a task text in the launch identity", async () => { await writeFile(f.recordPath, jsonText({ ...record, staffing: { ...record.staffing, launches: [{ ...record.staffing.launches[0], identity: { ...record.staffing.launches[0].identity, task: "text" } }] } })); }, /./],
      ["an unstarted attempt id", async () => { await writeFile(f.recordPath, jsonText({ ...record, staffing: { ...record.staffing, events: [{ ...record.staffing.events[2], data: { ...record.staffing.events[2].data, attemptId: "attempt-2" } }] } })); }, /not a confirmed launch/],
      ["a secret", async () => { await writeFile(f.recordPath, jsonText({ ...record, staffing: { ...record.staffing, rounds: [{ ...record.staffing.rounds[0], roles: [{ ...role, reason: `leak ghp_${"a".repeat(36)}` }, ...record.staffing.rounds[0].roles.slice(1)] }] } })); }, /ghp|secret|GitHub|github/i],
    ];
    for (const [name, change, message] of attempts) {
      await writeFile(f.manifestPath, jsonText(manifest));
      await writeFile(f.recordPath, jsonText(record));
      await change();
      const target = setup();
      await expect(importProject(target.bb, target.store, f.out, false), name).rejects.toThrow(message);
      expect(target.store.tasks.listProjects(), name).toEqual([]);
    }
  });
});

describe("compact export of automatic pause comments", () => {
  const AT = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString();
  async function withLegacyRows() {
    const source = await seed();
    const db = source.bb.storage.database();
    const taskId = source.task.id;
    const log = (at: string, event: string, origin: string, endReason: string | null, thread: string, detail: string, until: string | null) =>
      db.prepare("INSERT INTO pause_log(project_id,task_id,task_key,at,event,source,signal,end_reason,thread_id,arm,applied,until,detail) VALUES (?,?,?,?,?,?,?,?,?,'auto',1,?,?)")
        .run(source.project.id, taskId, source.task.key, at, event, origin, origin === "auto" ? "background" : "manual", endReason, thread, until, detail);
    const comment = (id: string, at: string, body: string, extra: { kind?: string; author?: string; thread?: string | null; evidence?: string | null } = {}) =>
      db.prepare("INSERT INTO comments(id,task_id,kind,author_name,thread_id,body,created_at,evidence) VALUES (?,?,?,?,?,?,?,?)")
        .run(id, taskId, extra.kind ?? "system", extra.author ?? "Work Board", extra.thread ?? null, body, at, extra.evidence ?? null);
    const proven: string[] = [];
    for (let i = 0; i < 3; i++) {
      const start = AT(i * 10), end = AT(i * 10 + 5);
      const until = AT(i * 10 + 3600);
      log(start, "start", "auto", null, "thr_example", "background work", until);
      comment(`01ARZ3NDEKTSV4RRFFQ69G5F0${i}`, start, pausedBody("background work", until));
      log(end, "end", "auto", "turn_started", "thr_example", "background work", null);
      comment(`01ARZ3NDEKTSV4RRFFQ69G5F1${i}`, end, resumedBody("turn_started", "thr_example", "background work"));
      proven.push(`01ARZ3NDEKTSV4RRFFQ69G5F0${i}`, `01ARZ3NDEKTSV4RRFFQ69G5F1${i}`);
    }
    // Never proven: older than the log, a lookalike by a user, one with a thread, an attached one, one with evidence, a manual resume, an ambiguous pair.
    comment("01ARZ3NDEKTSV4RRFFQ69G5F20", AT(100), pausedBody("older than the log", null));
    log(AT(110), "start", "auto", null, "thr_example", "lookalike", null);
    comment("01ARZ3NDEKTSV4RRFFQ69G5F21", AT(110), pausedBody("lookalike", null), { kind: "user", author: "Owner" });
    log(AT(120), "start", "auto", null, "thr_example", "threaded", null);
    comment("01ARZ3NDEKTSV4RRFFQ69G5F22", AT(120), pausedBody("threaded", null), { thread: "thr_example" });
    log(AT(130), "start", "auto", null, "thr_example", "attached", null);
    comment("01ARZ3NDEKTSV4RRFFQ69G5F23", AT(130), pausedBody("attached", null));
    await saveAttachmentFromBytes(source.store.tasks, Buffer.from("x"), { commentId: "01ARZ3NDEKTSV4RRFFQ69G5F23", fileName: "a.txt" });
    log(AT(140), "start", "auto", null, "thr_example", "evidence", null);
    comment("01ARZ3NDEKTSV4RRFFQ69G5F24", AT(140), pausedBody("evidence", null), { evidence: JSON.stringify({ kind: "outcome" }) });
    log(AT(150), "end", "manual", "resume", "owner", "waiting", null);
    comment("01ARZ3NDEKTSV4RRFFQ69G5F25", AT(150), resumedBody("resume", "owner", "waiting"));
    log(AT(160), "end", "auto", "resume", "owner", "waiting", null);
    log(AT(160), "end", "manual", "resume", "owner", "waiting", null);
    comment("01ARZ3NDEKTSV4RRFFQ69G5F26", AT(160), resumedBody("resume", "owner", "waiting"));
    log(AT(170), "start", "auto", null, "thr_example", "twin", null);
    comment("01ARZ3NDEKTSV4RRFFQ69G5F27", AT(170), pausedBody("twin", null));
    comment("01ARZ3NDEKTSV4RRFFQ69G5F28", AT(170), pausedBody("twin", null));
    const readComment = db.prepare<[string], {body: string; created_at: string}>("SELECT body,created_at FROM comments WHERE id=?");
    const proof = db.prepare("INSERT INTO auto_pause_comment_proof(comment_id,task_id,created_at,body_sha256,event,source,signal) VALUES (?,?,?,?,?,'auto','background')");
    for (const [index, id] of proven.entries()) {
      const row = readComment.get(id)!;
      proof.run(id, taskId, row.created_at, createHash("sha256").update(row.body).digest("hex"), index % 2 === 0 ? "start" : "end");
    }
    return { ...source, db, proven };
  }
  const exportOf = async (s: Awaited<ReturnType<typeof withLegacyRows>>, compact: boolean) => {
    const out = join(await directory(), "snapshot");
    const result = await exportProject(s.bb, s.store, s.project.id, out, undefined, { compactAutoPauseComments: compact });
    return { out, result, tree: await fileTree(out) };
  };
  const taskFile = async (out: string, id: string) => JSON.parse(await readFile(join(out, "tasks", `${id}.json`), "utf8")) as { comments: Array<{ id: string }> };

  it("proves only unambiguous generated comments and keeps the compact output after the log is pruned", async () => {
    const s = await withLegacyRows();
    expect(s.db.prepare<[], { comment_id: string }>("SELECT comment_id FROM auto_pause_comment_proof ORDER BY comment_id").all().map((row) => row.comment_id)).toEqual([...s.proven].sort());
    const full = await exportOf(s, false);
    const compact = await exportOf(s, true);
    s.db.prepare("DELETE FROM pause_log").run();
    const fullAfter = await exportOf(s, false);
    const compactAfter = await exportOf(s, true);
    expect(fullAfter.tree).toEqual(full.tree);
    expect(compactAfter.tree).toEqual(compact.tree);
    const all = (await taskFile(full.out, s.task.id)).comments.map((comment) => comment.id);
    const kept = (await taskFile(compact.out, s.task.id)).comments.map((comment) => comment.id);
    expect(all.filter((id) => !kept.includes(id)).sort()).toEqual([...s.proven].sort());
    expect(all).toContain(s.comment.id);
    const [card] = compact.result.compactAutoPauseComments!.cards;
    expect(card).toMatchObject({ key: s.task.key, omitted: s.proven.length });
    expect(card!.ordinaryBytesBefore).toBe(Buffer.byteLength(await readFile(join(full.out, "tasks", `${s.task.id}.json`), "utf8")));
    expect(card!.ordinaryBytesAfter).toBe(Buffer.byteLength(await readFile(join(compact.out, "tasks", `${s.task.id}.json`), "utf8")));
    expect(card!.ordinaryBytesAfter).toBeLessThan(card!.ordinaryBytesBefore);
    expect(full.result).not.toHaveProperty("compactAutoPauseComments");
    // Nothing is deleted locally.
    expect(s.db.prepare("SELECT count(*) AS n FROM comments WHERE task_id=?").get(s.task.id)).toEqual({ n: all.length });
  });

  it("pages the compacted projection and reports its headroom without changing default compaction", async () => {
    const s = await withLegacyRows();
    s.db.prepare("UPDATE tasks SET description=? WHERE id=?").run(" ".repeat(TASK_MAX_BYTES), s.task.id);
    const ordinary = await exportOf(s, true);
    const paged = join(await directory(), "paged");
    const result = await exportProject(s.bb, s.store, s.project.id, paged, undefined, {
      compactAutoPauseComments: true, pageLargeTaskRecords: true, taskRecordHeadroom: true,
    });
    expect(result.compactAutoPauseComments).toEqual(ordinary.result.compactAutoPauseComments);
    expect(result.taskRecordHeadroom).toMatchObject({
      projection: "compacted", cards: [{ key: s.task.key, pageCount: 2 }],
    });
    expect(await readProjectArchive(s.bb, undefined, paged)).toEqual(await readProjectArchive(s.bb, undefined, ordinary.out));
  });

  it("attributes only omitted automatic comments when both projections are enabled", async () => {
    const s = await withLegacyRows();
    s.db.prepare("UPDATE comments SET body=? WHERE id=?").run("a".repeat(5000), s.comment.id);
    const save = async (auto: boolean, agent: boolean) => {
      const out = join(await directory(), "snapshot");
      const result = await exportProject(s.bb, s.store, s.project.id, out, undefined, { compactAutoPauseComments: auto, compactAgentComments: agent });
      const bytes = Buffer.byteLength(await readFile(join(out, "tasks", `${s.task.id}.json`), "utf8"));
      return { result, bytes, archive: await readProjectArchive(s.bb, undefined, out) };
    };
    const both = await save(true, true);
    const agent = await save(false, true);
    const report = both.result.compactAutoPauseComments!;
    expect(report.omitted).toBe(s.proven.length);
    expect(report.cards[0]).toMatchObject({ ordinaryBytesBefore: agent.bytes, ordinaryBytesAfter: both.bytes });
    expect(agent.bytes - both.bytes).toBe(report.cards[0]!.ordinaryBytesBefore - report.cards[0]!.ordinaryBytesAfter);
    const comments = both.archive.records.find(r => r.task.id === s.task.id)!.comments;
    expect(comments.find(c => c.id === s.comment.id)!.body).toContain("[compacted agent comment:");
    expect(comments.some(c => s.proven.includes(c.id))).toBe(false);
  });

  it("reads paged snapshots and measures the smaller compact projection", async () => {
    const s = await withLegacyRows();
    const statement = s.db.prepare("INSERT INTO comments(id,task_id,kind,author_name,body,created_at) VALUES (?,?,'agent','Agent',?,?)");
    for (let i = 0; i < 200; i++) statement.run(`01ARZ3NDEKTSV4RRFFQ69G6${String(i).padStart(3, "0")}`, s.task.id, "history ".repeat(750), AT(1000 + i));
    const plain = join(await directory(), "plain");
    const compact = join(await directory(), "compact");
    const fullResult = await exportProject(s.bb, s.store, s.project.id, plain, undefined, { pageLargeTaskRecords: true, taskRecordHeadroom: true });
    const compactResult = await exportProject(s.bb, s.store, s.project.id, compact, undefined, { compactAgentComments: true, pageLargeTaskRecords: true, taskRecordHeadroom: true });
    const fullArchive = await readProjectArchive(s.bb, undefined, plain);
    const compactArchive = await readProjectArchive(s.bb, undefined, compact);
    const fullTree = await fileTree(plain), compactTree = await fileTree(compact);
    const size = (tree: Record<string, string>) => Object.values(tree).reduce((n, item) => n + Buffer.from(item, "base64").length, 0);
    expect(fullResult.taskRecordHeadroom!.cards.find(c => c.key === s.task.key)!.pageCount).toBeGreaterThan(1);
    expect(compactResult.taskRecordHeadroom!.projection).toBe("compacted");
    expect(Object.keys(compactTree).some(path => path.startsWith("task-pages/"))).toBe(false);
    expect(compactArchive.records.find(r => r.task.id === s.task.id)!.comments).toHaveLength(fullArchive.records.find(r => r.task.id === s.task.id)!.comments.length);
    expect(size(compactTree)).toBeLessThan(size(fullTree));
    console.info(`synthetic archive bytes: full=${size(fullTree)} compact=${size(compactTree)}`);
  });

  it("drops the proof of a changed comment and never lets a copy without proof qualify", async () => {
    const s = await withLegacyRows();
    const [a, b, c] = s.proven;
    s.db.prepare("UPDATE comments SET body=body||' ' WHERE id=?").run(a);
    s.db.prepare("UPDATE comments SET created_at=? WHERE id=?").run(AT(999), b);
    s.db.prepare("UPDATE comments SET kind='agent' WHERE id=?").run(c);
    const compact = await exportOf(s, true);
    const kept = (await taskFile(compact.out, s.task.id)).comments.map((comment) => comment.id);
    expect(kept).toEqual(expect.arrayContaining([a!, b!, c!]));
    expect(kept.filter((id) => s.proven.includes(id))).toHaveLength(3);
    // A deleted comment takes its proof along; a reused id starts without one.
    s.db.prepare("DELETE FROM comments WHERE id=?").run(s.proven[3]);
    expect(s.db.prepare("SELECT 1 FROM auto_pause_comment_proof WHERE comment_id=?").get(s.proven[3])).toBeUndefined();
    // A copy on another machine has no proof and keeps every comment, also when exported compact.
    const full = await exportOf(s, false);
    const target = setup();
    await importProject(target.bb, target.store, full.out, false);
    const copy = await exportProject(target.bb, target.store, s.project.id, join(await directory(), "again"), undefined, { compactAutoPauseComments: true });
    expect(copy.compactAutoPauseComments).toEqual({ omitted: 0, cards: [] });
    // Importing a compact snapshot over the source deletes nothing.
    const compactAgain = await exportOf(s, true);
    const before = s.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM comments").get()!.n;
    await importProject(s.bb, s.store, compactAgain.out, true);
    expect(s.db.prepare("SELECT count(*) AS n FROM comments").get()).toEqual({ n: before });
  });

  it("reads the proof with one extra statement per project, however many comments there are", async () => {
    const s = await withLegacyRows();
    const statements = (compact: boolean) => {
      const seen: string[] = [];
      const real = s.db.prepare.bind(s.db);
      (s.db as { prepare: unknown }).prepare = (sql: string) => { seen.push(sql); return real(sql); };
      try { captureProject(s.bb, s.store, s.project.id, { compactAutoPauseComments: compact }); } finally { delete (s.db as { prepare?: unknown }).prepare; }
      return seen;
    };
    const plain = statements(false), compact = statements(true);
    expect(plain.filter((sql) => sql.includes("auto_pause_comment_proof"))).toEqual([]);
    expect(compact.filter((sql) => sql.includes("auto_pause_comment_proof"))).toHaveLength(1);
    expect(compact).toHaveLength(plain.length + 1);
    for (let i = 0; i < 200; i++) s.db.prepare("INSERT INTO comments(id,task_id,kind,author_name,body,created_at) VALUES (?,?,'user','Owner','Note',?)").run(`01ARZ3NDEKTSV4RRFFQ69G6${String(i).padStart(3, "0")}`, s.task.id, AT(500 + i));
    expect(statements(false)).toHaveLength(plain.length);
    expect(statements(true)).toHaveLength(compact.length);
  });
});

describe("agent comment export projection", () => {
  it("compacts only long agent reviews, preserving evidence and rejecting conflicting imports", async () => {
    const s = await seed();
    const db = s.bb.storage.database();
    const insert = db.prepare("INSERT INTO comments(id,task_id,kind,author_name,body,created_at,evidence) VALUES (?,?,?,?,?,?,?)");
    const evidence = { kind: "review", verdict: "approve", head: "a".repeat(40), thread: "thr_example", pr: 42, lens: "security", recordedByThread: "thr_recorder" };
    const bodies = ["a".repeat(4095), "b".repeat(4096), "c".repeat(4097), "x".repeat(1023) + "😀" + "я".repeat(2000)];
    bodies.forEach((body, i) => insert.run(`01ARZ3NDEKTSV4RRFFQ69G5A0${i}`, s.task.id, "agent", "Agent", body, "2026-01-01T00:00:00.000Z", JSON.stringify(evidence)));
    insert.run("01ARZ3NDEKTSV4RRFFQ69G5A04", s.task.id, "user", "Owner", bodies[3], "2026-01-01T00:00:00.000Z", JSON.stringify(evidence));
    insert.run("01ARZ3NDEKTSV4RRFFQ69G5A05", s.task.id, "user", "Owner", "p".repeat(TASK_MAX_BYTES), "2026-01-01T00:00:00.000Z", null);
    insert.run("01ARZ3NDEKTSV4RRFFQ69G5A06", s.task.id, "agent", "Agent", "n".repeat(5000), "2026-01-01T00:00:00.000Z", null);
    const cyrillic = "x".repeat(1023) + "я" + "y".repeat(4000);
    insert.run("01ARZ3NDEKTSV4RRFFQ69G5A07", s.task.id, "agent", "Agent", cyrillic, "2026-01-01T00:00:00.000Z", JSON.stringify(evidence));
    const excluded = [
      { kind: "qa", verdict: "pass", head: evidence.head, thread: "thr_example" },
      { kind: "merge", pr: 1, head: evidence.head, merge: evidence.head },
      { kind: "deploy", merge: evidence.head, run: "example", env: "development" },
      { kind: "exemption", row: "example", reason: "example" },
      { kind: "outcome" },
    ];
    excluded.forEach((value, i) => insert.run(`01ARZ3NDEKTSV4RRFFQ69G5B0${i}`, s.task.id, "agent", "Agent", "z".repeat(5000), "2026-01-01T00:00:00.000Z", JSON.stringify(value)));
    const plans = createPlanStore(db, s.store.tasks);
    const author = { kind: "agent" as const, threadId: "thr_example", name: "agent (thr_example)" };
    plans.save({ taskId: s.task.id, summary: "Create", author, op: "replace", baseVersion: 0, body: "# First\n" });
    plans.save({ taskId: s.task.id, summary: "Edit", author, op: "replace", baseVersion: 1, body: "# Second\n" });
    await saveAttachmentFromBytes(s.store.tasks, Buffer.from("attachment"), { commentId: "01ARZ3NDEKTSV4RRFFQ69G5A03", fileName: "a.txt" });
    const fullOut = join(await directory(), "full");
    await exportProject(s.bb, s.store, s.project.id, fullOut);
    const fullRecord = (await readProjectArchive(s.bb, undefined, fullOut)).records.find(r => r.task.id === s.task.id)!;
    const fullPaged = join(await directory(), "full-paged");
    await exportProject(s.bb, s.store, s.project.id, fullPaged, undefined, { pageLargeTaskRecords: true });
    const fullPointer = JSON.parse(await readFile(join(fullPaged, "tasks", `${s.task.id}.json`), "utf8"));
    expect(fullPointer.layout).toBe("paged-task.v1");
    expect(fullPointer.partCount).toBeGreaterThan(1);
    expect((await readProjectArchive(s.bb, undefined, fullPaged)).records.find(r => r.task.id === s.task.id)).toEqual(fullRecord);
    const oldFlagsOut = join(await directory(), "old-flags");
    await exportProject(s.bb, s.store, s.project.id, oldFlagsOut, undefined, { compactAgentComments: true, compactAutoPauseComments: true });
    const oldFlagsRecord = (await readProjectArchive(s.bb, undefined, oldFlagsOut)).records.find(r => r.task.id === s.task.id)!;
    expect(oldFlagsRecord.comments.find(c => c.id.endsWith("A03"))!.body).toBe(bodies[3]);
    expect(oldFlagsRecord.comments.find(c => c.id.endsWith("A06"))!.body).not.toBe("n".repeat(5000));
    const out = join(await directory(), "snapshot");
    const cli = await s.harness.runCli(["export", "--out", out, "--project", s.project.prefix, "--compact-review-comments", "--task-record-headroom", "--json"]);
    expect(cli.exitCode, cli.stderr).toBe(0);
    expect(JSON.parse(cli.stdout).taskRecordHeadroom.projection).toBe("compacted");
    const reviewOnly = (await readProjectArchive(s.bb, undefined, out)).records.find(r => r.task.id === s.task.id)!;
    expect(reviewOnly.comments.find(c => c.id.endsWith("A06"))!.body).toBe("n".repeat(5000));
    expect(reviewOnly.comments.find(c => c.id.endsWith("A03"))!.body).not.toBe(bodies[3]);
    const report = await exportProject(s.bb, s.store, s.project.id, out, undefined, { compactReviewComments: true, compactAgentComments: true, compactAutoPauseComments: true, taskRecordHeadroom: true });
    expect(report.taskRecordHeadroom!.projection).toBe("compacted");
    const archive = await readProjectArchive(s.bb, undefined, out);
    const comments = archive.records.find(r => r.task.id === s.task.id)!.comments;
    const get = (i: number) => comments.find(c => c.id === `01ARZ3NDEKTSV4RRFFQ69G5A0${i}`)!;
    expect(get(0).body).toBe(bodies[0]);
    expect(get(1).body).toBe(bodies[1]);
    for (const i of [2, 3]) {
      const original = bodies[i]!;
      expect(get(i).body).toBe(`${i === 2 ? "c".repeat(1024) : "x".repeat(1023)}\n\n[compacted agent comment: id=${get(i).id}; originalBytes=${Buffer.byteLength(original)}; sha256=${createHash("sha256").update(original).digest("hex")}]`);
      expect(get(i).evidence).toEqual(evidence);
    }
    expect(get(7).body).toBe(`${"x".repeat(1023)}\n\n[compacted agent comment: id=${get(7).id}; originalBytes=${Buffer.byteLength(cyrillic)}; sha256=${createHash("sha256").update(cyrillic).digest("hex")}]`);
    expect(get(4).body).toBe(bodies[3]);
    for (const comment of comments) {
      const original = fullRecord.comments.find(c => c.id === comment.id)!;
      expect({ ...comment, body: original.body }).toEqual(original);
      if (![get(2).id, get(3).id, get(6).id, get(7).id].includes(comment.id)) expect(comment.body).toBe(original.body);
    }
    const record = archive.records.find(r => r.task.id === s.task.id)!;
    expect(record.plan).toEqual(fullRecord.plan);
    expect(record.attachments).toEqual(fullRecord.attachments);
    const fullBytes = (await readFile(join(fullOut, "tasks", `${s.task.id}.json`))).length;
    const compactBytes = (await readFile(join(out, "tasks", `${s.task.id}.json`))).length;
    expect(compactBytes).toBeLessThan(fullBytes);
    expect(report.taskRecordHeadroom!.cards.find(c => c.key === s.task.key)).toMatchObject({ wholeBytes: compactBytes, pageCount: 0 });
    console.log(`synthetic task record bytes: full=${fullBytes} compact=${compactBytes}`);
    const paged = join(await directory(), "paged");
    await exportProject(s.bb, s.store, s.project.id, paged, undefined, { compactReviewComments: true, compactAgentComments: true, compactAutoPauseComments: true, pageLargeTaskRecords: true });
    const pointer = JSON.parse(await readFile(join(paged, "tasks", `${s.task.id}.json`), "utf8"));
    expect(pointer.layout).toBe("paged-task.v1");
    expect(pointer.partCount).toBeGreaterThan(1);
    expect((await readProjectArchive(s.bb, undefined, paged)).records.find(r => r.task.id === s.task.id)).toEqual(record);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    await importProject(target.bb, target.store, out, false);
    const { evidenceIndex } = await import("../structured/evidence");
    expect(evidenceIndex(target.store.tasks.listComments(s.task.id)).records.find(r => r.commentId === get(3).id))
      .toMatchObject({ ...evidence, body: get(3).body });
    const again = join(await directory(), "again");
    await exportProject(target.bb, target.store, s.project.id, again);
    expect((await readProjectArchive(target.bb, undefined, again)).records.find(r => r.task.id === s.task.id)!.comments).toEqual(comments);
  });
  it("rejects a changed review atomically, even with overwrite", async () => {
    const s = await seed();
    const evidence = { kind: "review", verdict: "approve", head: "a".repeat(40), thread: "thr_example", pr: 42, lens: "security" };
    const id = "01ARZ3NDEKTSV4RRFFQ69G5C00";
    s.bb.storage.database().prepare("INSERT INTO comments(id,task_id,kind,author_name,body,created_at,evidence) VALUES (?,?,?,?,?,?,?)")
      .run(id, s.task.id, "agent", "Agent", "r".repeat(5000), "2026-01-01T00:00:00.000Z", JSON.stringify(evidence));
    const full = join(await directory(), "full"), compact = join(await directory(), "compact");
    await exportProject(s.bb, s.store, s.project.id, full);
    await exportProject(s.bb, s.store, s.project.id, compact, undefined, { compactReviewComments: true });
    const target = setup();
    await importProject(target.bb, target.store, full, false);
    const db = target.bb.storage.database();
    const snapshot = () => db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]);
    const before = snapshot();
    const original = target.store.tasks.listComments(s.task.id).find(c => c.id === id)!;
    expect(original.body).toBe("r".repeat(5000));
    expect(original.evidence).toEqual(evidence);
    for (const overwrite of [false, true]) {
      await expect(importProject(target.bb, target.store, compact, overwrite)).rejects.toThrow("Evidence comments are append-only; add a newer record instead");
      expect(snapshot()).toEqual(before);
      expect(target.store.tasks.listComments(s.task.id).find(c => c.id === id)).toEqual(original);
    }
  });
  it("preserves boundaries, evidence and source, and round trips through import", async () => {
    const s = await seed();
    const db = s.bb.storage.database();
    const insert = db.prepare("INSERT INTO comments(id,task_id,kind,author_name,body,created_at,evidence) VALUES (?,?,?,?,?,?,?)");
    const at = "2026-01-01T00:00:00.000Z";
    const bodies = ["a".repeat(4095), "b".repeat(4096), "c".repeat(4097), "x".repeat(1023) + "😀" + "y".repeat(4000)];
    for (let i = 0; i < bodies.length; i++) insert.run(`01ARZ3NDEKTSV4RRFFQ69G5F0${i}`, s.task.id, "agent", "Agent", bodies[i], at, null);
    insert.run("01ARZ3NDEKTSV4RRFFQ69G5F10", s.task.id, "user", "Owner", "h".repeat(5000), at, null);
    insert.run("01ARZ3NDEKTSV4RRFFQ69G5F11", s.task.id, "system", "System", "s".repeat(5000), at, null);
    const sha = "a".repeat(40);
    const evidence = [
      { kind: "review", verdict: "approve", head: sha, thread: "thr_example" },
      { kind: "qa", verdict: "pass", head: sha, thread: "thr_example" },
      { kind: "merge", pr: 1, head: sha, merge: sha },
      { kind: "deploy", merge: sha, run: "example", env: "development" },
      { kind: "exemption", row: "example", reason: "example" },
      { kind: "outcome" },
    ];
    evidence.forEach((value, i) => insert.run(`01ARZ3NDEKTSV4RRFFQ69G5F2${i}`, s.task.id, "agent", "Agent", "e".repeat(5000), at, JSON.stringify(value)));
    await saveAttachmentFromBytes(s.store.tasks, Buffer.from("attachment"), { commentId: "01ARZ3NDEKTSV4RRFFQ69G5F03", fileName: "a.txt" });
    const out = join(await directory(), "snapshot");
    for (const flags of [[], ["--compact-auto-pause-comments"], ["--compact-agent-comments"], ["--compact-auto-pause-comments", "--compact-agent-comments"]]) {
      const report = await s.harness.runCli(["export", "--out", out, "--project", s.project.prefix, "--task-record-headroom", "--json", ...flags]);
      expect(report.exitCode, JSON.stringify(report)).toBe(0);
      expect(JSON.parse(report.stdout).taskRecordHeadroom.projection).toBe(flags.length ? "compacted" : "full");
    }
    const result = await s.harness.runCli(["export", "--out", out, "--project", s.project.prefix, "--compact-agent-comments", "--task-record-headroom", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).taskRecordHeadroom.projection).toBe("compacted");
    const archived = await readProjectArchive(s.bb, undefined, out);
    const comments = archived.records.find(r => r.task.id === s.task.id)!.comments;
    const body = (id: string) => comments.find(c => c.id === id)!.body;
    expect(body("01ARZ3NDEKTSV4RRFFQ69G5F00")).toBe(bodies[0]);
    expect(body("01ARZ3NDEKTSV4RRFFQ69G5F01")).toBe(bodies[1]);
    for (const i of [2, 3]) {
      const original = bodies[i]!;
      const prefix = i === 2 ? "c".repeat(1024) : "x".repeat(1023);
      expect(body(`01ARZ3NDEKTSV4RRFFQ69G5F0${i}`)).toBe(`${prefix}\n\n[compacted agent comment: id=01ARZ3NDEKTSV4RRFFQ69G5F0${i}; originalBytes=${Buffer.byteLength(original)}; sha256=${createHash("sha256").update(original).digest("hex")}]`);
      expect(db.prepare<[], {body: string}>(`SELECT body FROM comments WHERE id='01ARZ3NDEKTSV4RRFFQ69G5F0${i}'`).get()!.body).toBe(original);
    }
    expect(body("01ARZ3NDEKTSV4RRFFQ69G5F10")).toBe("h".repeat(5000));
    expect(body("01ARZ3NDEKTSV4RRFFQ69G5F11")).toBe("s".repeat(5000));
    evidence.forEach((_, i) => expect(body(`01ARZ3NDEKTSV4RRFFQ69G5F2${i}`)).toBe("e".repeat(5000)));
    expect(archived.records.find(r => r.task.id === s.task.id)!.attachments.some(a => a.commentId === "01ARZ3NDEKTSV4RRFFQ69G5F03")).toBe(true);
    const target = setup();
    await importProject(target.bb, target.store, out, false);
    const again = join(await directory(), "again");
    await exportProject(target.bb, target.store, s.project.id, again);
    const roundtrip = await readProjectArchive(target.bb, undefined, again);
    expect(roundtrip.records.find(r => r.task.id === s.task.id)!.comments).toEqual(comments);
    expect(roundtrip.records.find(r => r.task.id === s.task.id)!.attachments).toEqual(archived.records.find(r => r.task.id === s.task.id)!.attachments);
    evidence.forEach((_, i) => db.prepare("DELETE FROM comments WHERE id=?").run(`01ARZ3NDEKTSV4RRFFQ69G5F2${i}`));
    await expect(importProject(s.bb, s.store, out, false)).rejects.toThrow();
    expect(db.prepare<[], {body: string}>("SELECT body FROM comments WHERE id='01ARZ3NDEKTSV4RRFFQ69G5F03'").get()!.body).toBe(bodies[3]);
    await importProject(s.bb, s.store, out, true);
    expect(db.prepare<[], {body: string}>("SELECT body FROM comments WHERE id='01ARZ3NDEKTSV4RRFFQ69G5F03'").get()!.body).toBe(body("01ARZ3NDEKTSV4RRFFQ69G5F03"));
  });
});

it("ignores retired project settings for new and existing imports", async () => {
  const source = await seed();
  const structured = createStructuredStore(source.bb, source.store);
  const { question } = await structured.handlers.createQuestion({ taskId: source.task.id, kind: "check", askedByThread: "thr_example", prompt: "Does this work?", mode: "single", options: [] });
  const evidence = source.store.tasks.createComment({ taskId: source.task.id, kind: "agent", authorName: "Reviewer", body: "Reviewed", evidence: { kind: "review", verdict: "approve", thread: "thr_reviewer", head: "a".repeat(40) } });
  const out = join(await directory(), "legacy-settings");
  await exportProject(source.bb, source.store, source.project.id, out);
  const path = join(out, "project.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  Object.assign(manifest.project, { checkReadiness: "on", doneRequiresReview: "on", doneFromStatuses: ["todo"], checkReceipt: { obsolete: true } });
  await writeFile(path, jsonText(manifest));
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  await importProject(target.bb, target.store, out, true);
  expect(target.store.tasks.getTask(source.task.id)?.title).toBe(source.task.title);
  expect(createStructuredStore(target.bb, target.store).listQuestions(source.task.id).map(q => q.id)).toContain(question.id);
  expect(target.store.tasks.getComment(evidence.id)?.body).toBe("Reviewed");
  const again = join(await directory(), "clean-settings");
  await exportProject(target.bb, target.store, source.project.id, again);
  const cleaned = JSON.parse(await readFile(join(again, "project.json"), "utf8"));
  for (const key of ["checkReadiness", "checkReceipt", "doneRequiresReview", "doneFromStatuses"]) expect(cleaned.project).not.toHaveProperty(key);

  // Unrelated unknown fields remain invalid, including when legacy fields are present.
  manifest.project.unrelatedSetting = true;
  await writeFile(path, jsonText(manifest));
  const invalid = setup();
  await expect(importProject(invalid.bb, invalid.store, out, false)).rejects.toThrow();
  expect(invalid.store.tasks.getProject(source.project.id)).toBeUndefined();
  delete manifest.project.unrelatedSetting;

  // Paged manifests use the same boundary and ignore all four legacy fields too.
  const recordPath = join(out, "tasks", `${source.task.id}.json`);
  const pages = pageTask(source.task.id, await readFile(recordPath));
  await writeFile(recordPath, jsonText(pages.pointer));
  for (const [index, bytes] of pages.parts.entries()) {
    const part = join(out, partPath(source.task.id, index + 1));
    await mkdir(dirname(part), { recursive: true });
    await writeFile(part, bytes);
  }
  manifest.recordVersion = manifest.version;
  manifest.version = 40;
  await writeFile(path, jsonText(manifest));
  const paged = setup();
  await importProject(paged.bb, paged.store, out, false);
  await importProject(paged.bb, paged.store, out, true);
  expect(paged.store.tasks.getTask(source.task.id)?.title).toBe(source.task.title);
  expect(createStructuredStore(paged.bb, paged.store).listQuestions(source.task.id).map(q => q.id)).toContain(question.id);
  expect(paged.store.tasks.getComment(evidence.id)?.body).toBe("Reviewed");
});

describe("Context Pack archive history", () => {
  it("round trips a marked proof with a context pack in normal and paged archives", async () => {
    const source = await seed();
    const { createContextPackStore } = await import("../context-pack/store");
    const pack = { scope: [], files: [{ path: "src/index.ts", mode: "change" as const, contracts: [] }], uiComponents: [], sources: ["source"] };
    createContextPackStore(source.bb, source.store).save(source.task.id, pack, { kind: "person", threadId: null, name: "Owner" });
    const db = source.bb.storage.database();
    db.transaction(() => createDod(db, source.store.tasks, source.task.id, ["Deliver the result"], false, "Owner"))();
    const proof = source.store.tasks.createComment({ taskId: source.task.id, kind: "user", authorName: "Owner", body: "Decision proof" });
    db.transaction(() => setDodChecked(db, source.store.tasks, source.task.id, readDod(db, source.task.id)!.items[0]!.id, true, proof.id, "Owner"))();
    db.prepare("UPDATE comments SET decision=1 WHERE id=?").run(proof.id);
    for (const paged of [false, true]) {
      if (paged) db.prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(1024 * 1024 + 8), source.task.id);
      const root = join(await directory(), "archive");
      await exportProject(source.bb, source.store, source.project.id, root, undefined, { pageLargeTaskRecords: paged });
      const manifest = JSON.parse(await readFile(join(root, "project.json"), "utf8"));
      expect(paged ? manifest.recordVersion : manifest.version).toBe(48);
      const target = setup();
      await importProject(target.bb, target.store, root, false);
      expect(target.store.tasks.getComment(proof.id)?.decision).toBe(true);
      expect(readDod(target.bb.storage.database(), source.task.id)?.items[0]?.checked).toBe(true);
      expect(createContextPackStore(target.bb, target.store).get(source.task.id)?.pack).toEqual(pack);
      await importProject(source.bb, source.store, root, false);
    }
  });
  it("retains compatible histories and rejects conflicting versions even with overwrite", async () => {
    const source = await seed();
    const { createContextPackStore } = await import("../context-pack/store");
    const packs = createContextPackStore(source.bb, source.store);
    const author = { kind: "agent" as const, threadId: "thr_example", name: "Agent" };
    const pack = { scope: [], files: [{ path: "src/index.ts", mode: "change" as const, contracts: [] }], uiComponents: [], sources: ["source"] };
    const older = join(await directory(), "old");
    await exportProject(source.bb, source.store, source.project.id, older);
    packs.save(source.task.id, pack, author);
    const first = join(await directory(), "first");
    await exportProject(source.bb, source.store, source.project.id, first);
    packs.save(source.task.id, { ...pack, sources: ["another"] }, author);
    const second = join(await directory(), "second");
    await exportProject(source.bb, source.store, source.project.id, second);
    const target = setup();
    await importProject(target.bb, target.store, first, false);
    await importProject(target.bb, target.store, second, true);
    await importProject(target.bb, target.store, first, true);
    await importProject(target.bb, target.store, older, true);
    const targetPacks = createContextPackStore(target.bb, target.store);
    expect(targetPacks.list(source.task.id)).toHaveLength(2);
    const recordPath = join(first, "tasks", `${source.task.id}.json`);
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    record.contextPacks[0].author.name = "Other";
    await writeFile(recordPath, jsonText(record));
    await expect(importProject(target.bb, target.store, first, true)).rejects.toThrow(/Context Pack/);
    expect(targetPacks.list(source.task.id)).toHaveLength(2);
  });
});

it("exports, imports and reports on a DoD card with a large Context Pack history", async () => {
  const source = await seed();
  createDod(source.bb.storage.database(), source.store.tasks, source.task.id, ["Deliver the result"], false, "Owner");
  const db = source.bb.storage.database();
  const author = { kind: "agent", threadId: "thr_example", name: "Agent" };
  const pack = { scope: [], files: [{ path: "src/index.ts", mode: "change", contracts: [] }], uiComponents: [], sources: ["x".repeat(65000)] };
  const insert = db.prepare("INSERT INTO task_context_pack_versions(task_id,version,created_at,author,payload) VALUES(?,?,?,?,?)");
  for (let version = 1; version <= 115; version++) insert.run(source.task.id, version, "2026-01-01T00:00:00.000Z", JSON.stringify(author), JSON.stringify(pack));
  db.prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?, ?, ?)").run(source.project.id, "ready", "none");
  source.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
  const report = await source.harness.runCli(["report", source.task.key, "--kind", "ready", "--body", "The result is ready."], { threadId: "thr_saved_worker" });
  expect(report.exitCode, JSON.stringify(report)).toBe(0);
  const out = join(await directory(), "large");
  await exportProject(source.bb, source.store, source.project.id, out);
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  const { createContextPackStore } = await import("../context-pack/store");
  expect(createContextPackStore(target.bb, target.store).list(source.task.id)).toHaveLength(115);
  expect(readDod(target.bb.storage.database(), source.task.id)?.items).toHaveLength(1);
});

it("does not impose pack limits on unrelated cards or reject a large ordinary card when adding a pack", async () => {
  const source = await seed();
  const first = source.task, second = source.child;
  const { createContextPackStore } = await import("../context-pack/store");
  const packStore = createContextPackStore(source.bb, source.store);
  const author = { kind: "agent" as const, threadId: "thr_example", name: "Agent" };
  const pack = { scope: [], files: [], uiComponents: [], sources: ["source"] };
  source.bb.storage.database().prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(1_300_000), first.id);
  const out = join(await directory(), "out");
  await exportProject(source.bb, source.store, source.project.id, out);
  packStore.save(second.id, pack, author);
  await exportProject(source.bb, source.store, source.project.id, out);
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  packStore.save(first.id, pack, author);
  await exportProject(source.bb, source.store, source.project.id, out);
  await importProject(target.bb, target.store, out, true);
});

it("does not scan unrelated DoD cards when saving a Context Pack", async () => {
  const source = await seed();
  createDod(source.bb.storage.database(), source.store.tasks, source.child.id, ["Done"], false, "Owner");
  source.bb.storage.database().prepare("UPDATE tasks SET description=? WHERE id=?").run("-----BEGIN PRIVATE KEY-----", source.child.id);
  const { createContextPackStore } = await import("../context-pack/store");
  const packs = createContextPackStore(source.bb, source.store);
  expect(() => packs.save(source.task.id, { scope: [], files: [], uiComponents: [], sources: ["source"] }, { kind: "person", threadId: null, name: "Owner" })).not.toThrow();
});

it("retains the two MiB ordinary allowance for DoD cards when packs exist", async () => {
  const source = await seed();
  createDod(source.bb.storage.database(), source.store.tasks, source.task.id, ["Done"], false, "Owner");
  source.bb.storage.database().prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(1_300_000), source.task.id);
  const { createContextPackStore } = await import("../context-pack/store");
  const packs = createContextPackStore(source.bb, source.store);
  const pack = { scope: [], files: [], uiComponents: [], sources: ["source"] };
  const author = { kind: "person" as const, threadId: null, name: "Owner" };
  const out = join(await directory(), "out");
  await exportProject(source.bb, source.store, source.project.id, out);
  packs.save(source.child.id, pack, author);
  await exportProject(source.bb, source.store, source.project.id, out);
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  packs.save(source.task.id, pack, author);
  await exportProject(source.bb, source.store, source.project.id, out);
  await importProject(target.bb, target.store, out, true);
});

it("carries the stopped-lead settings as v47 only when one differs from its default", async () => {
  const source = await seed();
  const read = async (out: string) => JSON.parse(await readFile(join(out, "project.json"), "utf8"));
  const plain = join(await directory(), "defaults");
  await exportProject(source.bb, source.store, source.project.id, plain);
  const before = await read(plain);
  expect(before.version).toBe(30);
  expect(before.project).not.toHaveProperty("leadIdleNotices");
  expect(before.project).not.toHaveProperty("leadIdleMinutes");
  const older = setup();
  await importProject(older.bb, older.store, plain, false);
  expect(older.store.tasks.getProject(source.project.id)).toMatchObject({ leadIdleNotices: "on", leadIdleMinutes: 10 });

  source.store.tasks.updateProject(source.project.id, { leadIdleNotices: "off", leadIdleMinutes: 25 });
  const out = join(await directory(), "changed");
  await exportProject(source.bb, source.store, source.project.id, out);
  const manifest = await read(out);
  expect(manifest.version).toBe(47);
  expect(manifest.project).toMatchObject({ leadIdleNotices: "off", leadIdleMinutes: 25 });
  const target = setup();
  await importProject(target.bb, target.store, out, false);
  expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ leadIdleNotices: "off", leadIdleMinutes: 25 });

  await writeFile(join(out, "project.json"), jsonText({ ...manifest, version: 46 }));
  await expect(importProject(setup().bb, setup().store, out, false)).rejects.toThrow("Stopped-lead reminder settings require archive v47");

  // A snapshot without the settings leaves a changed tracker alone on a plain import and restores the defaults on overwrite.
  await importProject(target.bb, target.store, plain, false);
  expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ leadIdleNotices: "off", leadIdleMinutes: 25 });
  await importProject(target.bb, target.store, plain, true);
  expect(target.store.tasks.getProject(source.project.id)).toMatchObject({ leadIdleNotices: "on", leadIdleMinutes: 10 });
});

it("compacts closed plan histories through the CLI and preserves markers on import", async () => {
  const s = await seed();
  const plans = createPlanStore(s.bb.storage.database(), s.store.tasks);
  const author = { kind: "person" as const, threadId: null, name: "Owner" };
  const make = (title: string, count: number, status: "done" | "canceled" | "todo") => {
    const task = s.store.tasks.createTask({ projectId: s.project.id, title });
    for (let i = 1; i <= count; i++) plans.save({ taskId: task.id, op: "replace", baseVersion: i - 1, body: `# Version ${i}\n\n${"Пример😀".repeat(800)}`, summary: `Edit ${i}`, author });
    s.store.tasks.updateTask(task.id, { status });
    return task;
  };
  const done = make("Closed", 7, "done");
  const canceled = make("Canceled", 6, "canceled");
  const open = make("Open", 7, "todo");
  const one = make("One", 1, "done");
  const two = make("Two", 2, "canceled");
  s.bb.storage.database().prepare("UPDATE task_plans SET approved_version=2, first_approved_version=2, approved_at=? WHERE task_id=?").run("2026-01-01T00:00:00.000Z", done.id);
  const comment = s.store.tasks.createComment({ taskId: done.id, kind: "agent", authorName: "Agent", body: "a".repeat(5000) });
  const before = new Map([done, canceled, open, one, two].map(task => [task.id, plans.capture(task.id)!]));
  const full = join(await directory(), "full");
  await exportProject(s.bb, s.store, s.project.id, full);
  const compact = join(await directory(), "compact");
  const result = await s.harness.runCli(["export", "--out", compact, "--project", s.project.prefix, "--compact-plan-versions", "--task-record-headroom", "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).taskRecordHeadroom.projection).toBe("compacted");
  const archive = await readProjectArchive(s.bb, undefined, compact);
  const fullArchive = await readProjectArchive(s.bb, undefined, full);
  expect(archive.manifest.version).toBe(fullArchive.manifest.version);
  const record = (id: string) => archive.records.find(r => r.task.id === id)!;
  for (const task of [done, canceled, open, one, two]) {
    const original = before.get(task.id)!;
    const projected = record(task.id).plan!;
    const retained = task.id === done.id ? [1, 2, 6, 7] : task.id === canceled.id ? [1, 5, 6] : original.versions.map(v => v.version);
    expect(projected.versions).toEqual(original.versions.map(v => retained.includes(v.version) ? v : { ...v, body: `[compacted plan version: v${v.version}, originalBytes=${Buffer.byteLength(v.body)}, sha256=${createHash("sha256").update(v.body).digest("hex")}]` }));
    expect(plans.capture(task.id)).toEqual(original);
    expect({ ...projected, versions: original.versions }).toEqual(fullArchive.records.find(r => r.task.id === task.id)!.plan);
  }
  expect((await readFile(join(compact, "tasks", `${done.id}.json`))).length).toBeLessThan((await readFile(join(full, "tasks", `${done.id}.json`))).length);
  expect(record(done.id).comments.find(c => c.id === comment.id)!.body).toBe(comment.body);
  const both = join(await directory(), "both");
  const combined = await s.harness.runCli(["export", "--out", both, "--project", s.project.prefix, "--compact-plan-versions", "--compact-agent-comments"]);
  expect(combined.exitCode, combined.stderr).toBe(0);
  const combinedArchive = await readProjectArchive(s.bb, undefined, both);
  const combinedRecord = combinedArchive.records.find(r => r.task.id === done.id)!;
  expect(combinedRecord.plan).toEqual(record(done.id).plan);
  expect(combinedRecord.comments.find(c => c.id === comment.id)!.body).toContain("[compacted agent comment:");
  const target = setup();
  await importProject(target.bb, target.store, both, false);
  expect(createPlanStore(target.bb.storage.database(), target.store.tasks).capture(done.id)!.versions).toEqual(combinedRecord.plan!.versions);
  const again = join(await directory(), "again");
  await exportProject(target.bb, target.store, s.project.id, again, undefined, { compactPlanVersions: true });
  const repeated = await readProjectArchive(target.bb, undefined, again);
  expect(repeated.records.find(r => r.task.id === done.id)!.plan!.versions).toEqual(combinedRecord.plan!.versions);
});
