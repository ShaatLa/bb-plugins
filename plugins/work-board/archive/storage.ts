import { contextPackHistory, contextPacksForProject } from "../context-pack/store";
import { markTrackerDirty } from "../attention/ledger";
import { rewriteLegacyAttachmentLinks } from "../shared/attachments";
import { freezesDod, transitionDod } from "../dod/lifecycle";
import { readDod, dodJournalIds } from "../dod/store";
import { isCompactDodNote } from "../dod/journal";
import { journalProofId, replayDodTail } from "./dod-replay";
import { assertCardOrdinaryBudget } from "./card-size";
import { endPauses } from "../pause/store";
import { assertLinkChangeAllowed } from "../attention/modes";
import { createGitSyncStore } from "../git-sync/store";
import { prIdentity, prLinkSchema } from "../shared/git-sync";
import { planDebtService } from "../plan-debt/service";
import { recordPlanDebtEvent, syncProjectPlanDebt } from "../plan-debt/store";
import { DEFAULT_TASK_STATUSES, statusLabel } from "../shared/statuses.js";
import { completionClass, dodCompletionRefusal, isCompletion } from "../dod/completion";
import { revokeDodCheckGrants, revokeDodOverrideGrants } from "../dod/grants";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { readAttachmentContent } from "../attachments";
import { createHash } from "node:crypto";
import {
  assertNoSecrets,
  assertNoSecretsInValue,
  safeDisplayName,
} from "../shared/secret-guard.js";
import { createStructuredStore } from "../structured/store";
import { archivePlanOf, createPlanStore, deriveApprovedVersions, hasGateFacts } from "../plans/store";
import { legacyRecap } from "../plans/recap";
import { createPlanNoteStore } from "../plans/notes";
import { exemptionRecordsForProject, hasPlan, removeExemption, writeExemption } from "../plan-exemption/record";
import { createRecapNoteStore } from "../plans/recap-notes";
import { RECAP_NOTES_ARCHIVE_VERSION, recapNoteRecordProblem } from "../shared/recap-notes";
import { assertSafeText } from "./staffing/secret-scan";
import { assertNoLocalStaffingCollision, captureStaffingProject, restoreStaffing, STAFFING_SUCCESSOR_ARCHIVE_VERSION, STAFFING_V2_ARCHIVE_VERSION } from "./staffing/archive";
import { ensurePlanningStatus, getWorkflowPolicy, isClosedStatus, settlePlanFlags, withPlanningStatus, workflowPolicySchema } from "../shared/workflow-policy";
import { planningOn } from "../shared/project-settings";
import {
  ANSWERED_WITHDRAWAL_ARCHIVE_VERSION,
  STAFFING_ARCHIVE_VERSION,
  archiveProjectSchema,
  archivePlanSchema,
  archivePlanNoteSchema,
  archiveRecapNoteSchema,
  archiveTaskSchema,
  validateArchive,
  type ArchiveTask,
  type ProjectArchive,
} from "./contract";
import { planReviewSchema, questionSchema, type Comment } from "../shared/contract";
import { provenAutoPauseComments } from "../pause/auto-comments";
import { assertSupersessionLinks } from "../shared/questions";
import { refreshCheckFlow } from "../db/check-flow";
import { customCatalog, sessionRoleCatalog, writeCatalog } from "../session-roles/catalog";

// Imported history is never operational: server-local thread/queue/request IDs must not be resumed on another BB.
type SqlValue = string | number | null;
type Row = Record<string, SqlValue>;
export const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** The exact projection used by compact export, or null when the body is too short. */
function compactedAgentBody(id: string, body: string): string | null {
  const bytes = Buffer.from(body, "utf8");
  if (bytes.length <= 4096) return null;
  let end = 1024;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString("utf8")}\n\n[compacted agent comment: id=${id}; originalBytes=${bytes.length}; sha256=${sha256(bytes)}]`;
}

/** Recognize a complete compact record, not a marker embedded in full comment text. */
function isCompactedAgentBody(id: string, body: string): boolean {
  const marker = /\n\n\[compacted agent comment: id=([^;\n]+); originalBytes=([1-9]\d*); sha256=([a-f0-9]{64})\]$/.exec(body);
  if (!marker || marker[1] !== id) return false;
  const originalBytes = Number(marker[2]);
  const prefixBytes = Buffer.byteLength(body.slice(0, marker.index), "utf8");
  return Number.isSafeInteger(originalBytes) && originalBytes > 4096 && prefixBytes >= 1021 && prefixBytes <= 1024;
}

const LEAD_IDLE_DEFAULTS = { leadIdleNotices: "on", leadIdleMinutes: 10 } as const;

export function captureProject(
  bb: BbPluginApi,
  store: TasksApiStore,
  projectId: string,
  options: { compactAutoPauseComments?: boolean; compactAgentComments?: boolean; compactReviewComments?: boolean; compactPlanVersions?: boolean } = {},
) {
  return store.transaction(() => {
    const structured = createStructuredStore(bb, store);
    const project = store.tasks.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const folders = [];
    let folderId = project.folderId;
    while (folderId) {
      const folder = store.tasks.getFolder(folderId);
      if (!folder) throw new Error(`Folder not found: ${folderId}`);
      folders.unshift(folder);
      folderId = folder.parentFolderId;
    }
    const tasks = store.tasks
      .listTasks({ projectId })
      .sort((a, b) => a.id.localeCompare(b.id));
    // Local project preferences stay on this machine and are not part of the snapshot.
    const { planFreeze: _localFreezeAlias, maxPlanIterations: _localIterations, ownerLanguage: _localOwnerLanguage, notifyManagerOnPlanScopeChange: _localNotice, steerReviewerVerdicts: _localSteer, planExemptionPolicy: _localPolicy, sessionRoleInstructions: _localRoleInstructions, maxAgentCommentKb: _localCommentLimit, leadIdleNotices = LEAD_IDLE_DEFAULTS.leadIdleNotices, leadIdleMinutes = LEAD_IDLE_DEFAULTS.leadIdleMinutes, ...archiveProject } = project;
    // The stopped-lead settings need v47 and are written only when one differs from its default, so other snapshots keep their version.
    const leadIdle = leadIdleNotices !== LEAD_IDLE_DEFAULTS.leadIdleNotices || leadIdleMinutes !== LEAD_IDLE_DEFAULTS.leadIdleMinutes ? { leadIdleNotices, leadIdleMinutes } : null;
    // A check replaced across cards needs both ends in the archive and the v31 format; every other snapshot stays on v30.
    const questionsByTask = structured.listQuestionsForProject(projectId, { archive: true });
    const owner = new Map([...questionsByTask].flatMap(([taskId, list]) => list.map((question) => [question.id, taskId] as const)));
    let crossCard = false;
    for (const [taskId, list] of questionsByTask)
      for (const question of list)
        for (const other of [question.supersedes, question.supersededBy]) {
          if (!other) continue;
          if (!owner.has(other)) throw new Error(`Question ${question.id} is linked to ${other}, which is not in this project: the supersede chain is incomplete, so the snapshot cannot be written`);
          if (owner.get(other) !== taskId) crossCard = true;
        }
    // A role on any attachment, or a custom role catalog, needs v32; every other snapshot keeps its older version.
    const projectThreads = store.tasks.listTaskThreadsForProject(projectId);
    const catalog = customCatalog(bb.storage.database(), projectId);
    const retiredLeads = store.tasks.listRetiredLeadsForProject(projectId);
    const roles = catalog !== null || projectThreads.some((thread) => thread.role !== null) || retiredLeads.length > 0;
    // A recorded plan exemption needs v33; the policy and the grants are local and never exported.
    const exemptions = exemptionRecordsForProject(bb.storage.database(), projectId);
    // The Recap gate's facts on any plan need v34.
    const planStore = createPlanStore(bb.storage.database(), store.tasks);
    const plansByTask = planStore.captureProject(projectId);
    const contextPacks = contextPacksForProject(bb.storage.database(), projectId);
    const gateFacts = [...plansByTask.values()].some(hasGateFacts);
    // A held acknowledged Recap text on any plan needs v35; every other snapshot keeps its older version and carries no baseline field.
    const baselines = [...plansByTask.values()].some((plan) => plan.recapBaselineBody !== null);
    // Recap notes need v36 and are written only for a card that has some; every other snapshot keeps its older version.
    const recapNotesByTask = createRecapNoteStore(bb.storage.database()).captureProject(projectId);
    const recapNotes = recapNotesByTask.size > 0;
    // A card's staffing history needs v38 and is written only for a card that has some; every other snapshot keeps its older version.
    const staffingByTask = captureStaffingProject(bb.storage.database(), projectId);
    const staffing = staffingByTask.size > 0;
    const staffingV2 = Array.from(staffingByTask.values()).some(history => history.rounds.some(round => round.protocol === 2));
    // A role replaced by a logged successor needs v41; every other snapshot keeps its older version and bytes.
    const staffingSuccessors = Array.from(staffingByTask.values()).some(history => history.events.some(event => event.kind === "successor_requested"));
    const answeredWithdrawals = [...questionsByTask.values()].some(list => list.some(question => question.withdrawnByDecision));
    const dodDb = bb.storage.database();
    const dodFields = new Map<string, { frozen: boolean; items: Array<{ id: string; text: string; checked: boolean }> }>();
    for (const row of dodDb.prepare<[string], { task_id: string; frozen: number; id: string | null; text: string | null; checked: number | null }>(`SELECT d.task_id,d.frozen,i.id,i.text,i.checked FROM task_dod d JOIN tasks t ON t.id=d.task_id LEFT JOIN task_dod_items i ON i.task_id=d.task_id WHERE t.project_id=? ORDER BY d.task_id,i.position`).all(projectId)) {
      const field = dodFields.get(row.task_id) ?? { frozen: !!row.frozen, items: [] };
      if (row.id !== null && row.text !== null) field.items.push({ id: row.id, text: row.text, checked: !!row.checked });
      dodFields.set(row.task_id, field);
    }
    const dodTasks = new Set(dodFields.keys());
    const allComments = store.tasks.listCommentsForProject(projectId);
    const { postMergeBranches: _localBranches, ...gitSync } = createGitSyncStore(bb.storage.database()).config(projectId);
    const manifest = archiveProjectSchema.parse({
      format: "bb-work-board",
      // A Definition of done note that stores only the change needs v48; a project without one keeps its older version and bytes.
      version: allComments.some(comment => comment.kind === "system" && isCompactDodNote(comment.body)) ? 48 : leadIdle ? 47 : allComments.some(comment => comment.decision) ? 46 : contextPacks.size ? 45 : tasks.some(task => task.progressKind != null) ? 44 : dodTasks.size ? 43 : staffingSuccessors ? STAFFING_SUCCESSOR_ARCHIVE_VERSION : staffingV2 ? STAFFING_V2_ARCHIVE_VERSION : staffing ? STAFFING_ARCHIVE_VERSION : answeredWithdrawals ? ANSWERED_WITHDRAWAL_ARCHIVE_VERSION : recapNotes ? RECAP_NOTES_ARCHIVE_VERSION : baselines ? 35 : gateFacts ? 34 : exemptions.size > 0 ? 33 : roles ? 32 : crossCard ? 31 : 30,
      ...(catalog !== null ? { sessionRoles: catalog } : {}),
      gitSync,
      project: { ...archiveProject, ...leadIdle },
      folders,
      labels: store.tasks
        .listLabels(projectId)
        .sort((a, b) => a.id.localeCompare(b.id)),
      taskIds: tasks.map((task) => task.id),
      templates: structured.listTemplates(projectId),
    });
    // Resource invariant: every related table is read once per project (constant statement count),
    // grouped in memory; statements must not scale with task or comment count.
    const db = bb.storage.database();
    const group = <T>(items: T[], owner: (item: T) => string) => {
      const byOwner = new Map<string, T[]>();
      for (const item of items) {
        const list = byOwner.get(owner(item)) ?? [];
        list.push(item);
        byOwner.set(owner(item), list);
      }
      return byOwner;
    };
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    // The opt-in compact projection leaves out only the comments with a stored proof of being automatic pause output; nothing is changed locally.
    const proven = options.compactAutoPauseComments ? provenAutoPauseComments(db, projectId) : new Set<string>();
    const omittedByTask = new Map<string, Comment[]>();
    if (dodTasks.size) {
      assertNoSecretsInValue(manifest, "archive manifest");
      const keys = new Map(tasks.map(task => [task.id, task.key]));
      const check = (taskId: string, category: string, value: unknown) => {
        try { assertNoSecretsInValue(value, category); }
        catch { throw new Error(`${keys.get(taskId) ?? taskId}: secret detected in ${category}`); }
      };
      for (const taskId of dodTasks) check(taskId, "Definition of done", dodFields.get(taskId));
      for (const comment of allComments) if (dodTasks.has(comment.taskId)) check(comment.taskId, "comment", comment);
      for (const attachment of store.tasks.listAttachmentsForProject(projectId)) {
        const taskId = attachment.taskId ?? allComments.find(comment => comment.id === attachment.commentId)?.taskId;
        if (taskId && dodTasks.has(taskId)) check(taskId, "attachment", attachment);
      }
    }
    const journalRows = dodTasks.size ? db.prepare<[string], { task_id: string; id: string }>(`SELECT c.task_id,c.id FROM comments c JOIN tasks t ON t.id=c.task_id JOIN task_dod d ON d.task_id=c.task_id WHERE t.project_id=? AND c.kind='system' AND c.body LIKE 'Definition of done %' ORDER BY c.task_id, CASE WHEN c.dod_order IS NULL THEN 0 ELSE 1 END, c.dod_order, c.rowid`).all(projectId) : [];
    const journalByTask = group(journalRows, row => row.task_id);
    const protectedComments = new Set(journalRows.map(row => row.id));
    for (const comment of allComments) if (protectedComments.has(comment.id)) {
      const proof = journalProofId(comment.body);
      if (proof) protectedComments.add(proof);
    }
    const kept = allComments.filter((comment) => {
      if (!proven.has(comment.id) || protectedComments.has(comment.id)) return true;
      (omittedByTask.get(comment.taskId) ?? omittedByTask.set(comment.taskId, []).get(comment.taskId)!).push(comment);
      return false;
    });
    const commentsByTask = group(options.compactAgentComments || options.compactReviewComments ? kept.map((comment) => {
      if (comment.decision || protectedComments.has(comment.id) || comment.kind !== "agent" || !(options.compactAgentComments && !comment.evidence || options.compactReviewComments && comment.evidence?.kind === "review")) return comment;
      const body = compactedAgentBody(comment.id, comment.body);
      return body === null ? comment : { ...comment, body };
    }) : kept, (c) => c.taskId);
    const commentTask = new Map<string, string>();
    for (const [taskId, list] of commentsByTask)
      for (const comment of list) commentTask.set(comment.id, taskId);
    const attachmentsByTask = group(
      store.tasks.listAttachmentsForProject(projectId),
      (a) => (a.taskId ?? commentTask.get(a.commentId!))!,
    );
    const labelsByTask = group(store.tasks.listTaskLabelsForProject(projectId), (l) => l.taskId);
    // The title and preset name of a session link come from bb: the local link keeps them, the snapshot carries a neutral label for a value the guard refuses.
    const named = <T extends { title: string; presetName: string | null }>(link: T): T => ({ ...link, title: safeDisplayName(link.title) as string, presetName: safeDisplayName(link.presetName) as string | null });
    const threadsByTask = group(projectThreads.map(({ role, historicalLead, ...thread }) => named(roles ? { ...thread, role, historicalLead } : thread)), (t) => t.taskId);
    const retiredByTask = group(retiredLeads.map(named), (lead) => lead.taskId);
    const notesByTask = createPlanNoteStore(bb.storage.database(), store.tasks, planStore.head).captureProject(projectId);
    const reviewsByTask = planStore.captureReviewsProject(projectId);
    const linksByTask = group(createGitSyncStore(db).linksForProject(projectId), (l) => l.taskId);
    const dependenciesByTask = group(db.prepare<[string], { taskId: string; blockingTaskId: string }>(`
      SELECT d.task_id AS taskId, d.blocking_task_id AS blockingTaskId
      FROM task_dependencies d JOIN tasks t ON t.id=d.task_id
      WHERE t.project_id=? ORDER BY d.blocking_task_id
    `).all(projectId), row => row.taskId);
    const relatedByTask = group(db.prepare<[string], { taskId: string; relatedTaskId: string }>(`
      SELECT r.task_id AS taskId, r.related_task_id AS relatedTaskId
      FROM task_relations r JOIN tasks t ON t.id=r.task_id
      WHERE t.project_id=? ORDER BY r.related_task_id
    `).all(projectId), row => row.taskId);
    const aliasesByTask = group(
      db
        .prepare<[string], { task_id: string; prefix: string; number: number }>(
          "SELECT a.task_id, a.prefix, a.number FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? ORDER BY a.prefix, a.number",
        )
        .all(projectId),
      (a) => a.task_id,
    );
    const historyTasks = new Set(
      db
        .prepare<[string], { task_id: string }>(
          "SELECT h.task_id FROM task_activity_history h JOIN tasks t ON t.id = h.task_id WHERE t.project_id = ?",
        )
        .all(projectId)
        .map((row) => row.task_id),
    );
    const records = tasks.map((task) => ({
      activityHistory: historyTasks.has(task.id),
      dependencies: (dependenciesByTask.get(task.id) ?? []).map(row => row.blockingTaskId),
      related: (relatedByTask.get(task.id) ?? []).map(row => row.relatedTaskId),
      pullRequests: linksByTask.get(task.id) ?? [],
      task: {
        ...task,
        progressKind: task.progressKind ?? undefined,
        labelIds: (labelsByTask.get(task.id) ?? []).map((link) => link.labelId).sort(),
      },
      comments: [...(commentsByTask.get(task.id) ?? [])].sort(byId),
      ...(dodTasks.has(task.id) ? { definitionOfDone: { ...dodFields.get(task.id)!, journalIds: (journalByTask.get(task.id) ?? []).map(row => row.id) } } : {}),
      questions: questionsByTask.get(task.id) ?? [],
      plan: archivePlanOf(plansByTask.get(task.id), gateFacts, baselines || recapNotes || answeredWithdrawals || staffing || dodTasks.size > 0 || manifest.version >= 44),
      planNotes: notesByTask.get(task.id) ?? [],
      ...(recapNotesByTask.has(task.id) ? { recapNotes: recapNotesByTask.get(task.id) } : {}),
      ...(staffingByTask.has(task.id) ? { staffing: staffingByTask.get(task.id) } : {}),
      planReviews: reviewsByTask.get(task.id) ?? [],
      ...(contextPacks.has(task.id) ? { contextPacks: contextPacks.get(task.id)! } : {}),
      attachments: [...(attachmentsByTask.get(task.id) ?? [])].sort(byId),
      threads: [...(threadsByTask.get(task.id) ?? [])].sort(byId),
      ...(retiredByTask.has(task.id) ? { retiredLeads: [...retiredByTask.get(task.id)!].sort(byId) } : {}),
      ...(exemptions.has(task.id) ? { planExemption: exemptions.get(task.id)! } : {}),
      aliases: (aliasesByTask.get(task.id) ?? []).map(({ prefix, number }) => ({ prefix, number })),
    }));
    if (dodTasks.size) for (const record of records) {
      try { assertNoSecretsInValue(record, "archive record"); }
      catch { throw new Error(`${record.task.key}: secret detected in archive record`); }
    }
    const projected = options.compactPlanVersions ? records.map((record) => {
      const plan = record.plan;
      if (!plan || (record.task.status !== "done" && record.task.status !== "canceled")) return record;
      const keep = new Set([1, plan.version, plan.version - 1, plan.approvedVersion]);
      const versions = plan.versions.map((version) => {
        if (keep.has(version.version)) return version;
        const marker = /^\[compacted plan version: v([1-9]\d*), originalBytes=(0|[1-9]\d*), sha256=([a-f0-9]{64})\]$/.exec(version.body);
        if (marker && Number(marker[1]) === version.version && Number.isSafeInteger(Number(marker[2]))) return version;
        const bytes = Buffer.from(version.body, "utf8");
        return { ...version, body: `[compacted plan version: v${version.version}, originalBytes=${bytes.length}, sha256=${sha256(bytes)}]` };
      });
      return { ...record, plan: { ...plan, versions } };
    }) : records;
    return { manifest, records: projected, omittedByTask };
  });
}

export async function archiveRecords(
  store: TasksApiStore,
  capture: ReturnType<typeof captureProject>,
  writeBlob: (id: string, bytes: Buffer) => Promise<void>,
): Promise<ArchiveTask[]> {
  const records: ArchiveTask[] = [];
  for (const record of capture.records) {
    const attachments = [];
    for (const stored of record.attachments) {
      const { attachment, content } = await readAttachmentContent(
        store.tasks,
        stored.id,
      );
      if (attachment.blobPath !== stored.blobPath)
        throw new Error(
          `Attachment changed during export: ${stored.id}; retry`,
        );
      if (content.length !== stored.sizeBytes)
        throw new Error(`Attachment size mismatch: ${stored.id}`);
      const { blobPath: _blobPath, ...metadata } = stored;
      attachments.push({ ...metadata, sha256: sha256(content) });
      await writeBlob(stored.id, content);
    }
    records.push(archiveTaskSchema.parse({ ...record, attachments }));
  }
  return records;
}

/** A stored workflow policy as the schema reads it, so a missing field and its default compare equal. */
function normalizedPolicy(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.stringify(workflowPolicySchema.parse(JSON.parse(value)));
  } catch {
    return value;
  }
}

function dbRow(value: object): Row {
  return Object.fromEntries(
    Object.entries(value).map(([key, value]) => [
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
      key === "statuses" || key === "workflowPolicy"
        ? JSON.stringify(value)
        : typeof value === "boolean"
          ? Number(value)
          : value,
    ]),
  );
}

export function restoreProject(
  bb: BbPluginApi,
  store: TasksApiStore,
  archive: ProjectArchive,
  blobs: Map<
    string,
    { path: string; previousPath: string | null; previousHash: string | null }
  >,
  overwrite: boolean,
): void {
  validateArchive(archive);
  for (const record of archive.records) {
    assertNoSecrets(record.task.title, "title");
    assertNoSecrets(record.task.description, "description");
    assertNoSecrets(record.task.progressNote ?? undefined, "current state");
    if (record.task.progressNote != null && Buffer.byteLength(record.task.progressNote, "utf8") > 4096)
      throw new Error("Current state exceeds 4 KB; keep it to current state and move details to a comment or attachment");
    for (const comment of record.comments) {
      assertNoSecrets(comment.body, "comment body");
      assertNoSecrets(comment.authorName, "comment author");
      assertNoSecrets(comment.presetName ?? undefined, "comment preset");
    }
    for (const attachment of record.attachments) {
      assertNoSecrets(attachment.fileName, "attachment filename");
      assertNoSecrets(attachment.mime, "attachment MIME type");
    }
    for (const comment of record.comments)
      if (comment.evidence)
        assertNoSecretsInValue(comment.evidence, "evidence");
    for (const question of record.questions)
      assertNoSecretsInValue(question, "question");
    for (const version of record.plan?.versions ?? []) {
      assertNoSecrets(version.body, "plan");
      assertNoSecrets(version.summary, "plan summary");
      assertNoSecrets(version.target ?? undefined, "plan target");
    }
    // Staffing text is held to the board checker's classes too (a superset of the Work Board guard), over every string of the section.
    if (record.staffing) JSON.stringify(record.staffing, (_key, value) => { if (typeof value === "string") assertSafeText(value, "staffing history"); return value; });
    for (const note of record.recapNotes ?? []) {
      for (const text of [note.body, note.reply ?? undefined, note.exact, note.prefix, note.suffix]) assertNoSecrets(text, "recap note");
    }
    for (const note of record.planNotes ?? []) {
      assertNoSecrets(note.body, "plan note");
      assertNoSecrets(note.reply ?? undefined, "plan note reply");
      assertNoSecrets(note.exact ?? undefined, "plan note quote");
    }
    // The rest of the plan section and the card's other exported structures; each is read before anything is written.
    assertNoSecrets(record.plan?.recapBody ?? undefined, "recap");
    assertNoSecrets(record.plan?.recapBaselineBody ?? undefined, "recap baseline");
    assertNoSecrets(record.plan?.recapChangesComment ?? undefined, "recap comment");
    assertNoSecrets(record.planExemption?.reason, "plan exemption reason");
    assertNoSecretsInValue(record.planReviews, "plan review");
    assertNoSecretsInValue(record.threads, "session link");
    assertNoSecretsInValue(record, "archived record");
  }
  assertNoSecrets(archive.manifest.project.name, "project name");
  for (const folder of archive.manifest.folders) assertNoSecrets(folder.name, "folder name");
  if (archive.manifest.sessionRoles) assertNoSecretsInValue(archive.manifest.sessionRoles, "session roles");
  assertNoSecretsInValue(archive.manifest.project.workflowPolicy, "workflowPolicy");
  assertNoSecretsInValue(archive.manifest, "archive manifest");
  for (const label of archive.manifest.labels) assertNoSecrets(label.name, "label name");
  for (const template of archive.manifest.templates) {
    assertNoSecrets(template.name, "template name");
    assertNoSecrets(template.body, "template body");
  }
  if (archive.manifest.project.statuses)
    assertNoSecretsInValue(archive.manifest.project.statuses, "statuses");
  if (archive.manifest.gitSync) assertNoSecretsInValue(archive.manifest.gitSync, "Git sync configuration");
  for (const record of archive.records) for (const link of record.pullRequests ?? []) assertNoSecretsInValue(link, "PR link");
  for (const source of archive.manifest.scheduleSources ?? []) assertNoSecrets(source.scheduleTitle, "schedule title");
  for (const run of archive.manifest.scheduleRuns ?? []) assertNoSecretsInValue(run, "schedule run");
  const db = bb.storage.database();
  const { manifest, records } = archive;
  const projectId = manifest.project.id;
  // An import never touches attention state; the cards it changes reach the ledger through the debounced scan.
  markTrackerDirty(projectId);
  let confirmedLinks = false;
  store.transaction(() => {
    if (manifest.version >= 45) for (const record of records) {
      const local = contextPackHistory(db, record.task.id);
      for (const item of record.contextPacks ?? []) {
        const existing = local[item.version - 1];
        if (existing && JSON.stringify(existing) !== JSON.stringify(item)) throw new Error(`Import conflict: Context Pack ${record.task.key} v${item.version}`);
      }
    }
    // Staffing history is checked against this store before the first write: a round or attempt id that belongs to another card here refuses the whole import.
    assertNoLocalStaffingCollision(db, records);
    const sessionState = (taskId: string) => new Map(db.prepare<[string], { thread_id: string; role: string | null; historical_lead: number }>("SELECT thread_id,role,historical_lead FROM task_threads WHERE task_id=?").all(taskId).map(row => [row.thread_id, JSON.stringify([row.role, row.historical_lead])]));
    const priorSessions = new Map(records.map(record => [record.task.id, sessionState(record.task.id)]));
    const protectedProof = new Map<string, Set<string>>();
    const localProtectedProof = new Map<string, Set<string>>();
    for (const record of records) {
      const localComments = store.tasks.listComments(record.task.id);
      const ids = new Set<string>();
      const localIds = new Set<string>();
      if (readDod(db, record.task.id)) for (const comment of localComments) {
        if (comment.kind === "system" && comment.body.startsWith("Definition of done checked ")) {
          const proof = journalProofId(comment.body);
          if (proof) localIds.add(proof);
        }
      }
      for (const comment of [...(readDod(db, record.task.id) ? localComments : []), ...(record.definitionOfDone ? record.comments : [])]) {
        if (comment.kind !== "system" || !comment.body.startsWith("Definition of done checked ")) continue;
        const proof = journalProofId(comment.body);
        if (proof) ids.add(proof);
      }
      protectedProof.set(record.task.id, ids);
      localProtectedProof.set(record.task.id, localIds);
    }
    const dodMerges = new Map<string, { field: NonNullable<ArchiveTask["definitionOfDone"]>; changed: Set<string>; mutation: boolean }>();
    for (const record of records) {
      const taskId = record.task.id;
      const local = readDod(db, taskId);
      const incoming = record.definitionOfDone;
      if (record.task.type === "epic" && (local || incoming)) throw new Error(`Import conflict: epic ${record.task.key} has Definition of done`);
      if (!incoming) continue;
      for (const item of incoming.items) {
        const owner = db.prepare<[string], { task_id: string }>("SELECT task_id FROM task_dod_items WHERE id=?").get(item.id);
        if (owner && owner.task_id !== taskId) throw new Error(`Definition of done item belongs to another card: ${item.id}`);
      }
      if (!local) {
        dodMerges.set(taskId, { field: incoming, changed: new Set(incoming.items.map(item => item.id)), mutation: true });
        continue;
      }
      const localIds = dodJournalIds(db, taskId);
      const comments = new Map(store.tasks.listComments(taskId).map(comment => [comment.id, comment]));
      const importedComments = new Map(record.comments.map(comment => [comment.id, comment]));
      const common = Math.min(localIds.length, incoming.journalIds.length);
      for (let i = 0; i < common; i++) {
        const id = localIds[i]!;
        if (id !== incoming.journalIds[i] || JSON.stringify(comments.get(id)) !== JSON.stringify(importedComments.get(id))) throw new Error(`Conflicting Definition of done history: ${record.task.key}`);
      }
      if (!overwrite && (localIds.length !== incoming.journalIds.length || JSON.stringify(local.items) !== JSON.stringify(incoming.items))) throw new Error(`Import conflict: Definition of done ${record.task.key}; use --overwrite`);
      if (incoming.journalIds.length < localIds.length) {
        dodMerges.set(taskId, { field: { ...local, journalIds: localIds }, changed: new Set(), mutation: false });
      } else {
        const tail = incoming.journalIds.slice(common).map(id => importedComments.get(id)!);
        const changed = replayDodTail(local.items, tail, incoming.items);
        dodMerges.set(taskId, { field: { ...incoming, frozen: local.frozen }, changed, mutation: tail.some(comment => !comment.body.startsWith("Definition of done override ") && !comment.body.startsWith("Definition of done evidence invalidated ")) });
      }
    }
    const localTaskIds = new Set(db.prepare<[string], { id: string }>("SELECT id FROM tasks WHERE project_id=?").all(projectId).map(row => row.id));
    const localDependencies = new Map<string, string[]>();
    for (const row of db.prepare<[string], { taskId: string; blockingTaskId: string }>(`
      SELECT d.task_id AS taskId, d.blocking_task_id AS blockingTaskId FROM task_dependencies d
      JOIN tasks t ON t.id=d.task_id WHERE t.project_id=? ORDER BY d.blocking_task_id
    `).all(projectId)) {
      const group = localDependencies.get(row.taskId) ?? [];
      group.push(row.blockingTaskId);
      localDependencies.set(row.taskId, group);
    }
    for (const record of records) if (record.dependencies && localTaskIds.has(record.task.id)) {
      const current = localDependencies.get(record.task.id) ?? [];
      if (!overwrite && JSON.stringify(current) !== JSON.stringify([...record.dependencies].sort()))
        throw new Error(`Import conflict: dependencies ${record.task.key}; use --overwrite`);
    }
    // Archives before v15 cannot carry relations, so they leave local relations untouched.
    const relatedOf = (record: (typeof records)[number]) => (manifest.version >= 15 ? record.related : undefined);
    for (const record of records) if (relatedOf(record) && localTaskIds.has(record.task.id) && !overwrite) {
      const current = db.prepare<[string], { id: string }>("SELECT related_task_id AS id FROM task_relations WHERE task_id=? ORDER BY related_task_id").all(record.task.id).map(row => row.id);
      if (JSON.stringify(current) !== JSON.stringify([...relatedOf(record)!].sort()))
        throw new Error(`Import conflict: related tasks ${record.task.key}; use --overwrite`);
    }
    // Archives before v18 cannot carry plans, so they leave local plans untouched.
    const plans = createPlanStore(db, store.tasks);
    const newApprovals = new Set<string>();
    // A v29 plan carries the `## Recap` section and its confirmation: they become the Recap field and its acknowledgement, as the migration does.
    // An older snapshot holds no acknowledged text: it is the current body when that is the acknowledged revision, otherwise unavailable (never a local text).
    const inferred = <T extends { recapBody?: string | null; recapRevision?: number; recapAckRevision?: number | null }>(plan: T) =>
      ({ ...plan, recapBaselineBody: plan.recapBody?.trim() && plan.recapAckRevision != null && plan.recapAckRevision === plan.recapRevision ? plan.recapBody : null });
    const carried = (plan: NonNullable<(typeof records)[number]["plan"]>) => {
      if (manifest.version >= 35) return plan;
      if (manifest.version !== 29) return inferred(plan);
      const section = legacyRecap(plan.body);
      const matched = section?.text && section.hash === plan.recapConfirmedHash;
      return {
        ...plan,
        recapBody: section?.text ? section.text : null, recapRevision: section?.text ? 1 : 0, recapUpdatedAt: section?.text ? plan.updatedAt : null, recapUpdatedBy: section?.text ? plan.updatedBy.name : null,
        recapAckRevision: matched ? 1 : null, recapAckAt: matched ? (plan.recapConfirmedAt ?? null) : null, recapAckBy: matched ? (plan.recapConfirmedBy ?? null) : null,
        recapFirstAckAt: plan.recapFirstConfirmedAt ?? null,
        recapBaselineBody: matched ? section!.text : null,
      };
    };
    const planOf = (record: (typeof records)[number]) => (manifest.version >= 18 ? (record.plan ? carried(record.plan) : null) : undefined);
    // Archives before v20 carry no reviewer (the parser reads it as the owner), so they are compared without it.
    // Keys are compared in sorted order: a field absent on one side is added after the others by the normalization below, and the order must not matter.
    const sorted = (_key: string, value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : value);
    const planKey = (plan: ReturnType<typeof archivePlanSchema.parse> | null) =>
      JSON.stringify(!plan ? plan : {
        ...plan,
        ...(manifest.version >= 20 ? {} : { reviewer: undefined, reviewVersion: undefined }),
        ...(manifest.version >= 28 ? {} : { approvedVersion: undefined, approvedAt: undefined, firstApprovedVersion: undefined }),
        // The v28 field and the v29 confirmation columns are gone from a local capture; a v29 plan was mapped to the Recap field above, and older snapshots have none.
        // The held text of the acknowledged revision is compared only in a snapshot that carries it.
        ...(manifest.version >= 35 ? {} : { recapBaselineBody: undefined }),
        scopeQuestionId: undefined,
        recapConfirmedHash: undefined, recapConfirmedVersion: undefined, recapConfirmedAt: undefined, recapConfirmedBy: undefined, recapFirstConfirmedAt: undefined, recapRequestedVersion: undefined, recapRequestedBy: undefined,
        // The v34 gate facts: absent means none, so a plan without them and one with the empty facts are the same; before v34 they are not compared at all.
        ...(manifest.version >= 34
          ? { recapGateApprovedRevision: plan.recapGateApprovedRevision ?? null, recapGateApprovedAt: plan.recapGateApprovedAt ?? null, recapGateApprovedBy: plan.recapGateApprovedBy ?? null, recapRefreshRequired: plan.recapRefreshRequired ?? false,
              recapChangesRevision: plan.recapChangesRevision ?? null, recapChangesComment: plan.recapChangesComment ?? null, recapChangesAt: plan.recapChangesAt ?? null, recapChangesBy: plan.recapChangesBy ?? null }
          : { recapGateApprovedRevision: undefined, recapGateApprovedAt: undefined, recapGateApprovedBy: undefined, recapRefreshRequired: undefined, recapChangesRevision: undefined, recapChangesComment: undefined, recapChangesAt: undefined, recapChangesBy: undefined }),
        ...(manifest.version >= 29 ? {} : { scopeChangedAt: undefined, recapBody: undefined, recapRevision: undefined, recapUpdatedAt: undefined, recapUpdatedBy: undefined, recapAckRevision: undefined, recapAckAt: undefined, recapAckBy: undefined, recapFirstAckAt: undefined }),
      }, sorted);
    for (const record of records) if (planOf(record) !== undefined && localTaskIds.has(record.task.id) && !overwrite) {
      const local = plans.capture(record.task.id);
      const imported = planOf(record)!;
      if (planKey(local && archivePlanSchema.parse(local)) !== planKey(imported))
        throw new Error(`Import conflict: plan ${record.task.key}; use --overwrite`);
    }
    // Archives before v20 leave the local review history alone, and those before v19 the local notes. A plan they replace
    // must not fall below a version that history still refers to, or orphan a pending review attempt: either would leave
    // a project that fails the validation of its own export. Checked before anything is written.
    for (const record of records) {
      const imported = planOf(record);
      if (imported === undefined || !localTaskIds.has(record.task.id)) continue;
      const local = plans.capture(record.task.id);
      if (planKey(local && archivePlanSchema.parse(local)) === planKey(imported)) continue;
      const to = imported?.version ?? 0;
      if (manifest.version < 20) {
        const reviews = plans.captureReviews(record.task.id);
        const newest = Math.max(0, ...reviews.map((review) => review.version));
        if (newest > to)
          throw new Error(`Import conflict: plan ${record.task.key} would be rewound to v${to}, but its local review history refers to v${newest}; import a v20 snapshot, or remove the review history first`);
        // An older-format plan has no reviewer, so replacing the head of a plan with a pending attempt would detach that
        // thread from its review. The one exception is a head with the same text and version, whose binding is kept.
        const pending = reviews.find((review) => review.outcome === "pending");
        if (pending && !(imported && local && imported.version === local.version && imported.body === local.body))
          throw new Error(`Import conflict: plan ${record.task.key} has a pending review of v${pending.version} that this import would detach; finish or reassign the review first, or import a v20 snapshot`);
        // Keeping the binding must not make the assigned reviewer the author of a version it reviews.
        if (pending && imported?.versions.some((version) => version.author.threadId !== null && version.author.threadId === pending.reviewer.threadId))
          throw new Error(`Import conflict: plan ${record.task.key} has a pending review by ${pending.reviewer.threadId}, which the snapshot names as the author of a plan version; finish or reassign the review first`);
      }
      if (manifest.version < 19) {
        const refs = createPlanNoteStore(db, store.tasks, plans.head).capture(record.task.id).flatMap((note) => [note.madeOnVersion, note.sentInVersion ?? 0, note.addressedInVersion ?? 0]);
        const newest = Math.max(0, ...refs);
        if (newest > to) throw new Error(`Import conflict: plan ${record.task.key} would be rewound to v${to}, but its local notes refer to v${newest}; import a v19 or later snapshot, or delete those notes first`);
      }
    }
    // Recap notes exist from v34; older archives leave the local ones untouched, so the plan they replace must still hold their revisions.
    const recapNotes = createRecapNoteStore(db);
    const recapNotesOf = (record: (typeof records)[number]) => (manifest.version >= RECAP_NOTES_ARCHIVE_VERSION ? record.recapNotes ?? [] : undefined);
    const localRecapNotes = (taskId: string) => archiveRecapNoteSchema.array().parse(recapNotes.capture(taskId));
    for (const record of records) if (recapNotesOf(record) !== undefined && localTaskIds.has(record.task.id) && !overwrite) {
      if (JSON.stringify(localRecapNotes(record.task.id)) !== JSON.stringify(recapNotesOf(record)))
        throw new Error(`Import conflict: Overview notes ${record.task.key}; use --overwrite`);
    }
    for (const record of records) {
      const imported = planOf(record);
      if (imported === undefined || !localTaskIds.has(record.task.id) || recapNotesOf(record) !== undefined) continue;
      const kept = recapNotes.capture(record.task.id);
      const revision = manifest.version >= 29 ? imported?.recapRevision ?? 0 : 0;
      const problem = kept.length ? recapNoteRecordProblem(kept, revision) : null;
      if (problem) throw new Error(`Import conflict: the plan of ${record.task.key} would replace the Overview its local notes were written on (${problem}); import a v34 snapshot, or delete those notes first`);
    }
    // Archives before v19 cannot carry plan notes either, so they leave local notes untouched.
    const planNotes = createPlanNoteStore(db, store.tasks, plans.head);
    const notesOf = (record: (typeof records)[number]) => (manifest.version >= 19 ? record.planNotes ?? [] : undefined);
    const localNotes = (taskId: string) => archivePlanNoteSchema.array().parse(planNotes.capture(taskId));
    // Review history exists from v20; older archives leave the local history untouched.
    const reviewsOf = (record: (typeof records)[number]) => (manifest.version >= 20 ? record.planReviews ?? [] : undefined);
    const localReviews = (taskId: string) => planReviewSchema.array().parse(plans.captureReviews(taskId));
    for (const record of records) if (reviewsOf(record) !== undefined && localTaskIds.has(record.task.id) && !overwrite) {
      if (JSON.stringify(localReviews(record.task.id)) !== JSON.stringify(reviewsOf(record)))
        throw new Error(`Import conflict: plan reviews ${record.task.key}; use --overwrite`);
    }
    for (const record of records) if (notesOf(record) !== undefined && localTaskIds.has(record.task.id) && !overwrite) {
      if (JSON.stringify(localNotes(record.task.id)) !== JSON.stringify(notesOf(record)))
        throw new Error(`Import conflict: plan notes ${record.task.key}; use --overwrite`);
    }
    const changes: Array<{ table: string; row: Row; keys: string[] }> = [];
    const verifiedProofUpgrades = new Set<string>();
    const verifiedCompactProofUpgrades = new Set<string>();
    const plan = (
      table: string,
      row: Row,
      keys = ["id"],
      immutable: string[] = [],
    ) => {
      const current = db
        .prepare<
          SqlValue[],
          Row
        >(`SELECT * FROM ${table} WHERE ${keys.map((key) => `${key} = ?`).join(" AND ")}`)
        .get(...keys.map((key) => row[key]!));
      if (current) {
        if (immutable.some((key) => current[key] !== row[key]))
          throw new Error(`ID belongs to another owner: ${table} ${row.id}`);
        if (
          table === "comments" && !verifiedProofUpgrades.has(String(row.id)) &&
          (current.evidence || row.evidence) &&
          Object.keys(row).some(
            (key) => key !== "notified_count" && current[key] !== row[key],
          )
        )
          throw new Error(
            "Evidence comments are append-only; add a newer record instead",
          );
        if (table === "projects" && current.statuses == null)
          current.statuses = JSON.stringify(DEFAULT_TASK_STATUSES);
        // A stored policy that predates a field reads, and so exports, with that field's default; compare them as read.
        const differ = (key: string) =>
          current[key] !== row[key] && !(table === "projects" && key === "workflow_policy" && normalizedPolicy(current[key]) === normalizedPolicy(row[key]));
        const differs = Object.keys(row).some(differ);
        if (!differs) return;
        if (
          !overwrite &&
          Object.keys(row).some(
            (key) =>
              !(table === "projects" && key === "next_task_number") &&
              differ(key),
          )
        )
          throw new Error(
            `Import conflict: ${table} ${row.id ?? keys.map((key) => row[key]).join("/")}; use --overwrite to replace this record`,
          );
      }
      changes.push({ table, row, keys });
    };
    for (const folder of manifest.folders) plan("folders", dbRow(folder));
    const currentProject = store.tasks.getProject(projectId);
    // The snapshot carries the BB project link; a restore may not relink a bound tracker or add a second tracker to a bound BB project.
    assertLinkChangeAllowed(db, projectId, currentProject?.linkedBbProjectId ?? null, manifest.project.linkedBbProjectId ?? null);
    const maxNumber = [
      ...store.tasks.listTasks({ projectId }),
      ...records.map((r) => r.task),
    ].reduce((max, task) => Math.max(max, task.number), 0);
    if (!Number.isSafeInteger(maxNumber + 1))
      throw new Error("Task number exceeds the supported range");
    // Planning is the owner's setting: an import never changes an existing project's. A project the import creates takes
    // the snapshot's value; a snapshot from before v20 has none, so it is inferred from its plans.
    const { strictPlanning, specLabels: _legacySpecLabels, planning: snapshotPlanning, planningChangedAt, planningPrevious, planFlagsInitialized, archiveThreadsOnClose, archiveReviewerOnApproval, ...manifestProject } = manifest.project;
    // The two thread-archive switches are the project owner's too: an existing project keeps its own, a project the
    // import creates takes a v21 snapshot's value, and an older snapshot has none, so the defaults (on) apply.
    const snapshotArchiveSettings = manifest.version >= 21 ? { ...(archiveThreadsOnClose === undefined ? {} : { archiveThreadsOnClose }), ...(archiveReviewerOnApproval === undefined ? {} : { archiveReviewerOnApproval }) } : {};
    // The flags and their marker are the owner's too. They are merged by status id before the lists are compared: an
    // existing project keeps the local flag of every status it has (a new id gets the default), a project the import
    // creates takes the snapshot's flags, and the canceled status is never marked. A flag-only difference is never a conflict or a write.
    const incomingStatuses: Array<{ id: string; name: string; requiresApprovedPlan?: boolean }> = manifest.project.statuses ?? DEFAULT_TASK_STATUSES;
    const settledStatuses = currentProject
      ? settlePlanFlags({ statuses: incomingStatuses.map(({ requiresApprovedPlan: _flag, ...status }) => status), previous: currentProject.statuses, planning: currentProject.planning ?? "off", initialized: true, workflowPolicy: manifest.project.workflowPolicy }).statuses
      : settlePlanFlags({ statuses: incomingStatuses, previous: null, planning: "off", initialized: true }).statuses;
    const project = {
      // A snapshot without the stopped-lead settings carries their defaults, so overwriting a tracker restores them.
      // A plain import of one leaves an existing tracker's settings alone.
      ...(!currentProject || overwrite ? LEAD_IDLE_DEFAULTS : {}),
      ...manifestProject,
      ...(currentProject ? {} : { ...snapshotArchiveSettings, strictPlanning: strictPlanning ?? "off", planning: snapshotPlanning ?? (records.some((record) => record.plan) ? "optional" : "off"), ...(planningChangedAt === undefined ? {} : { planningChangedAt, planningPrevious }), planFlagsInitialized: planFlagsInitialized ?? false }),
      statuses: settledStatuses,
      nextTaskNumber: Math.max(
        manifest.project.nextTaskNumber,
        currentProject?.nextTaskNumber ?? 1,
        maxNumber + 1,
      ),
    };
    // The planning status is settled on the proposed project, before the comparison and the merged-task validation: an older
    // snapshot without the Planning column still validates local cards in Planning, and preview and apply agree.
    const proposedPlanning = currentProject ? currentProject.planning : project.planning;
    if (planningOn({ planning: proposedPlanning })) {
      const policy = project.workflowPolicy ?? currentProject?.workflowPolicy;
      const ensured = ensurePlanningStatus({ statuses: project.statuses, workflowPolicy: policy });
      project.statuses = ensured.statuses;
      if (ensured.planningStatus !== null && getWorkflowPolicy({ workflowPolicy: policy }).planningStatus !== ensured.planningStatus)
        project.workflowPolicy = withPlanningStatus(policy, ensured.planningStatus) ?? undefined;
    }
    const resultingPolicy = project.workflowPolicy ?? currentProject?.workflowPolicy;
    plan("projects", dbRow(project), ["id"]);
    const labels = new Map(
      store.tasks.listLabels(projectId).map((label) => [label.id, label]),
    );
    if (manifest.gitSync) {
      const { postMergeBranches } = createGitSyncStore(db).config(projectId);
      plan("git_sync_projects", { project_id: projectId, payload: JSON.stringify({ ...manifest.gitSync, postMergeBranches }) }, ["project_id"]);
    }
    for (const record of records) for (const link of record.pullRequests ?? []) plan("task_pr_links", { task_id: record.task.id, identity: prIdentity(link), payload: JSON.stringify(link) }, ["task_id", "identity"]);
    for (const label of manifest.labels) {
      plan("labels", dbRow(label), ["id"], ["project_id"]);
      labels.set(label.id, label);
    }
    for (const template of manifest.templates)
      plan("description_templates", dbRow(template), ["id"], ["project_id"]);
    const merged = new Map(
      store.tasks.listTasks({ projectId }).map((task) => [task.id, task]),
    );
    const reclassified = new Set<string>();
    for (const record of records) merged.set(record.task.id, { ...record.task, progressKind: record.task.progressKind ?? null });
    if (currentProject) {
      const targetProject = { ...project, workflowPolicy: resultingPolicy };
      const statusIds = new Set([...(currentProject.statuses ?? DEFAULT_TASK_STATUSES).map(status => status.id), ...project.statuses.map(status => status.id)]);
      const completionRolesChanged = [...statusIds].some(status => completionClass(currentProject, status) !== completionClass(targetProject, status));
      for (const task of merged.values()) {
        const current = store.tasks.getTask(task.id);
        if (!current) continue;
        const refusal = dodCompletionRefusal(db, current, currentProject, targetProject, task.status);
        if (refusal) throw new Error(refusal);
        const field = dodMerges.get(task.id)?.field;
        if (field && isCompletion(targetProject, task.status) && !(current.status === task.status && isCompletion(currentProject, current.status)) && field.items.some(item => !item.checked))
          throw new Error(`${current.key}: Definition of done has unchecked items`);
        if (current.status !== task.status || completionRolesChanged) revokeDodOverrideGrants(db, task.id);
        if (current.status === task.status && !freezesDod(currentProject, current.status) && freezesDod(targetProject, task.status))
          reclassified.add(task.id);
      }
    }
    const numbers = new Set<number>();
    for (const task of merged.values()) {
      if (!project.statuses.some((status) => status.id === task.status))
        throw new Error(
          "Imported workflow removes a status used by retained tasks",
        );
      if (numbers.has(task.number))
        throw new Error(`Duplicate task number: ${task.number}`);
      numbers.add(task.number);
      const parent = task.parentTaskId ? merged.get(task.parentTaskId) : null;
      const epic = task.epicId ? merged.get(task.epicId) : null;
      if (task.type === "epic" && (task.parentTaskId || task.epicId))
        throw new Error(`Epic cannot have a parent: ${task.id}`);
      if (
        task.parentTaskId &&
        (!parent ||
          parent.id === task.id ||
          parent.type === "epic" ||
          parent.parentTaskId !== null)
      )
        throw new Error(`Invalid sub-task parent: ${task.id}`);
      if (task.epicId && (!epic || epic.type !== "epic" || task.parentTaskId))
        throw new Error(`Invalid epic link: ${task.id}`);
    }
    for (const record of records) {
      const { key: _key, labelIds, ...task } = record.task;
      const keptProof = new Set<string>();
      const hasLocalDod = readDod(db, task.id) !== null;
      const localComments = new Map(store.tasks.listComments(task.id).map(comment => [comment.id, comment]));
      if (labelIds.some((id) => !labels.has(id)))
        throw new Error(`Unknown task label: ${task.id}`);
      const current = store.tasks.getTask(task.id);
      const currentLabels = store.tasks
        .listTaskLabels(task.id)
        .map((link) => link.labelId)
        .sort();
      if (
        current &&
        !overwrite &&
        JSON.stringify(currentLabels) !== JSON.stringify([...labelIds].sort())
      )
        throw new Error(
          `Import conflict: task labels ${task.id}; use --overwrite`,
        );
      plan("tasks", dbRow({ ...task, ...(manifest.version < 16 ? { progressNote: null, progressUpdatedAt: null, progressUpdatedBy: null } : {}), progressKind: task.progressKind ?? null, archivedAt: task.archivedAt ?? null }), ["id"], ["project_id"]);
      for (const comment of record.comments) {
        const existing = localComments.get(comment.id);
        if (comment.decision && (comment.evidence || comment.kind === "system" || existing?.evidence || existing?.kind === "system")) throw new Error(`Cannot mark evidence or system comment as a decision: ${comment.id}`);
        if (existing && localProtectedProof.get(task.id)?.has(comment.id) && Boolean(existing.decision) !== Boolean(comment.decision)) throw new Error(`Cannot change the decision mark on protected proof comment: ${comment.id}`);
        if (existing && Boolean(existing.decision) !== Boolean(comment.decision) && !overwrite) throw new Error(`Import conflict: decision state ${comment.id}; use --overwrite`);
        const existingJournal = hasLocalDod && existing?.kind === "system" && existing.body.startsWith("Definition of done ") ? existing : undefined;
        if (existingJournal && JSON.stringify(existingJournal) !== JSON.stringify(comment)) throw new Error(`Conflicting Definition of done journal: ${_key}`);
        if (protectedProof.get(task.id)?.has(comment.id)) {
          const local = existing;
          if (local && JSON.stringify(local) !== JSON.stringify(comment)) {
            const { notifiedCount: _localCount, ...localProof } = local;
            const { notifiedCount: _incomingCount, ...incomingProof } = comment;
            if (JSON.stringify(localProof) === JSON.stringify(incomingProof)) continue;
            if (comment.kind === "agent" && isCompactedAgentBody(comment.id, comment.body)) { keptProof.add(comment.id); continue; }
            const { body: _localBody, ...localMetadata } = localProof;
            const { body: _incomingBody, ...incomingMetadata } = incomingProof;
            const metadata = JSON.stringify(incomingMetadata);
            const compact = compactedAgentBody(comment.id, comment.body);
            const normalizedFull = local.notifiedCount === comment.notifiedCount && JSON.stringify(localProof) === rewriteLegacyAttachmentLinks(JSON.stringify(incomingProof));
            if (!normalizedFull) {
              if (local.kind !== "agent" ||
                  (JSON.stringify(localMetadata) !== metadata && JSON.stringify(localMetadata) !== rewriteLegacyAttachmentLinks(metadata)) ||
                  compact === null || (compact !== local.body && rewriteLegacyAttachmentLinks(compact) !== local.body))
                throw new Error(`Conflicting Definition of done proof: ${_key}`);
              verifiedCompactProofUpgrades.add(comment.id);
            }
            verifiedProofUpgrades.add(comment.id);
          }
        }
        plan(
          "comments",
          dbRow({
            ...comment,
            decision: comment.decision ? 1 : 0,
            ...(verifiedProofUpgrades.has(comment.id) ? { notifiedCount: existing!.notifiedCount } : {}),
            evidence: comment.evidence
              ? JSON.stringify(comment.evidence)
              : null,
          }),
          ["id"],
          ["task_id"],
        );
      }
      for (const question of record.questions) {
        if (db.prepare<[string]>("SELECT 1 FROM plan_iteration_holds WHERE question_id=?").get(question.id))
          throw new Error("Import conflicts with a local plan iteration decision");
        plan(
          "task_questions",
          {
            id: question.id,
            task_id: task.id,
            payload: JSON.stringify(question),
          },
          ["id"],
          ["task_id"],
        );
      }
      for (const thread of record.threads)
        // Before v32 the snapshot says nothing about roles, so the local one stays; v32 carries the role, null included.
        plan("task_threads", dbRow(thread.role === undefined ? (({ role: _none, historicalLead: _kept, ...rest }) => rest)(thread) : { ...thread, historicalLead: thread.historicalLead ?? false }), ["id"], ["task_id"]);
      for (const lead of record.retiredLeads ?? [])
        plan("task_retired_leads", dbRow((({ role: _lead, historicalLead: _former, ...stored }) => stored)(lead)), ["task_id", "thread_id"]);
      for (const attachment of record.attachments) {
        if (attachment.commentId && keptProof.has(attachment.commentId)) continue;
        const staged = blobs.get(attachment.id)!;
        const current = store.tasks.getAttachment(attachment.id);
        if (attachment.commentId && protectedProof.get(task.id)?.has(attachment.commentId) && current) {
          const { blobPath: _path, ...localMetadata } = current;
          const { sha256: _hash, ...incomingMetadata } = attachment;
          const canonical = (value: object) => JSON.stringify(value, Object.keys(value).sort());
          const localValue = canonical(localMetadata);
          const incomingValue = canonical(incomingMetadata);
          if (staged.previousHash !== attachment.sha256 || (localValue !== incomingValue &&
              !(verifiedCompactProofUpgrades.has(attachment.commentId) && localValue === rewriteLegacyAttachmentLinks(incomingValue))))
            throw new Error(`Conflicting Definition of done proof attachment: ${_key}`);
        }
        if ((current?.blobPath ?? null) !== staged.previousPath)
          throw new Error(
            `Attachment changed during import: ${attachment.id}; retry`,
          );
        if (current && staged.previousHash !== attachment.sha256 && !overwrite)
          throw new Error(
            `Import conflict: attachment content ${attachment.id}; use --overwrite`,
          );
        const { sha256: _sha256, ...metadata } = attachment;
        const blobPath =
          current && staged.previousHash === attachment.sha256
            ? current.blobPath
            : staged.path;
        plan(
          "attachments",
          dbRow({ ...metadata, blobPath }),
          ["id"],
          ["task_id", "comment_id"],
        );
      }
      for (const alias of record.aliases) {
        const existingTarget = store.tasks.getTaskByKey(
          `${alias.prefix}-${alias.number}`,
        );
        if (
          existingTarget &&
          existingTarget.id !== task.id &&
          !merged.has(existingTarget.id)
        )
          throw new Error(
            `Alias belongs to another project: ${alias.prefix}-${alias.number}`,
          );
        const target = [...merged.values()].find(
          (candidate) =>
            `${project.prefix}-${candidate.number}` ===
            `${alias.prefix}-${alias.number}`,
        );
        if (target && target.id !== task.id)
          throw new Error(
            `Alias conflicts with a live task key: ${alias.prefix}-${alias.number}`,
          );
        plan(
          "task_key_aliases",
          { prefix: alias.prefix, number: alias.number, task_id: task.id },
          ["prefix", "number"],
          ["task_id"],
        );
      }
    }
    db.pragma("defer_foreign_keys = ON");
    // The links this import confirms: a plan-debt trigger, unless the same link was confirmed here already.
    const confirmedNow = (payload: string | undefined) => { const link = payload ? prLinkSchema.parse(JSON.parse(payload)) : null; return Boolean(link?.confirmed && !link.excluded); };
    const newlyConfirmed = changes.filter(({ table, row }) => table === "task_pr_links" && confirmedNow(row.payload as string) && !confirmedNow(db.prepare<[SqlValue, SqlValue], { payload: string }>("SELECT payload FROM task_pr_links WHERE task_id=? AND identity=?").get(row.task_id!, row.identity!)?.payload))
      .map(({ row }) => ({ taskId: row.task_id as string, identity: row.identity as string }));
    // A PR-link insert must see its task: the history trigger derives the project from it.
    // A lead is written after every other attachment, so a lead handed from one session to another never meets the one-lead index half-way.
    const lastly = (change: (typeof changes)[number]) => change.table === "task_pr_links" ? 2 : change.table === "task_threads" && change.row.role === "lead" && !change.row.historical_lead ? 1 : 0;
    const orderedChanges = [...changes].sort((a, b) => lastly(a) - lastly(b));
    const statusChanges: Array<{ taskId: string; status: string }> = [];
    // Local authority is never carried by an import: a created-card record of either end of an imported card is voided before the records apply, so an imported lead or move cannot leave a usable one.
    const voidRecord = db.prepare<[string, string, string]>("UPDATE card_provenance SET voided_at = COALESCE(voided_at, ?) WHERE source_id = ? OR target_id = ?");
    const voidedAt = new Date().toISOString();
    for (const record of records) voidRecord.run(voidedAt, record.task.id, record.task.id);
    for (const { table, row, keys } of orderedChanges) {
      if (table === "comments") {
        const current = db.prepare<[SqlValue], { body: string; decision: number }>("SELECT body,decision FROM comments WHERE id=?").get(row.id!);
        if (current && (current.body !== row.body || current.decision !== row.decision)) db.prepare("DELETE FROM decision_deliveries WHERE comment_id=?").run(row.id!);
      }
      if (table === "tasks" && typeof row.id === "string" && typeof row.status === "string") {
        const current = db.prepare<[string], { status: string; description: string }>("SELECT status,description FROM tasks WHERE id=?").get(row.id);
        // The local edit attribution belongs to the description it wrote, not to the imported one.
        if (current && current.description !== row.description) db.prepare("UPDATE tasks SET description_edited_at=NULL, description_edited_by=NULL, description_edited_after_approval=NULL WHERE id=?").run(row.id);
        if (current && current.status !== row.status) {
          endPauses(db, row.id, "status_change", "import");
          statusChanges.push({ taskId: row.id, status: row.status });
        }
      }
      // An overwrite that gives a link id to another thread must not keep the local authority to archive it.
      const previousThread = table === "task_threads" ? db.prepare<[SqlValue], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE id = ?").get(row.id!)?.thread_id : undefined;
      const replacedLink = previousThread !== undefined && previousThread !== row.thread_id;
      const columns = Object.keys(row);
      const updates = columns.filter((key) => !keys.includes(key));
      try {
        db.prepare<SqlValue[]>(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT (${keys.join(", ")}) DO UPDATE SET ${updates.map((key) => `${key} = excluded.${key}`).join(", ")}`,
        ).run(...columns.map((key) => row[key]!));
      } catch (error) {
        if (table === "task_threads" && error instanceof Error && /UNIQUE constraint failed: task_threads\.task_id/.test(error.message))
          throw new Error(`Import conflict: ${String(row.task_id)} would have two current lead sessions; clear the local lead or import a snapshot that keeps it`);
        throw error;
      }
      if (replacedLink) db.prepare<[SqlValue]>("UPDATE task_threads SET created_for_task = 0, link_origin = NULL WHERE id = ?").run(row.id!);
    }
    for (const [taskId, merge] of dodMerges) {
      const hadField = readDod(db, taskId) !== null;
      db.prepare("INSERT INTO task_dod(task_id,frozen) VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET frozen=excluded.frozen").run(taskId, Number(merge.field.frozen));
      db.prepare("DELETE FROM task_dod_items WHERE task_id=?").run(taskId);
      const insert = db.prepare("INSERT INTO task_dod_items(id,task_id,position,text,checked) VALUES (?,?,?,?,?)");
      merge.field.items.forEach((item, index) => insert.run(item.id, taskId, index, item.text, Number(item.checked)));
      const order = db.prepare("UPDATE comments SET dod_order=? WHERE id=? AND task_id=?");
      merge.field.journalIds.forEach((id, index) => order.run(index + 1, id, taskId));
      if (merge.mutation) revokeDodOverrideGrants(db, taskId);
      for (const id of merge.changed) revokeDodCheckGrants(db, taskId, { itemId: id });
      const task = merged.get(taskId);
      if (!hadField && task && freezesDod({ ...project, workflowPolicy: resultingPolicy }, task.status)) db.prepare("UPDATE task_dod SET frozen=1 WHERE task_id=?").run(taskId);
    }
    for (const taskId of reclassified) db.prepare("UPDATE task_dod SET frozen=1 WHERE task_id=?").run(taskId);
    for (const record of records) {
      const before = priorSessions.get(record.task.id)!;
      const after = sessionState(record.task.id);
      for (const holder of new Set([...before.keys(), ...after.keys()]))
        if (before.get(holder) !== after.get(holder)) revokeDodCheckGrants(db, record.task.id, { holder });
    }
    for (const record of records) for (const id of protectedProof.get(record.task.id) ?? []) {
      const proof = store.tasks.listComments(record.task.id).find(comment => comment.id === id);
      if (!proof) throw new Error(`Unresolved Definition of done proof: ${record.task.key}`);
      assertNoSecretsInValue(proof, "Definition of done proof");
      for (const attachment of store.tasks.listAttachmentsForComment(id)) assertNoSecretsInValue(attachment, "Definition of done proof attachment");
    }
    // A session that is attached after the merge is live, so a retired record of it (local or imported) would be a second line for it.
    for (const record of records)
      db.prepare<[string]>("DELETE FROM task_retired_leads WHERE task_id = ? AND thread_id IN (SELECT thread_id FROM task_threads WHERE task_id = task_retired_leads.task_id)").run(record.task.id);
    // v32: the snapshot's custom catalog replaces the local one; a snapshot without it leaves the local catalog and every local role alone.
    if (manifest.sessionRoles !== undefined) writeCatalog(db, projectId, manifest.sessionRoles, sessionRoleCatalog(db, projectId).revision);
    // Validated against what the merge leaves behind: a kept local question may point at one the archive replaced. The whole tracker's
    // graph is read once, because a chain across cards ties two cards together and either end may be local. Only the questions this
    // archive carries are held to its version; a local link between two cards that the archive does not touch stays as it is.
    const incomingQuestions = new Set(records.flatMap((record) => record.questions.map((question) => question.id)));
    assertSupersessionLinks(
      db.prepare<[string], { payload: string; task_id: string }>("SELECT q.payload, q.task_id FROM task_questions q JOIN tasks t ON t.id = q.task_id WHERE t.project_id = ?")
        .all(projectId).map((row) => ({ ...questionSchema.parse(JSON.parse(row.payload)), taskId: row.task_id })),
      { crossCard: (question) => manifest.version >= 31 || !incomingQuestions.has(question.id) },
    );
    // The held checks are derived data, so they are rebuilt from what the import leaves behind rather than exported.
    for (const record of records) refreshCheckFlow(db, record.task.id);
    for (const record of records)
      if (record.activityHistory)
        db.prepare<[string]>("INSERT OR IGNORE INTO task_activity_history(task_id) VALUES (?)").run(record.task.id);
    // validateArchive already checks the complete, project-local graph; never traverse it once per edge.
    for (const record of records) if (record.dependencies !== undefined)
      db.prepare<[string]>("DELETE FROM task_dependencies WHERE task_id=?").run(record.task.id);
    const insertDependency = db.prepare<[string, string]>("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?, ?)");
    for (const record of records) for (const blocker of record.dependencies ?? []) insertDependency.run(record.task.id, blocker);
    for (const record of records) if (relatedOf(record) !== undefined)
      db.prepare<[string]>("DELETE FROM task_relations WHERE task_id=?").run(record.task.id);
    const insertRelation = db.prepare<[string, string]>("INSERT INTO task_relations(task_id, related_task_id) VALUES (?, ?)");
    for (const record of records) for (const other of relatedOf(record) ?? []) insertRelation.run(record.task.id, other);
    for (const record of records) {
      const imported = planOf(record);
      if (imported === undefined) continue;
      // A card that arrives with a plan is no longer on the fast path, whatever the local record said.
      if (imported) removeExemption(db, record.task.id);
      const local = plans.capture(record.task.id);
      if (planKey(local && archivePlanSchema.parse(local)) !== planKey(imported)) {
        // An older-format import of the same text and version keeps the review binding of its pending attempt.
        const bound = manifest.version < 20 && local && imported && plans.captureReviews(record.task.id).some((review) => review.outcome === "pending");
        if (!imported) { plans.restore(record.task.id, null, true); continue; }
        const keptReview = bound && local ? { state: local.state, reviewer: local.reviewer, reviewVersion: local.reviewVersion } : {};
        // A snapshot before v28 has no approved versions: they are derived from its plan and the review history that stays after the import.
        // A v28 one marks a pending scope change by its confirming question, which becomes the time of the approval; its recap is unconfirmed.
        const noRecap = { recapBody: null, recapRevision: 0, recapUpdatedAt: null, recapUpdatedBy: null, recapAckRevision: null, recapAckAt: null, recapAckBy: null, recapFirstAckAt: null, recapBaselineBody: null };
        const approved = manifest.version >= 29
          ? {
              approvedVersion: imported.approvedVersion ?? null, approvedAt: imported.approvedAt ?? null, firstApprovedVersion: imported.firstApprovedVersion ?? null,
              scopeChangedAt: imported.scopeChangedAt ?? null, recapBody: imported.recapBody ?? null, recapRevision: imported.recapRevision ?? 0, recapUpdatedAt: imported.recapUpdatedAt ?? null,
              recapUpdatedBy: imported.recapUpdatedBy ?? null, recapAckRevision: imported.recapAckRevision ?? null, recapAckAt: imported.recapAckAt ?? null, recapAckBy: imported.recapAckBy ?? null, recapFirstAckAt: imported.recapFirstAckAt ?? null,
              recapBaselineBody: imported.recapBaselineBody ?? null,
            }
          : manifest.version === 28
            ? { approvedVersion: imported.approvedVersion ?? null, approvedAt: imported.approvedAt ?? null, firstApprovedVersion: imported.firstApprovedVersion ?? null, scopeChangedAt: imported.scopeQuestionId ? (imported.approvedAt ?? new Date().toISOString()) : null, ...noRecap }
            : { ...deriveApprovedVersions({ state: keptReview.state ?? imported.state, version: imported.version, updatedAt: imported.updatedAt }, reviewsOf(record) ?? plans.captureReviews(record.task.id)), scopeChangedAt: null, ...noRecap };
        plans.restore(record.task.id, { ...imported, ...keptReview, ...approved }, true);
        if (localTaskIds.has(record.task.id) && approved.approvedVersion != null &&
            (local?.approvedVersion !== approved.approvedVersion || local.approvedAt !== approved.approvedAt)) newApprovals.add(record.task.id);
      }
    }
    for (const taskId of newApprovals) db.prepare("UPDATE task_dod SET frozen=1 WHERE task_id=?").run(taskId);
    // v33 carries the record of every card that has one, so a card without it has none; an older snapshot leaves the local records alone.
    if (manifest.version >= 33)
      for (const record of records) {
        removeExemption(db, record.task.id);
        // A card that keeps a local plan after the import is no longer on the fast path.
        if (record.planExemption && !hasPlan(db, record.task.id)) writeExemption(db, record.task.id, record.planExemption);
      }
    for (const record of records) {
      const imported = notesOf(record);
      if (imported !== undefined && JSON.stringify(localNotes(record.task.id)) !== JSON.stringify(imported)) planNotes.restore(record.task.id, imported);
    }
    for (const record of records) {
      const imported = recapNotesOf(record);
      if (imported === undefined || JSON.stringify(localRecapNotes(record.task.id)) === JSON.stringify(imported)) continue;
      const revision = db.prepare<[string], { recap_revision: number }>("SELECT recap_revision FROM task_plans WHERE task_id = ?").get(record.task.id)?.recap_revision ?? 0;
      recapNotes.restore(record.task.id, imported, revision);
    }
    // Staffing history is imported as closed rounds for a card with no local staffing records; a local record is never replaced, and nothing here can queue a session.
    for (const record of records) if (record.staffing) restoreStaffing(db, record.task.id, record.staffing);
    for (const record of records) {
      const imported = reviewsOf(record);
      if (imported !== undefined && JSON.stringify(localReviews(record.task.id)) !== JSON.stringify(imported)) plans.restoreReviews(record.task.id, imported);
    }
    if (manifest.gitSync) db.prepare<[string]>("DELETE FROM git_pr_snapshots WHERE project_id=?").run(projectId);
    for (const { task } of records) {
      const currentIds = store.tasks
        .listTaskLabels(task.id)
        .map((link) => link.labelId)
        .sort();
      if (
        JSON.stringify(currentIds) === JSON.stringify([...task.labelIds].sort())
      )
        continue;
      db.prepare<[string]>("DELETE FROM task_labels WHERE task_id = ?").run(
        task.id,
      );
      for (const labelId of task.labelIds)
        db.prepare<[string, string]>(
          "INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)",
        ).run(task.id, labelId);
    }
    // After the archive's own comments are restored: one history entry for each card whose status the import changed.
    const importedProject = store.tasks.getProject(projectId)!;
    const importedStatuses = importedProject.statuses;
    for (const { taskId, status } of statusChanges) {
      transitionDod(db, importedProject, taskId, status);
      store.tasks.createComment({ taskId, kind: "system", authorName: "Work Board", body: `Status changed to ${statusLabel(status, importedStatuses)} by Work Board (archive import)` });
    }
    for (const record of records) if (readDod(db, record.task.id)) assertCardOrdinaryBudget(bb, store, record.task.id);
    if (manifest.version >= 45) for (const record of records) {
      const local = contextPackHistory(db, record.task.id);
      for (const item of record.contextPacks ?? []) if (item.version > local.length) {
        db.prepare("INSERT INTO task_context_pack_versions(task_id,version,created_at,author,payload) VALUES(?,?,?,?,?)").run(record.task.id, item.version, item.createdAt, JSON.stringify(item.author), JSON.stringify(item.pack));
      }
    }
    // Tasks, policy and plans are all written: settle plan-debt episodes now, so a scan never sees a stale one, then record the new confirmations against them.
    syncProjectPlanDebt(db, projectId);
    for (const { taskId, identity } of newlyConfirmed) if (recordPlanDebtEvent(db, taskId, `pr:${identity}`)) confirmedLinks = true;
  });
  if (confirmedLinks) void planDebtService(bb, store.tasks).drain();
}
