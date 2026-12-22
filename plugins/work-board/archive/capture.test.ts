import { archivePlanOf, createPlanStore } from "../plans/store";
import { createPlanNoteStore } from "../plans/notes";
import { createFakePluginHost, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "../api";
import { createGitSyncStore } from "../git-sync/store";
import { prLinkSchema } from "../shared/git-sync";
import { createStructuredStore } from "../structured/store";
import { archiveTaskSchema } from "./contract";
import { SecretDetectedError } from "../shared/secret-guard";
import { captureProject, restoreProject } from "./storage";

const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

function host() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const db = bb.storage.database();
  const prepare = db.prepare.bind(db);
  const counter = { statements: 0 };
  // Count executed get/all/run calls, the same unit as the audit baseline.
  Object.defineProperty(db, "prepare", {
    configurable: true,
    value(sql: string) {
      const statement = prepare(sql);
      for (const method of ["all", "get", "run"] as const) {
        const call = statement[method].bind(statement);
        Object.defineProperty(statement, method, {
          configurable: true,
          value(...args: unknown[]) {
            counter.statements++;
            return call(...args);
          },
        });
      }
      return statement;
    },
  });
  return { bb, store: createStore(bb), counter };
}

type Host = ReturnType<typeof host>;

async function populate(h: Host, tasks: number, perTask: { rich: boolean }, prefix = "CAP") {
  const { bb, store } = h;
  const db = bb.storage.database();
  const structured = createStructuredStore(bb, store);
  const project = store.tasks.createProject({ name: "Capture", prefix, color: "blue" });
  store.tasks.updateProject(project.id, { planning: "optional" });
  const labels = ["A", "B", "C"].map((name) => store.tasks.createLabel({ projectId: project.id, name, color: "green" }));
  for (let i = 0; i < tasks; i++) {
    const task = store.tasks.createTask({ projectId: project.id, title: `Task ${i}` });
    const comment = store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Fixture", body: `Comment ${i}` });
    if (!perTask.rich) continue;
    for (const label of labels.slice(0, 1 + (i % 3))) store.tasks.addTaskLabel(task.id, label.id);
    store.tasks.createComment({
      taskId: task.id,
      kind: "agent",
      authorName: "Reviewer",
      body: "Approved",
      evidence: { kind: "review", pr: i + 1, head: "a".repeat(40), verdict: "approve", thread: "thr_reviewer", recordedByThread: "thr_recorder", lens: "security" },
    });
    store.tasks.createAttachment({ taskId: task.id, fileName: `task-${i}.bin`, mime: "application/octet-stream", sizeBytes: 3, blobPath: `blobs/task-${i}`, isImage: false });
    store.tasks.createAttachment({ commentId: comment.id, fileName: `comment-${i}.txt`, mime: "text/plain", sizeBytes: 5, blobPath: `blobs/comment-${i}`, isImage: false });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: `thr_cap_${i}`, title: "Worker", presetName: "Preset", liveStatus: i % 2 ? "completed" : "working" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: `thr_cap_b_${i}`, title: "Second", presetName: "Preset", liveStatus: "working" });
    db.prepare("INSERT INTO task_key_aliases (prefix, number, task_id) VALUES (?, ?, ?)").run(`OLD${prefix === "CAP" ? "" : prefix}`, 1000 + i, task.id);
    db.prepare("INSERT INTO task_key_aliases (prefix, number, task_id) VALUES (?, ?, ?)").run(`AAA${prefix === "CAP" ? "" : prefix}`, 2000 + i, task.id);
    if (i % 2 === 0) db.prepare("INSERT OR IGNORE INTO task_activity_history(task_id) VALUES (?)").run(task.id);
    const plans = createPlanStore(db, store.tasks);
    const planAuthor = { kind: "agent" as const, threadId: "thr_cap_0", name: "agent (thr_cap_0)" };
    plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: `# Plan ${i}\n`, summary: "First", author: planAuthor });
    if (i % 2 === 0) plans.save({ taskId: task.id, op: "replace", baseVersion: 1, body: `# Plan ${i}\n\nMore.\n`, summary: "Second", author: planAuthor });
    const notes = createPlanNoteStore(db, store.tasks, plans.head);
    notes.create({ taskId: task.id, kind: "general", body: `Note ${i}`, authorName: "Owner" });
    if (i % 2 === 0) notes.create({ taskId: task.id, kind: "comment", exact: "Plan", prefix: "", suffix: "", body: `Quoted ${i}`, authorName: "Owner" });
    const repository = "org/repo";
    createGitSyncStore(db).saveLink(
      prLinkSchema.parse({ taskId: task.id, repository, number: i + 1, url: `https://github.com/${repository}/pull/${i + 1}`, source: "manual", confirmed: true, createdAt: "2026-11-05T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z" }),
    );
    await structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: task.id, prompt: `Question ${i}?`, mode: "multiple", allowOther: true, options: [{ label: "One", recommended: true, recommendationReason: "Why" }, "Two"] });
    await structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: task.id, prompt: `Second ${i}?`, mode: "single", options: ["Yes", "No"] });
  }
  return project;
}

// Pre-batching reference: the exact per-task reads the exporter used before, kept as the equivalence oracle.
function legacyRecords(h: Host, projectId: string) {
  const { bb, store } = h;
  const structured = createStructuredStore(bb, store);
  const db = bb.storage.database();
  return store.tasks
    .listTasks({ projectId })
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((task) => {
      const comments = store.tasks.listComments(task.id).sort((a, b) => a.id.localeCompare(b.id));
      return {
        dependencies: [],
        related: [],
        activityHistory: Boolean(db.prepare<[string], { task_id: string }>("SELECT task_id FROM task_activity_history WHERE task_id=?").get(task.id)),
        pullRequests: createGitSyncStore(db).links(task.id),
        task: { ...task, progressKind: undefined, labelIds: store.tasks.listTaskLabels(task.id).map((link) => link.labelId).sort() },
        comments,
        questions: structured.listQuestions(task.id),
        plan: archivePlanOf(createPlanStore(db, store.tasks).capture(task.id) ?? undefined, false),
        planNotes: createPlanNoteStore(db, store.tasks, createPlanStore(db, store.tasks).head).capture(task.id),
        planReviews: createPlanStore(db, store.tasks).captureReviews(task.id),
        attachments: [
          ...store.tasks.listAttachmentsForTask(task.id),
          ...comments.flatMap((comment) => store.tasks.listAttachmentsForComment(comment.id)),
        ].sort((a, b) => a.id.localeCompare(b.id)),
        // A project without a role or a custom catalog is a v30 snapshot, which carries neither role field.
        threads: store.tasks.listTaskThreads(task.id).sort((a, b) => a.id.localeCompare(b.id)).map(({ role: _role, historicalLead: _marker, ...thread }) => thread),
        aliases: db.prepare<[string], { prefix: string; number: number }>("SELECT prefix, number FROM task_key_aliases WHERE task_id = ? ORDER BY prefix, number").all(task.id),
      };
    });
}

describe("captureProject batching", () => {
  it("returns the same records as per-task reads for a fully populated project", async () => {
    const h = host();
    const project = await populate(h, 12, { rich: true });
    // A second project must not leak into the first project's batches.
    await populate(h, 3, { rich: true }, "OTH");
    const capture = captureProject(h.bb, h.store, project.id);
    const expected = legacyRecords(h, project.id);
    expect(capture.records).toEqual(expected);
    const [first] = capture.records;
    expect(first!.comments.length).toBeGreaterThan(1);
    expect(first!.attachments).toHaveLength(2);
    expect(first!.attachments.some((a) => a.commentId)).toBe(true);
    expect(first!.questions).toHaveLength(2);
    expect(first!.aliases.map((a) => a.prefix)).toEqual(["AAA", "OLD"]);
    expect(first!.pullRequests).toHaveLength(1);
    expect(first!.threads).toHaveLength(2);
    expect(first!.comments.some((c) => c.evidence)).toBe(true);
    expect(capture.records.some((r) => r.activityHistory)).toBe(true);
    expect(capture.records.some((r) => !r.activityHistory)).toBe(true);
  });

  it("uses a constant number of SQL statements as tasks and comments grow", async () => {
    const counts: number[] = [];
    for (const n of [10, 100]) {
      const h = host();
      const project = await populate(h, n, { rich: false });
      h.counter.statements = 0;
      const capture = captureProject(h.bb, h.store, project.id);
      expect(capture.records).toHaveLength(n);
      counts.push(h.counter.statements);
    }
    expect(counts[1]).toBe(counts[0]);
    expect(counts[0]).toBeLessThanOrEqual(27);
  });

  it("keeps the statement count constant for populated questions, evidence, attachments and threads", async () => {
    const counts: number[] = [];
    for (const n of [5, 40]) {
      const h = host();
      const project = await populate(h, n, { rich: true });
      h.counter.statements = 0;
      captureProject(h.bb, h.store, project.id);
      counts.push(h.counter.statements);
    }
    expect(counts[1]).toBe(counts[0]);
    expect(counts[0]).toBeLessThanOrEqual(27);
  });


  it("round-trips captured records through restoreProject", async () => {
    const source = host();
    const project = await populate(source, 6, { rich: true });
    const capture = captureProject(source.bb, source.store, project.id);
    const target = host();
    const records = capture.records.map((record) =>
      archiveTaskSchema.parse({
        ...record,
        attachments: record.attachments.map(({ blobPath: _blobPath, ...metadata }) => ({ ...metadata, sha256: "0".repeat(64) })),
      }),
    );
    const blobs = new Map(
      capture.records.flatMap((record) => record.attachments).map((a) => [a.id, { path: a.blobPath, previousPath: null, previousHash: null }]),
    );
    restoreProject(target.bb, target.store, { manifest: capture.manifest, records }, blobs, false);
    const again = captureProject(target.bb, target.store, project.id);
    expect(again.manifest).toEqual(capture.manifest);
    expect(again.records).toEqual(capture.records);
  });

  it("refuses an import holding one rejected value anywhere it carries text, before any write", async () => {
    const source = host();
    const project = await populate(source, 3, { rich: true });
    const folder = source.store.tasks.createFolder({ name: "Safe folder" });
    source.store.tasks.updateProject(project.id, { folderId: folder.id });
    const capture = captureProject(source.bb, source.store, project.id);
    const bad = "to" + "ken=" + "z".repeat(14);
    const exempt = { reason: "Small change", byThreadId: "thr_example", at: "2026-11-05T00:00:00.000Z" };
    // Newer archive versions require every plan to carry the Overview baseline and gate fields; only the one value under test changes.
    const upgrade = (a: any) => {
      a.manifest.version = Math.max(35, a.manifest.version);
      const gate = { recapGateApprovedRevision: null, recapGateApprovedAt: null, recapGateApprovedBy: null, recapRefreshRequired: false, recapChangesRevision: null, recapChangesComment: null, recapChangesAt: null, recapChangesBy: null };
      for (const record of a.records) { record.plan.recapBaselineBody ??= null; Object.assign(record.plan, { ...gate, ...record.plan }); }
    };
    const mutations: [string, (archive: any) => void][] = [
      ["folder name", (a) => { a.manifest.folders[0].name = bad; }],
      ["workflowPolicy", (a) => { a.manifest.project.workflowPolicy = { ...a.manifest.project.workflowPolicy, [bad]: "x" }; }],
      ["recap", (a) => { Object.assign(a.records[0].plan, { recapBody: bad, recapRevision: 1 }); }],
      ["recap baseline", (a) => { upgrade(a); Object.assign(a.records[0].plan, { recapBody: "Overview text", recapRevision: 2, recapAckRevision: 1, recapBaselineBody: bad }); }],
      ["recap comment", (a) => { upgrade(a); Object.assign(a.records[0].plan, { recapBody: "Overview text", recapRevision: 1, recapChangesRevision: 1, recapChangesComment: bad, recapChangesAt: "2026-11-05T00:00:00.000Z", recapChangesBy: "Owner" }); }],
      // The record's own validity check (a card with an exemption holds no plan) runs first and refuses an unsafe reason itself.
      ["malformed plan exemption", (a) => { upgrade(a); Object.assign(a.records[0], { plan: undefined, planReviews: [], planExemption: { ...exempt, reason: bad } }); }],
      ["plan review", (a) => { a.records[0].planReviews = [{ decidedBy: bad }]; }],
      ["session link", (a) => { a.records[0].threads[0].title = bad; }],
      ["session roles", (a) => { upgrade(a); a.manifest.sessionRoles = [{ key: "executor", label: bad }]; }],
    ];
    for (const [field, mutate] of mutations) {
      const target = host();
      const archive = JSON.parse(JSON.stringify({ manifest: capture.manifest, records: capture.records }));
      mutate(archive);
      let error: unknown;
      try { restoreProject(target.bb, target.store, archive, new Map(), true); } catch (caught) { error = caught; }
      if (field === "malformed plan exemption") expect(String(error)).toMatch(/malformed plan exemption/);
      else {
        expect(error, field).toBeInstanceOf(SecretDetectedError);
        expect(error, field).toMatchObject({ pattern: "generic-credential", field });
      }
      expect(String((error as Error).message), field).not.toContain(bad);
      expect(target.store.tasks.listProjects(), field).toEqual([]);
      expect(target.store.tasks.listFolders(), field).toEqual([]);
      expect(target.store.tasks.listTasks(), field).toEqual([]);
    }
  });
});

it("measures a pack write with a constant number of card-scoped queries as the project grows", async () => {
  const { createContextPackStore } = await import("../context-pack/store");
  const counts: number[] = [];
  for (const [size, prefix] of [[5, "FIV"], [80, "EGT"]] as const) {
    const h = host();
    const project = await populate(h, size, { rich: false }, prefix);
    const task = h.store.tasks.listTasks({ projectId: project.id })[0]!;
    const packs = createContextPackStore(h.bb, h.store);
    h.counter.statements = 0;
    packs.save(task.id, { scope: [], files: [], uiComponents: [], sources: ["source"] }, { kind: "person", threadId: null, name: "Owner" });
    counts.push(h.counter.statements);
  }
  expect(counts[1]).toBe(counts[0]);
});
