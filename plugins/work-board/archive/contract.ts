import { archivedGitSyncConfigSchema, prLinkSchema, prIdentity } from "../shared/git-sync";
import { isSafeExemptionRecord } from "../plan-exemption/record";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses.js";
import { workflowPolicySchema } from "../shared/workflow-policy.js";
import { z } from "zod";
import { RECAP_NOTES_ARCHIVE_VERSION, recapNoteRecordProblem } from "../shared/recap-notes";
import { archiveStaffingSchema, assertStaffingArchive, staffingRecordProblem, STAFFING_V2_ARCHIVE_VERSION, STAFFING_ARCHIVE_VERSION, STAFFING_SUCCESSOR_ARCHIVE_VERSION } from "./staffing/archive";
import {
  attachmentSchema,
  commentSchema,
  folderSchema,
  idSchema,
  labelSchema,
  projectSchema,
  PROJECT_PREFIX_PATTERN,
  taskSchema,
  retiredLeadSchema,
  taskThreadSchema,
  questionSchema,
  templateSchema,
  RECAP_MAX_BYTES,
  planAuthorSchema,
  planStateSchema,
  planVersionSchema,
  planNoteSchema,
  recapNoteSchema,
  planReviewerSchema,
  planReviewSchema,
} from "../shared/contract";
import { PLAN_FORMATS } from "../shared/plan";
import { roleKeySchema, sessionRoleSchema } from "../shared/session-roles";
import { normalizeCatalog } from "../session-roles/catalog";
import { assertSupersessionLinks } from "../shared/questions";
import { MAX_ATTACHMENT_SIZE_BYTES } from "../shared/attachments";
import { scheduleRunSchema, scheduleSchema, scheduleSourceSchema } from "../shared/scheduled";
import { archiveDodSchema, dodRecordProblem } from "./historical-dod";
import { normalizeDodItems } from "../dod/text";
import { validateDodJournal } from "./dod-replay";
import { isCompactDodNote } from "../dod/journal";

export const ANSWERED_WITHDRAWAL_ARCHIVE_VERSION = 37;
export { STAFFING_ARCHIVE_VERSION };

export const archiveProjectSchema = z
  .object({
    format: z.enum(["bb-work-board", "bb-agent-board", "bb-tasks-plus"]),
    version: z.union([
      z.literal(1),
      z.literal(2),
      z.literal(3),
      z.literal(4),
      z.literal(5),
      z.literal(6),
      z.literal(7),
      z.literal(8),
      z.literal(9),
      z.literal(10),
      z.literal(11),
      z.literal(12),
      z.literal(13),
      z.literal(14),
      z.literal(15),
      z.literal(16),
      z.literal(17),
      z.literal(18),
      z.literal(19),
      z.literal(20),
      z.literal(21),
      z.literal(22),
      z.literal(23),
      z.literal(24),
      z.literal(25),
      z.literal(26),
      z.literal(27),
      z.literal(28),
      z.literal(29),
      z.literal(30),
      z.literal(31),
      z.literal(32),
      z.literal(33),
      z.literal(34),
      z.literal(35),
      z.literal(36),
      z.literal(ANSWERED_WITHDRAWAL_ARCHIVE_VERSION),
      z.literal(STAFFING_ARCHIVE_VERSION),
      z.literal(STAFFING_V2_ARCHIVE_VERSION),
      z.literal(STAFFING_SUCCESSOR_ARCHIVE_VERSION),
      z.literal(42),
      z.literal(43),
      z.literal(44),
      z.literal(45),
      z.literal(46),
      z.literal(47),
      z.literal(48),
    ]),
    // `specLabels` and the removed settings below are read and ignored, as is `workflowPolicy.readyStatus`.
    project: projectSchema.omit({ maxPlanIterations: true, ownerLanguage: true, planExemptionPolicy: true, maxAgentCommentKb: true }).extend({ workflowPolicy: workflowPolicySchema.extend({ readyStatus: z.unknown().optional() }).transform(({ readyStatus: _ready, ...policy }) => policy).optional(), specLabels: z.array(z.string()).optional(), checkReceipt: z.unknown().optional(), checkReadiness: z.unknown().optional(), doneRequiresReview: z.unknown().optional(), doneFromStatuses: z.unknown().optional(), staleIdleMinutes: z.unknown().optional(), statusNotifications: z.unknown().optional(), strictPlanning: z.unknown().optional(), leadIdleNotices: z.unknown().optional(), archiveThreadsOnClose: z.unknown().optional() }).transform(({ checkReceipt: _receipt, checkReadiness: _readiness, doneRequiresReview: _review, doneFromStatuses: _statuses, staleIdleMinutes: _idle, statusNotifications: _notifications, strictPlanning: _strict, leadIdleNotices: _notices, archiveThreadsOnClose: _archiveThreads, ...project }) => project),
    gitSync: archivedGitSyncConfigSchema.optional(),
    folders: z.array(folderSchema),
    labels: z.array(labelSchema),
    taskIds: z.array(idSchema),
    templates: z.array(templateSchema).default([]),
    // v13: portable schedule definitions, task provenance and retained run history (never live queue state).
    schedules: z.array(scheduleSchema).optional(),
    scheduleSources: z.array(scheduleSourceSchema).optional(),
    scheduleRuns: z.array(scheduleRunSchema).optional(),
    // v32: the project's custom session role catalog; omitted, the importing project keeps its own.
    sessionRoles: z.array(sessionRoleSchema).optional(),
  })
  .strict();

/** v18: the current plan and every version with its full body. */
export const archivePlanSchema = z
  .object({
    format: z.enum(PLAN_FORMATS),
    version: z.number().int().min(1),
    body: z.string(),
    state: planStateSchema,
    updatedAt: z.string(),
    updatedBy: planAuthorSchema,
    /** v20: who approves the plan; older archives and plans have the owner. */
    reviewer: planReviewerSchema.default({ kind: "owner", threadId: null }),
    reviewVersion: z.number().int().min(1).nullable().default(null),
    /** v28: the version the plan was last approved at, and the one of its first approval; null before the first approval. */
    approvedVersion: z.number().int().min(1).nullable().optional(),
    approvedAt: z.string().nullable().optional(),
    /** v28 only: the confirming understanding question of an accepted scope edit awaiting approval; it became `scopeChangedAt` in v29. */
    scopeQuestionId: z.string().nullable().optional(),
    firstApprovedVersion: z.number().int().min(1).nullable().optional(),
    /** v29 and v30: the first scope change since the current approval. */
    scopeChangedAt: z.string().nullable().optional(),
    /** v29 only: the owner's confirmation of the `## Recap` section (its text hash, version, time and name), its first time and the open request for it. An import maps them to the v30 fields. */
    recapConfirmedHash: z.string().nullable().optional(),
    recapConfirmedVersion: z.number().int().min(1).nullable().optional(),
    recapConfirmedAt: z.string().nullable().optional(),
    recapConfirmedBy: z.string().nullable().optional(),
    recapFirstConfirmedAt: z.string().nullable().optional(),
    recapRequestedVersion: z.number().int().min(1).nullable().optional(),
    recapRequestedBy: z.string().nullable().optional(),
    /** v30: the Recap field (text, revision, who set it and when), the owner's acknowledgement of a revision, and the first acknowledgement. */
    recapBody: z.string().nullable().optional(),
    recapRevision: z.number().int().min(0).optional(),
    recapUpdatedAt: z.string().nullable().optional(),
    recapUpdatedBy: z.string().nullable().optional(),
    recapAckRevision: z.number().int().min(1).nullable().optional(),
    recapAckAt: z.string().nullable().optional(),
    recapAckBy: z.string().nullable().optional(),
    recapFirstAckAt: z.string().nullable().optional(),
    /**
     * v34, written only for a plan that has any of them: the revision the owner explicitly approved while the Recap gate was on (never filled from an
     * acknowledgement), the refresh a scope change owes the Recap, and the owner's request for changes to one revision. Absent means none, never an approval.
     */
    recapGateApprovedRevision: z.number().int().min(1).nullable().optional(),
    recapGateApprovedAt: z.string().nullable().optional(),
    recapGateApprovedBy: z.string().nullable().optional(),
    recapRefreshRequired: z.boolean().optional(),
    recapChangesRevision: z.number().int().min(1).nullable().optional(),
    recapChangesComment: z.string().nullable().optional(),
    recapChangesAt: z.string().nullable().optional(),
    recapChangesBy: z.string().nullable().optional(),
    /** v35: the text of the acknowledged Recap revision (`recapAckRevision`), null when it is not held; older snapshots infer it from the current body. */
    recapBaselineBody: z.string().nullable().optional(),
    versions: z.array(planVersionSchema.extend({ body: z.string() }).strict()).min(1),
  })
  .strict();

/** v19: a note on the plan (v20 adds who wrote it); the task record that holds it replaces `taskId`. */
export const archivePlanNoteSchema = planNoteSchema.omit({ taskId: true });
/** v34: an owner's note on the Recap; written only for a card that has some. */
export const archiveRecapNoteSchema = recapNoteSchema.omit({ taskId: true });

export const archiveTaskSchema = z
  .object({
    task: taskSchema.omit({ planExemption: true, source: true }).extend({
      progressKind: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).nullable().optional(),
      ordinaryVisible: z.boolean().optional(),
      scheduledRole: z.enum(["template", "recurring_run", "one_time_run"]).optional(),
    }).transform(({ ordinaryVisible, scheduledRole, ...task }) => task),
    activityHistory: z.boolean().optional(),
    dependencies: z.array(idSchema).optional(),
    /** v15: related tasks stored on the pair's smaller task ID. */
    related: z.array(idSchema).optional(),
    // `ownerThreadId` was the recipient of the removed PR messages; it is read and ignored.
    pullRequests: z.array(z.preprocess((link) => {
      if (!link || typeof link !== "object") return link;
      const { ownerThreadId: _owner, ...kept } = link as Record<string, unknown>;
      return kept;
    }, prLinkSchema)).optional(),
    comments: z.array(commentSchema),
    dod: archiveDodSchema.optional(),
    definitionOfDone: z.object({
      frozen: z.boolean(),
      items: z.array(z.object({ id: z.string().uuid(), text: z.string(), checked: z.boolean() }).strict()).min(1).max(10),
      journalIds: z.array(idSchema),
    }).strict().optional(),
    questions: z.array(questionSchema).default([]),
    /** v18: null when the task has no plan. */
    plan: archivePlanSchema.nullable().optional(),
    /** v19: the owner's notes on the plan, by number. */
    planNotes: z.array(archivePlanNoteSchema).optional(),
    /** v34: the owner's notes on the Recap, by number; absent for a card with none. Send receipts are local and never exported. */
    recapNotes: z.array(archiveRecapNoteSchema).optional(),
    /** v38: the card's staffing rounds, log, confirmed launches and outcomes; absent for a card with none. Historical: an import never starts a session from it. */
    staffing: archiveStaffingSchema.optional(),
    /** v20: every review attempt of the plan, oldest first. */
    planReviews: z.array(planReviewSchema).optional(),
    /** v45 to 0.271: Context Pack history. Read so that such an archive still opens, then dropped: nothing stores or exports it. */
    contextPacks: z.unknown().optional(),
    attachments: z.array(
      attachmentSchema
        .extend({
          mime: z
            .string()
            .regex(
              /^(application|audio|font|image|message|model|multipart|text|video)\/[!#$&^_.+\-A-Za-z0-9]+$/,
            )
            .refine((value) => !/[\r\n]/.test(value)),
          fileName: z
            .string()
            .min(1)
            .refine((value) => !/[\x00-\x1f\x7f]/.test(value)),
          sizeBytes: z.number().int().min(0).max(MAX_ATTACHMENT_SIZE_BYTES),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict()
        .refine(
          (attachment) =>
            !attachment.isImage ||
            [
              "image/png",
              "image/jpeg",
              "image/gif",
              "image/webp",
              "image/avif",
            ].includes(attachment.mime),
          "Inline attachments must use a raster image MIME type",
        ),
    ),
    // v32: `role` is the attachment's role key, kept even when no catalog lists it, and `historicalLead` marks a lead another session replaced; before v32 a thread carries neither.
    threads: z.array(taskThreadSchema.omit({ role: true, historicalLead: true }).extend({ role: roleKeySchema.nullable().optional(), historicalLead: z.boolean().optional() }).strict()),
    // v32: leads whose link automatic cleanup removed (history only), written only for a task that has some; a snapshot without the field leaves the local ones alone.
    retiredLeads: z.array(retiredLeadSchema).optional(),
    // v33: the card's plan exemption record, written only for a card that has one (a card with a plan never has one); the project policy is local and not exported.
    planExemption: z.object({ reason: z.string(), byThreadId: z.string(), at: z.string() }).strict().optional(),
    aliases: z.array(
      z
        .object({
          prefix: z.string().regex(PROJECT_PREFIX_PATTERN),
          number: z.number().int().positive(),
        })
        .strict(),
    ),
  })
  .strict();

export type ArchiveProject = z.infer<typeof archiveProjectSchema>;
export type ArchiveTask = z.infer<typeof archiveTaskSchema>;
export interface ProjectArchive {
  manifest: ArchiveProject;
  records: ArchiveTask[];
}

export function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function unique(ids: readonly string[], label: string) {
  if (new Set(ids).size !== ids.length)
    throw new Error(`Duplicate ${label} in archive`);
}

// Schedules must own their template task; sources and runs are provenance and may outlive their schedule.
function validateScheduled({ manifest, records }: ProjectArchive): void {
  const { schedules = [], scheduleSources: sources = [], scheduleRuns: runs = [] } = manifest;
  if (manifest.version >= 25 && (manifest.schedules || manifest.scheduleSources || manifest.scheduleRuns)) throw new Error(`Schedule history is unsupported in archive v${manifest.version}`);
  if (manifest.version < 13) {
    if (schedules.length || sources.length || runs.length) throw new Error("Scheduled tasks require archive v13");
    return;
  }
  const projectId = manifest.project.id;
  const tasks = new Map(records.map(record => [record.task.id, record.task]));
  unique(schedules.map(schedule => schedule.id), "schedule ID");
  unique(schedules.map(schedule => schedule.templateTaskId), "schedule template task");
  unique(sources.map(source => source.taskId), "scheduled source task");
  unique(sources.flatMap(source => source.runId ? [source.runId] : []), "scheduled source run");
  unique(sources.flatMap(source => source.occurrenceKey === null ? [] : [`${source.scheduleId}\n${source.occurrenceKey}`]), "scheduled source occurrence");
  unique(runs.map(run => run.id), "schedule run ID");
  unique(runs.map(run => `${run.scheduleId}\n${run.occurrenceKey}`), "schedule run occurrence");
  const sourceByTask = new Map(sources.map(source => [source.taskId, source]));
  const runById = new Map(runs.map(run => [run.id, run]));
  for (const schedule of schedules) {
    const template = sourceByTask.get(schedule.templateTaskId);
    if (schedule.projectId !== projectId || !tasks.has(schedule.templateTaskId)) throw new Error(`Invalid schedule project or template task: ${schedule.id}`);
    if (template?.role !== "template" || template.scheduleId !== schedule.id) throw new Error(`Schedule template source does not match: ${schedule.id}`);
  }
  const scheduleIds = new Set(schedules.map(schedule => schedule.id));
  for (const source of sources) {
    if (!tasks.has(source.taskId)) throw new Error(`Scheduled source references an unknown task: ${source.taskId}`);
    if (source.role === "template") {
      const schedule = schedules.find(candidate => candidate.id === source.scheduleId);
      if (!scheduleIds.has(source.scheduleId) || schedule?.templateTaskId !== source.taskId || source.occurrenceKey !== null || source.runId !== null)
        throw new Error(`Invalid template source: ${source.taskId}`);
    } else if (source.occurrenceKey === null) throw new Error(`Scheduled result source needs an occurrence key: ${source.taskId}`);
    const run = source.runId ? runById.get(source.runId) : undefined;
    if (run && (run.scheduleId !== source.scheduleId || run.occurrenceKey !== source.occurrenceKey || (run.taskId !== null && run.taskId !== source.taskId)))
      throw new Error(`Scheduled source does not match its run: ${source.taskId}`);
  }
  for (const run of runs) {
    if (run.projectId !== projectId) throw new Error(`Schedule run belongs to another project: ${run.id}`);
    if (run.taskId === null) continue;
    const source = sourceByTask.get(run.taskId);
    if (!tasks.has(run.taskId) || source?.scheduleId !== run.scheduleId || source.role === "template")
      throw new Error(`Schedule run references an invalid task: ${run.id}`);
  }
}

/**
 * Supersede links. Up to v30 a chain stays on one card; v31 lets a check replaced across cards link two cards of this tracker,
 * so it validates the whole archive as one graph: each question once, on its own card, linked back by the other end.
 */
function validateQuestionLinks({ manifest, records }: ProjectArchive): void {
  const all = records.flatMap((record) => record.questions);
  if (manifest.version >= 31) {
    unique(all.map((question) => question.id), "question ID");
    for (const record of records)
      if (record.questions.some((question) => question.taskId !== record.task.id)) throw new Error(`A question of ${record.task.id} belongs to another task`);
  }
  assertSupersessionLinks(all, { crossCard: () => manifest.version >= 31 });
  // Staffing history: a round or confirmed attempt id must belong to one card of the archive.
  assertStaffingArchive(records);
}

export function validateArchive(archive: ProjectArchive): void {
  const { manifest, records } = archive;
  validateScheduled(archive);
  const projectId = manifest.project.id;
  const taskIds = new Set(manifest.taskIds);
  const incoming = new Map(manifest.taskIds.map(id => [id, 0]));
  const successors = new Map<string, string[]>();
  if (manifest.version < 28 && manifest.project.specLabels !== undefined)
    throw new Error("Strict planning requires archive v28");
  if (manifest.version < 32 && manifest.sessionRoles !== undefined) throw new Error("Session roles require archive v32");
  if (manifest.version < 47 && manifest.project.leadIdleMinutes !== undefined)
    throw new Error("Stopped-lead reminder settings require archive v47");
  if (manifest.sessionRoles !== undefined) normalizeCatalog(manifest.sessionRoles);
  unique(records.flatMap(record => record.definitionOfDone?.items.map(item => item.id) ?? []), "Definition of done item ID");
  for (const record of records) {
    if (manifest.version < 44 && record.task.progressKind != null) throw new Error("Typed Current state requires archive v44");
    if (record.dod && manifest.version !== 42) throw new Error("Historical versioned DoD record requires archive v42");
    if (record.definitionOfDone && manifest.version < 43) throw new Error("Definition of done requires archive v43");
    if (record.dod && record.definitionOfDone) throw new Error("Mixed Definition of done records");
    if (manifest.version < 48 && record.comments.some(comment => comment.kind === "system" && isCompactDodNote(comment.body))) throw new Error("Compact Definition of done notes require archive v48");
    if (record.dod) {
      const problem = dodRecordProblem(record.dod);
      if (problem) throw new Error(`${problem} (${record.task.id})`);
    }
    if (record.definitionOfDone) {
      if (record.task.type === "epic") throw new Error("An epic cannot have Definition of done");
      const field = record.definitionOfDone;
      const texts = normalizeDodItems(field.items.map(item => item.text));
      if (texts.some((text, i) => text !== field.items[i]!.text)) throw new Error("Definition of done item text is not normalized");
      unique(field.journalIds, "Definition of done journal ID");
      const journal = record.comments.filter(comment => comment.kind === "system" && comment.body.startsWith("Definition of done "));
      if (journal.length !== field.journalIds.length || field.journalIds.some(id => !journal.some(comment => comment.id === id && comment.taskId === record.task.id))) throw new Error("Invalid Definition of done journal IDs");
      const byId = new Map(journal.map(comment => [comment.id, comment]));
      validateDodJournal(field.journalIds.map(id => byId.get(id)!), field.items);
    }
    if (manifest.version < 46 && record.comments.some(comment => comment.decision)) throw new Error("Decision comments require archive v46");
    if (record.comments.some(comment => comment.decision && (comment.kind === "system" || comment.evidence))) throw new Error("A decision cannot be a system or evidence comment");
    if (manifest.version < 32 && record.threads.some((thread) => thread.role !== undefined || thread.historicalLead !== undefined)) throw new Error("Session roles require archive v32");
    if (manifest.version < 32 && record.retiredLeads !== undefined) throw new Error("Retired leads require archive v32");
    if (record.planExemption) {
      if (manifest.version < 33) throw new Error("A plan exemption requires archive v33");
      if (record.plan) throw new Error(`Task ${record.task.id} has a plan exemption and a plan; the first plan ends the exemption`);
      if (!isSafeExemptionRecord(record.planExemption)) throw new Error(`Task ${record.task.id} has a malformed plan exemption record`);
    }
    for (const lead of record.retiredLeads ?? []) {
      if (lead.taskId !== record.task.id) throw new Error(`Retired lead ${lead.id} belongs to another task than ${record.task.id}`);
      if (record.threads.some((thread) => thread.threadId === lead.threadId)) throw new Error(`Task ${record.task.id} lists session ${lead.threadId} as attached and as a retired lead`);
    }
    if (new Set((record.retiredLeads ?? []).map((lead) => lead.threadId)).size !== (record.retiredLeads ?? []).length) throw new Error(`Task ${record.task.id} lists a retired lead twice`);
    if (record.threads.some((thread) => thread.historicalLead && thread.role !== "lead")) throw new Error(`Task ${record.task.id} marks a session as a former lead without the lead role`);
    if (record.threads.filter((thread) => thread.role === "lead" && !thread.historicalLead).length > 1) throw new Error(`Task ${record.task.id} has more than one current lead session`);
    if (manifest.version < 28 && record.questions.some(q => q.spec !== undefined || q.history.some(h => h.spec !== undefined)))
      throw new Error("Understanding questions require archive v28");
    if (manifest.version < 24 && record.questions.some(q => q.beyondDesign !== undefined || q.history.some(h => h.beyondDesign !== undefined)))
      throw new Error("Beyond the design requires archive v24");
    if (manifest.version >= 12 && !record.dependencies) throw new Error("Archive v12 requires dependencies");
    if (manifest.version < 12 && record.dependencies !== undefined) throw new Error("Task dependencies require archive v12");
    unique(record.dependencies ?? [], "task dependency");
    if (manifest.version >= 15 && !record.related) throw new Error("Archive v15 requires related tasks");
    if (manifest.version < 15 && record.related?.length) throw new Error("Related tasks require archive v15");
    unique(record.related ?? [], "related task");
    if (manifest.version >= 18 && record.plan === undefined) throw new Error("Archive v18 requires plan");
    if (manifest.version < 18 && record.plan) throw new Error("Task plans require archive v18");
    if (manifest.version >= 19 && record.planNotes === undefined) throw new Error("Archive v19 requires planNotes");
    if (manifest.version < 19 && record.planNotes?.length) throw new Error("Plan notes require archive v19");
    if (manifest.version >= 20 && record.planReviews === undefined) throw new Error("Archive v20 requires planReviews");
    if (manifest.version < 20 && record.planReviews?.length) throw new Error("Plan reviews require archive v20");
    if (manifest.version < 23 && record.questions.some((question) => question.withdrawnAt !== undefined))
      throw new Error("Withdrawn questions require archive v23");
    if (manifest.version < ANSWERED_WITHDRAWAL_ARCHIVE_VERSION && record.questions.some((question) => question.withdrawnByDecision))
      throw new Error(`Withdrawn answered checks require archive v${ANSWERED_WITHDRAWAL_ARCHIVE_VERSION}`);
    if (manifest.version < 22 && record.questions.some((question) => question.supersedes !== undefined || question.supersededBy !== undefined || question.supersededAt !== undefined))
      throw new Error("Question supersede links require archive v22");
    if (record.planReviews?.length) {
      if (!record.plan) throw new Error(`Plan reviews of ${record.task.id} need a plan`);
      if (record.planReviews.some((review) => review.version > record.plan!.version))
        throw new Error(`Plan reviews of ${record.task.id} refer to a version the plan does not have`);
    }
    if (record.planNotes?.length) {
      if (!record.plan) throw new Error(`Plan notes of ${record.task.id} need a plan`);
      unique(record.planNotes.map((note) => String(note.number)), "plan note number");
      unique(record.planNotes.map((note) => note.id), "plan note");
      if (record.planNotes.some((note) => note.madeOnVersion > record.plan!.version || (note.sentInVersion ?? 0) > record.plan!.version))
        throw new Error(`Plan notes of ${record.task.id} refer to a version the plan does not have`);
    }
    if (manifest.version < STAFFING_ARCHIVE_VERSION && record.staffing !== undefined) throw new Error(`Staffing history requires archive v${STAFFING_ARCHIVE_VERSION}`);
    if (record.staffing !== undefined) {
      if (manifest.version < STAFFING_V2_ARCHIVE_VERSION && record.staffing.rounds.some(round => round.protocol === 2)) {
        throw new Error("Staffing v2 history requires archive v39");
      }
      if (manifest.version < STAFFING_SUCCESSOR_ARCHIVE_VERSION && record.staffing.events.some(event => event.kind === "successor_requested")) {
        throw new Error(`Staffing successor history requires archive v${STAFFING_SUCCESSOR_ARCHIVE_VERSION}`);
      }
      const problem = staffingRecordProblem(record.staffing);
      if (problem) throw new Error(`${problem} (${record.task.id})`);
    }
    if (manifest.version < RECAP_NOTES_ARCHIVE_VERSION && record.recapNotes !== undefined) throw new Error(`Overview notes require archive v${RECAP_NOTES_ARCHIVE_VERSION}`);
    if (record.recapNotes !== undefined) {
      if (!record.plan) throw new Error(`Overview notes of ${record.task.id} need a plan`);
      const problem = recapNoteRecordProblem(record.recapNotes, record.plan.recapRevision ?? 0);
      if (problem) throw new Error(`Overview notes of ${record.task.id}: ${problem}`);
    }
    if (record.plan) {
      const { versions } = record.plan;
      const { approvedVersion, approvedAt, firstApprovedVersion, scopeQuestionId, ...rest } = record.plan;
      const recapFields = [rest.scopeChangedAt, rest.recapConfirmedHash, rest.recapConfirmedVersion, rest.recapConfirmedAt, rest.recapConfirmedBy, rest.recapFirstConfirmedAt, rest.recapRequestedVersion, rest.recapRequestedBy];
      const v29Recap = recapFields.slice(1);
      const v30Recap = [rest.recapBody, rest.recapRevision, rest.recapUpdatedAt, rest.recapUpdatedBy, rest.recapAckRevision, rest.recapAckAt, rest.recapAckBy, rest.recapFirstAckAt];
      if (manifest.version < 28 && (approvedVersion !== undefined || approvedAt !== undefined || firstApprovedVersion !== undefined))
        throw new Error("Plan approved versions require archive v28");
      if (manifest.version < 29 && (recapFields.some((field) => field !== undefined)))
        throw new Error("The Overview confirmation of a plan requires archive v29");
      if (manifest.version < 28 && scopeQuestionId !== undefined) throw new Error("Plan approved versions require archive v28");
      if (manifest.version >= 28 && (approvedVersion === undefined || approvedAt === undefined || firstApprovedVersion === undefined))
        throw new Error("Archive v28 requires approvedVersion, approvedAt and firstApprovedVersion on a plan");
      if (manifest.version === 28 && scopeQuestionId === undefined) throw new Error("Archive v28 requires scopeQuestionId on a plan");
      if (manifest.version === 29 && (scopeQuestionId !== undefined || recapFields.some((field) => field === undefined) || v30Recap.some((field) => field !== undefined)))
        throw new Error("Archive v29 requires scopeChangedAt and the legacy Overview fields on a plan, no scopeQuestionId and no v30 recap field");
      if (manifest.version < 30 && v30Recap.some((field) => field !== undefined)) throw new Error("The Overview field of a plan requires archive v30");
      if (manifest.version >= 30 && (scopeQuestionId !== undefined || rest.scopeChangedAt === undefined || v30Recap.some((field) => field === undefined) || v29Recap.some((field) => field !== undefined)))
        throw new Error("Archive v30 requires scopeChangedAt and the Overview fields (recapBody … recapFirstAckAt) on a plan, no scopeQuestionId and no v29 `recap` field");
      if (manifest.version >= 30 && ((rest.recapBody != null && (rest.recapRevision ?? 0) < 1) || (rest.recapAckRevision ?? 0) > (rest.recapRevision ?? 0)))
        throw new Error(`Plan Overview revisions of ${record.task.id} do not fit`);
      const v34Fields = [rest.recapGateApprovedRevision, rest.recapGateApprovedAt, rest.recapGateApprovedBy, rest.recapRefreshRequired, rest.recapChangesRevision, rest.recapChangesComment, rest.recapChangesAt, rest.recapChangesBy];
      if (manifest.version < 34 && v34Fields.some((field) => field !== undefined)) throw new Error("The Overview gate facts of a plan require archive v34");
      if (rest.recapGateApprovedRevision != null && ((rest.recapAckRevision ?? 0) < rest.recapGateApprovedRevision || rest.recapGateApprovedRevision > (rest.recapRevision ?? 0)))
        throw new Error(`Plan of ${record.task.id} has an approved Overview revision that is not an acknowledged one or is newer than the Overview`);
      if (rest.recapChangesRevision != null && (rest.recapChangesRevision > (rest.recapRevision ?? 0) || !rest.recapChangesComment?.trim()))
        throw new Error(`Plan of ${record.task.id} has a request for Overview changes that does not fit its Overview or has no comment`);
      if (rest.recapRefreshRequired === true && approvedVersion == null) throw new Error(`Plan of ${record.task.id} owes its Overview a refresh but was never approved`);
      if (manifest.version < 35 && rest.recapBaselineBody !== undefined) throw new Error("The acknowledged Overview text of a plan requires archive v35");
      if (manifest.version >= 35 && rest.recapBaselineBody === undefined) throw new Error("Archive v35 requires recapBaselineBody on a plan");
      if (rest.recapBaselineBody != null) {
        if (!rest.recapBaselineBody.trim() || new TextEncoder().encode(rest.recapBaselineBody).length > RECAP_MAX_BYTES || rest.recapAckRevision == null)
          throw new Error(`Plan Overview baseline of ${record.task.id} needs text within ${RECAP_MAX_BYTES} bytes and an acknowledged revision`);
        if (rest.recapAckRevision === rest.recapRevision && rest.recapBody !== rest.recapBaselineBody)
          throw new Error(`Plan Overview baseline of ${record.task.id} is not the acknowledged current text`);
      }
      if (rest.scopeChangedAt != null && approvedVersion == null) throw new Error(`Plan of ${record.task.id} has a scope change but was never approved`);
      if ((rest.recapConfirmedVersion ?? 0) > record.plan.version || (rest.recapRequestedVersion ?? 0) > record.plan.version)
        throw new Error(`Plan Overview versions of ${record.task.id} do not fit its versions`);
      if ((approvedVersion ?? 0) > record.plan.version || (firstApprovedVersion ?? 0) > (approvedVersion ?? 0) || (firstApprovedVersion == null) !== (approvedVersion == null))
        throw new Error(`Plan approved versions of ${record.task.id} do not fit its versions`);
      if (versions.some((version, index) => version.version !== index + 1))
        throw new Error(`Plan versions of ${record.task.id} must be numbered 1..${versions.length}`);
      const last = versions.at(-1)!;
      if (record.plan.version !== last.version || record.plan.body !== last.body)
        throw new Error(`Plan of ${record.task.id} does not match its latest version`);
    }
    for (const other of record.related ?? [])
      if (other <= record.task.id || !taskIds.has(other)) throw new Error("Invalid related task in archive");
    for (const blocker of record.dependencies ?? []) {
      if (blocker === record.task.id || !taskIds.has(blocker)) throw new Error("Invalid task dependency in archive");
      incoming.set(record.task.id, (incoming.get(record.task.id) ?? 0) + 1);
      const group = successors.get(blocker) ?? [];
      group.push(record.task.id);
      successors.set(blocker, group);
    }
  }
  validateQuestionLinks(archive);
  // Iterative topological validation avoids recursion limits on long dependency chains.
  const ready = [...incoming].filter(([, count]) => count === 0).map(([id]) => id);
  for (let i = 0; i < ready.length; i++) for (const successor of successors.get(ready[i]!) ?? []) {
    const count = incoming.get(successor)! - 1;
    incoming.set(successor, count);
    if (count === 0) ready.push(successor);
  }
  if (ready.length !== incoming.size) throw new Error("Dependency cycle in archive");
  if (manifest.version >= 8 && !manifest.gitSync) throw new Error("Archive v8 requires gitSync");
  if (manifest.version < 8 && (manifest.gitSync || records.some(record => record.pullRequests !== undefined))) throw new Error("Git/PR links require archive v8");
  for (const record of records) {
    if (manifest.version >= 8 && !record.pullRequests) throw new Error("Archive v8 requires pullRequests");
    unique((record.pullRequests ?? []).map(prIdentity), "PR link");
    if (record.pullRequests?.some(link => link.taskId !== record.task.id)) throw new Error("PR link belongs to another task");
  }
  for (const record of records) {
    if (manifest.version >= 7 && record.task.archivedAt === undefined)
      throw new Error("Archive v7 requires task.archivedAt");
    if (manifest.version < 7 && record.task.archivedAt != null)
      throw new Error("Task archival requires archive v7");
  }
  if (manifest.version >= 6 && !manifest.project.statuses)
    throw new Error("Archive v6 requires project statuses");
  if (manifest.version < 6 && manifest.project.statuses)
    throw new Error("Project statuses require archive v6");
  const statusIds = new Set(
    (manifest.project.statuses ?? DEFAULT_TASK_STATUSES).map(
      (status) => status.id,
    ),
  );
  if (records.some((record) => !statusIds.has(record.task.status)))
    throw new Error("Task has a status not defined by its project");
  if (
    !manifest.project.name.trim() ||
    manifest.labels.some((label) => !label.name.trim()) ||
    manifest.folders.some((folder) => !folder.name.trim())
  )
    throw new Error("Project, folder and label names must not be blank");
  unique(manifest.taskIds, "task ID");
  unique(
    manifest.labels.map((label) => label.id),
    "label ID",
  );
  unique(
    manifest.folders.map((folder) => folder.id),
    "folder ID",
  );
  unique(
    records.map((record) => record.task.id),
    "task record",
  );
  if (
    records.length !== manifest.taskIds.length ||
    records.some((r) => !manifest.taskIds.includes(r.task.id))
  ) {
    throw new Error("Task records do not match project.json");
  }
  if (manifest.labels.some((label) => label.projectId !== projectId))
    throw new Error("Label belongs to another project");
  unique(
    manifest.templates.map((template) => template.id),
    "template ID",
  );
  unique(
    manifest.templates.map((template) => template.name.toLowerCase()),
    "template name",
  );
  unique(
    manifest.templates.flatMap((template) =>
      template.labelId ? [template.labelId] : [],
    ),
    "template label",
  );
  if (
    manifest.templates.some(
      (template) =>
        template.projectId !== projectId ||
        (template.labelId &&
          !manifest.labels.some((label) => label.id === template.labelId)),
    )
  )
    throw new Error("Invalid template project or label");
  const folders = new Map(
    manifest.folders.map((folder) => [folder.id, folder]),
  );
  for (const folder of manifest.folders) {
    const visited = new Set<string>();
    let id: string | null = folder.id;
    while (id !== null) {
      if (visited.has(id) || !folders.has(id))
        throw new Error("Invalid folder hierarchy in archive");
      visited.add(id);
      id = folders.get(id)!.parentFolderId;
    }
  }
  if (manifest.project.folderId && !folders.has(manifest.project.folderId))
    throw new Error("Project folder is missing");
  for (const record of records) {
    const { task, comments, attachments, threads } = record;
    if (
      task.projectId !== projectId ||
      task.key !== `${manifest.project.prefix}-${task.number}`
    )
      throw new Error(`Invalid project or key for task ${task.id}`);
    if (!task.title.trim())
      throw new Error(`Task ${task.id} has a blank title`);
    unique(task.labelIds, "task label");
    if (
      comments.some((c) => c.taskId !== task.id) ||
      threads.some((t) => t.taskId !== task.id) ||
      record.questions.some((question) => question.taskId !== task.id)
    )
      throw new Error(`Invalid child owner for task ${task.id}`);
    const commentIds = new Set(comments.map((c) => c.id));
    for (const attachment of attachments) {
      const direct =
        attachment.taskId === task.id && attachment.commentId === null;
      const comment =
        attachment.taskId === null &&
        attachment.commentId !== null &&
        commentIds.has(attachment.commentId);
      if (!direct && !comment)
        throw new Error(`Invalid attachment owner: ${attachment.id}`);
    }
  }
  unique(
    records.flatMap((record) =>
      record.questions.map((question) => question.id),
    ),
    "question ID",
  );
  unique(
    records.flatMap((r) => r.comments.map((c) => c.id)),
    "comment ID",
  );
  unique(
    records.flatMap((r) => r.attachments.map((a) => a.id)),
    "attachment ID",
  );
  unique(
    records.flatMap((r) => r.threads.map((t) => t.id)),
    "thread link ID",
  );
}
