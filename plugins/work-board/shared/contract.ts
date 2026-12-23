import { contextPackSchema, contextPackVersionSchema, contextPackMetadataSchema } from "../context-pack/contract";
import { workflowPolicySchema } from "./workflow-policy.js";
import { taskAdvisorySchema } from "./task-advisories";
import { taskActivitySchema } from "./task-activity.js";
import { storageMethods } from "./storage";
import { gitSyncMethods } from "./git-sync";
import { lockMethods } from "./locks";
import { activeLimitMethods } from "./active-limit";
import { attentionUiMethods } from "./attention";
import { taskDateFiltersSchema } from "./task-dates.js";
import { PLAN_FORMATS, PLAN_OPS, PLAN_STATES } from "./plan";
import { RECAP_NOTE_KINDS } from "./recap-notes";
import { PLAN_NOTE_BODY_MAX, PLAN_NOTE_CONTEXT_MAX, PLAN_NOTE_HEADING_MAX, PLAN_NOTE_KINDS, PLAN_NOTE_QUOTE_MAX, PLAN_NOTE_STATES } from "./plan-notes";
import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { sessionRoleInstructionsSchema, archiveSettingSchema, maxPlanIterationsSchema, ownerLanguageSchema, autoArchiveAfterDaysSchema, planExemptionPolicySchema, planningSchema, staleIdleThresholdSchema, statusNotificationsSchema, boardPreferencesSchema, leadIdleMinutesSchema } from "./project-settings";
import {
  TASK_SORTS,
  TASKS_PAGE_DEFAULT_LIMIT,
  TASKS_PAGE_MAX_LIMIT,
} from "./pagination.js";

import { taskStatusSchema, taskStatusesSchema } from "./statuses.js";
import { BADGE_CRITERIA } from "./badge.js";
import { globalSettingsPatchSchema } from "./global-settings";
import { roleKeySchema, sessionRoleCatalogSchema, sessionRoleSchema } from "./session-roles";
import { cardPauseSchema } from "./pause";
export { TASK_STATUSES } from "./statuses.js";
export type { TaskStatusDefinition } from "./statuses.js";


export const TASK_TYPES = ["task", "epic"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_PRIORITIES = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
] as const;

export const TASK_THREAD_LIVE_STATUSES = [
  "starting",
  "working",
  "idle",
  "completed",
  "failed",
] as const;

export const PRESET_ENVIRONMENT_KINDS = [
  "project-default",
  "new-worktree",
] as const;

export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const PROJECT_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/;
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const idSchema = z.string().regex(ULID_PATTERN, "must be a ULID");
const nonBlankStringSchema = z.string().trim().min(1, "must not be blank");
export const presetReasoningLevelSchema = nonBlankStringSchema;
export type PresetReasoningLevel = z.infer<typeof presetReasoningLevelSchema>;
export const presetServiceTierSchema = nonBlankStringSchema;
export type PresetServiceTier = z.infer<typeof presetServiceTierSchema>;
export const PRESET_PERMISSION_MODES = [
  "accept-edits",
  "auto",
  "full",
] as const;
export const presetPermissionModeSchema = z.enum(PRESET_PERMISSION_MODES);
export type PresetPermissionMode = z.infer<typeof presetPermissionModeSchema>;
const presetEnvironmentKindSchema = z.enum(PRESET_ENVIRONMENT_KINDS);
const nullablePresetTargetSchema = nonBlankStringSchema.nullable();
const projectPrefixSchema = z
  .string()
  .regex(
    PROJECT_PREFIX_PATTERN,
    "must be uppercase alphanumeric, start with a letter, and contain at most 10 characters",
  );
const dueDateSchema = z
  .string()
  .regex(ISO_DATE_PATTERN)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.valueOf()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, "must be a valid calendar date in YYYY-MM-DD format");
const shaSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{40}$/, "must be a full 40-character git SHA")
  .transform((value) => value.toLowerCase());
const evidenceThreadSchema = z
  .string()
  .regex(/^thr_[A-Za-z0-9_-]+$/, "must be a bb thread id");
export const EVIDENCE_KINDS = [
  "review",
  "qa",
  "merge",
  "deploy",
  "exemption",
  "outcome",
] as const;
export const evidenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("outcome"), recordedByThread: evidenceThreadSchema.nullable().optional() }).strict(),
  z
    .object({
      kind: z.literal("review"),
      recordedByThread: evidenceThreadSchema.nullable().optional(),
      // Optional: sessions review a frozen head before its PR exists; the index then associates the head with a PR.
      pr: z.number().int().positive().optional(),
      head: shaSchema,
      verdict: z.enum(["approve", "changes"]),
      thread: evidenceThreadSchema,
      lens: nonBlankStringSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("qa"),
      recordedByThread: evidenceThreadSchema.nullable().optional(),
      head: shaSchema,
      verdict: z.enum(["pass", "fail", "partial"]),
      thread: evidenceThreadSchema,
      pr: z.number().int().positive().optional(),
      target: z.enum(["local", "development", "localenv"]).optional(),
      note: nonBlankStringSchema
        .refine(
          (value) =>
            !value.startsWith("/") &&
            !value.split(/[\\/]/).includes("..") &&
            !value.includes("://"),
          "must be a repository-relative path",
        )
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("merge"),
      recordedByThread: evidenceThreadSchema.nullable().optional(),
      pr: z.number().int().positive(),
      head: shaSchema,
      merge: shaSchema,
      part: z
        .string()
        .regex(/^[1-9]\d*\/[1-9]\d*$/)
        .refine((value) => {
          const [part, total] = value.split("/").map(Number);
          return part! <= total!;
        }, "part must not exceed total")
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("deploy"),
      recordedByThread: evidenceThreadSchema.nullable().optional(),
      pr: z.number().int().positive().optional(),
      merge: shaSchema,
      run: nonBlankStringSchema,
      env: z.enum(["development", "production"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("exemption"),
      recordedByThread: evidenceThreadSchema.nullable().optional(),
      row: nonBlankStringSchema,
      reason: nonBlankStringSchema,
      ownerQuote: nonBlankStringSchema.optional(),
      date: dueDateSchema.optional(),
    })
    .strict()
    .refine(
      (value) => Boolean(value.ownerQuote) === Boolean(value.date),
      "owner quote and date must be supplied together",
    ),
]);
export type Evidence = z.infer<typeof evidenceSchema>;

const questionOptionInputSchema = z
  .object({
    label: nonBlankStringSchema.max(500),
    recommended: z.boolean().optional(),
    recommendationReason: nonBlankStringSchema.max(2000).optional(),
  })
  .strict();

const beyondDesignSchema = z.string().trim().min(1).max(500);
export const smokeSchema = z.string().trim().min(20).max(2000);
const checkNoteInputs = {
  smoke: smokeSchema.optional(),
  beyondDesign: beyondDesignSchema.optional(),
};

const questionStateSchema = z
  .object({
    kind: z.enum(["decision", "check"]).default("decision"),
    /** Legacy: understanding questions of release 0.126.0 keep the flag and read as plain decisions (an answer may carry an option and a remark). */
    spec: z.boolean().optional(),
    askedByThread: evidenceThreadSchema.nullable().default(null),
    prompt: nonBlankStringSchema.max(10_000),
    beyondDesign: beyondDesignSchema.optional(),
    /** "How to check": short ordered steps shown under the prompt. */
    steps: z.array(nonBlankStringSchema.max(500)).max(10).default([]),
    mode: z.enum(["single", "multiple"]),
    options: z
      .array(questionOptionInputSchema.extend({ id: idSchema }))
      .min(1)
      .max(20),
    allowOther: z.boolean().default(false),
    selectedOptionIds: z.array(idSchema),
    answerText: nonBlankStringSchema.max(10_000).nullable().default(null),
    answeredBy: nonBlankStringSchema.nullable(),
    revision: z.number().int().positive(),
    updatedAt: z.string(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = value.options.map((option) => option.id);
    if (
      value.options.some(
        (option) => option.recommendationReason && !option.recommended,
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "A recommendation reason requires recommended=true",
      });
    if (
      value.mode === "single" &&
      value.options.filter((option) => option.recommended).length > 1
    )
      ctx.addIssue({
        code: "custom",
        message: "Single-choice questions allow only one recommended option",
      });
    if (
      new Set(ids).size !== ids.length ||
      new Set(value.options.map((option) => option.label)).size !== ids.length
    )
      ctx.addIssue({
        code: "custom",
        message: "Question options must have unique IDs and labels",
      });
    if (
      new Set(value.selectedOptionIds).size !==
        value.selectedOptionIds.length ||
      value.selectedOptionIds.some((id) => !ids.includes(id)) ||
      // A check answer is a verdict plus an optional comment; a single-choice decision is one option or text.
      (value.mode === "single" &&
        (value.kind === "check" || value.spec ? value.selectedOptionIds.length > 1 : value.selectedOptionIds.length + Number(value.answerText !== null) > 1))
    )
      ctx.addIssue({ code: "custom", message: "Invalid question answer" });
    if (
      Boolean(value.answeredBy) !==
      (value.selectedOptionIds.length > 0 || value.answerText !== null)
    )
      ctx.addIssue({
        code: "custom",
        message: "Answer author must match the saved answer",
      });
  });

export const questionLinkedTaskSchema = z.object({ taskId: idSchema, key: z.string(), archived: z.boolean() }).strict();
export type QuestionLinkedTask = z.infer<typeof questionLinkedTaskSchema>;

/** The wake a question write sent the plan reviewer: `failed` lists the threads that could not be told, `hint` says what to do by hand. */
export const planWakeSchema = z
  .object({ event: z.enum(["paused", "resumed"]), delivered: z.enum(["sent", "failed"]), failed: z.array(z.string()), hint: z.string().nullable() })
  .strict();
export type PlanWake = z.infer<typeof planWakeSchema>;
const withdrawalDecisionSchema = z.object({ id: idSchema, revision: z.number().int().positive() }).strict();

export const questionSchema = questionStateSchema
  .safeExtend({
    id: idSchema,
    taskId: idSchema,
    createdAt: z.string(),
    history: z.array(questionStateSchema).default([]),
    /** Supersession links live outside the revision history: replacing a check keeps its revision and answer. */
    supersedes: idSchema.optional(),
    supersededBy: idSchema.optional(),
    supersededAt: z.iso.datetime().optional(),
    withdrawnAt: z.iso.datetime().optional(),
    withdrawnBy: nonBlankStringSchema.optional(),
    withdrawReason: nonBlankStringSchema.max(500).optional(),
    withdrawnByDecision: withdrawalDecisionSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.supersededBy === undefined) !== (value.supersededAt === undefined))
      ctx.addIssue({ code: "custom", message: "supersededBy and supersededAt go together" });
    const withdrawn = value.withdrawnAt !== undefined;
    if (withdrawn !== (value.withdrawnBy !== undefined) || withdrawn !== (value.withdrawReason !== undefined))
      ctx.addIssue({ code: "custom", message: "withdrawnAt, withdrawnBy and withdrawReason go together" });
    if (withdrawn && value.supersededBy)
      ctx.addIssue({ code: "custom", message: "A superseded question cannot be withdrawn" });
    if (withdrawn && value.answeredBy && !value.withdrawnByDecision)
      ctx.addIssue({ code: "custom", message: "An answered check withdrawal requires an owner decision" });
    if (value.withdrawnByDecision && (!withdrawn || value.kind !== "check" || !value.answeredBy || value.withdrawnByDecision.id === value.id))
      ctx.addIssue({ code: "custom", message: "Withdrawal evidence belongs to a withdrawn answered check and must reference a different question" });
    let previous = 0;
    for (const entry of value.history) {
      if (entry.revision <= previous || entry.revision >= value.revision)
        ctx.addIssue({
          code: "custom",
          message:
            "Question history revisions must increase before the current revision",
        });
      previous = entry.revision;
    }
  });
export type TaskQuestion = z.infer<typeof questionSchema> & {
  answerCommentId?: string | null;
  answerAttachments?: { id: string; fileName: string; mime: string; sizeBytes: number }[];
  /** Oracle's part in this revision, read side only: the session holding the question, or the one whose answer is saved. */
  oracle?: { state: "pending" | "assigned" | "answered"; threadId: string };
};
export const templateSchema = z
  .object({
    id: idSchema,
    projectId: idSchema,
    name: nonBlankStringSchema.max(100),
    body: z.string(),
    labelId: idSchema.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type DescriptionTemplate = z.infer<typeof templateSchema>;
const taskPrioritySchema = z.enum(TASK_PRIORITIES);
const taskSortSchema = z.enum(TASK_SORTS);
const threadSearchStatusSchema = z.enum([
  "pending",
  "idle",
  "starting",
  "active",
  "stopping",
  "error",
]);

export const folderSchema = z
  .object({
    id: idSchema,
    name: z.string(),
    parentFolderId: idSchema.nullable(),
    createdAt: z.string(),
  })
  .strict();

export const projectSchema = z
  .object({
    id: idSchema,
    name: z.string(),
    prefix: projectPrefixSchema,
    nextTaskNumber: z.number().int().positive(),
    workflowPolicy: workflowPolicySchema.optional(),
    statuses: taskStatusesSchema.optional(),
    autoArchiveAfterDays: autoArchiveAfterDaysSchema.optional(),
    staleIdleMinutes: staleIdleThresholdSchema.optional(),
    /** Remind a card's lead that stopped with nothing to wake it, then the manager (default on). */
    leadIdleNotices: archiveSettingSchema.optional(),
    leadIdleMinutes: leadIdleMinutesSchema.optional(),
    statusNotifications: statusNotificationsSchema.optional(),
    /** v21: archive the sessions Work Board created for a card when it closes (default on). */
    archiveThreadsOnClose: archiveSettingSchema.optional(),
    /** v28: the spec-confirmation gate and the approved-plan freeze (default off). */
    strictPlanning: archiveSettingSchema.optional(),
    planFreeze: archiveSettingSchema.optional(),
    overview: archiveSettingSchema.optional(),
    maxPlanIterations: maxPlanIterationsSchema.optional(),
    ownerLanguage: ownerLanguageSchema.optional(),
    /** v21: archive a dedicated plan reviewer after approval (default on). */
    archiveReviewerOnApproval: archiveSettingSchema.optional(),
    /** Tell the project manager about a saved scope change of an approved plan (absent means on). */
    notifyManagerOnPlanScopeChange: archiveSettingSchema.optional(),
    /** Steer a reviewer's verdict into its lead's running turn instead of queueing it (absent means off). */
    steerReviewerVerdicts: archiveSettingSchema.optional(),
    /** Who may record a plan exemption on a card (absent means off); local to this machine, never in a snapshot. */
    planExemptionPolicy: planExemptionPolicySchema.optional(),
    /** Whether starts of executor, designer and QA sessions wait for the owner's Approve on the Recap (absent means off); local to this machine, never in a snapshot. */
    requireRecapApproval: archiveSettingSchema.optional(),
    sessionRoleInstructions: sessionRoleInstructionsSchema.optional(),
    planning: planningSchema.optional(),
    /** False until the "only with an approved plan" flags were set up (by the owner, or by the first switch to required). */
    planFlagsInitialized: z.boolean().optional(),
    /** When planning last changed and what it was before; null until the first change. */
    planningChangedAt: z.string().nullable().optional(),
    planningPrevious: planningSchema.nullable().optional(),
    color: z.string(),
    folderId: idSchema.nullable(),
    linkedBbProjectId: z.string().startsWith("proj_").nullable(),
    createdAt: z.string(),
  })
  .strict();

export const taskSchema = z
  .object({
    id: idSchema,
    projectId: idSchema,
    number: z.number().int().positive(),
    key: z.string(),
    title: z.string(),
    description: z.string(),
    progressNote: z.string().nullable().default(null),
    progressKind: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).nullable().default(null),
    progressUpdatedAt: z.string().nullable().default(null),
    progressUpdatedBy: z.string().nullable().default(null),
    status: taskStatusSchema,
    archivedAt: z.iso.datetime({ precision: 3 }).nullable().optional(),
    priority: taskPrioritySchema,
    dueDate: dueDateSchema.nullable(),
    parentTaskId: idSchema.nullable(),
    type: z.enum(TASK_TYPES).default("task"),
    epicId: idSchema.nullable().default(null),
    position: z.number(),
    createdAt: z.string(),
    updatedAt: z.string(),
    labelIds: z.array(idSchema),
    /** Present only while the card is recorded as using the fast path; `active` is false when the project's policy is off or the card has a plan. */
    planExemption: z.object({ reason: z.string(), byThreadId: z.string(), at: z.string(), active: z.boolean() }).strict().optional(),
  })
  .strict();

export const dependencyTaskSchema = taskSchema.pick({
  id: true, projectId: true, key: true, title: true, status: true,
});
export type DependencyTask = z.infer<typeof dependencyTaskSchema>;
export const taskDependenciesSchema = z.object({
  blockedBy: z.array(dependencyTaskSchema),
  blocks: z.array(dependencyTaskSchema),
  related: z.array(dependencyTaskSchema),
}).strict();

export const labelSchema = z
  .object({
    id: idSchema,
    projectId: idSchema,
    name: z.string(),
    color: z.string(),
  })
  .strict();

export const commentSchema = z
  .object({
    id: idSchema,
    taskId: idSchema,
    kind: z.enum(["user", "agent", "system"]),
    authorName: z.string(),
    presetName: z.string().nullable(),
    threadId: z.string().startsWith("thr_").nullable(),
    body: z.string(),
    evidence: evidenceSchema.optional(),
    decision: z.literal(true).optional(),
    notifiedCount: z.number().int().nonnegative(),
    createdAt: z.string(),
  })
  .strict();

const commentProviderSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    logoUrl: z.string().nullable(),
    icon: z.object({ glyph: z.string() }).strict().nullable(),
    strings: z
      .object({
        iconTint: z
          .object({ light: z.string(), dark: z.string() })
          .strict()
          .nullable(),
      })
      .strict(),
  })
  .strict();

const displayCommentSchema = commentSchema
  .extend({
    threadTitle: z.string().nullable(),
    provider: commentProviderSchema.nullable(),
    threadAvailable: z.boolean().optional(),
    decisionDelivery: z.object({ outcome: z.enum(["pending", "sent", "no_lead", "recipient_unavailable", "failed", "skipped"]), targetThreadId: z.string().nullable(), reason: z.string().nullable() }).strict().optional(),
  })
  .strict();

export const attachmentSchema = z
  .object({
    id: idSchema,
    taskId: idSchema.nullable(),
    commentId: idSchema.nullable(),
    fileName: z.string(),
    mime: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    isImage: z.boolean(),
    createdAt: z.string(),
  })
  .strict();

export const taskThreadSchema = z
  .object({
    id: idSchema,
    taskId: idSchema,
    threadId: z.string().startsWith("thr_"),
    presetName: z.string(),
    title: z.string(),
    liveStatus: z.enum(TASK_THREAD_LIVE_STATUSES),
    attachedAt: z.string(),
    updatedAt: z.string(),
    // The session's role on this card: a key of the project's session roles (possibly removed from them since), or null.
    role: roleKeySchema.nullable(),
    // True on a lead another session replaced (role stays `lead`); the card's current lead is role lead with historicalLead false.
    historicalLead: z.boolean(),
  })
  .strict();

export const RETIRED_LEAD_REASONS = ["archived", "deleted", "missing", "released"] as const;

// A lead whose link automatic cleanup removed. History only: never a live worker or a destination, and it does not return when its session is unarchived.
export const retiredLeadSchema = z
  .object({
    id: idSchema,
    taskId: idSchema,
    threadId: z.string().startsWith("thr_"),
    presetName: z.string(),
    title: z.string(),
    attachedAt: z.string(),
    retiredAt: z.string(),
    reason: z.enum(RETIRED_LEAD_REASONS),
    // What the record keeps of the attachment: it was a lead, and it no longer holds the slot.
    role: z.literal("lead"),
    historicalLead: z.literal(true),
  })
  .strict();

export const costSpanSchema = z
  .object({ threadId: z.string(), from: z.number(), to: z.number().nullable() })
  .strict();

export const threadHealthSchema = z
  .object({
    failed: z.array(z.object({ threadId: z.string().startsWith("thr_"), title: z.string(), failedAt: z.string() }).strict()),
    // Armed idle state: the UI compares `since` with its own clock so the marker appears without a server push.
    idle: z.object({ threadId: z.string().startsWith("thr_"), since: z.string(), thresholdMinutes: z.number().int().positive() }).strict().nullable(),
  })
  .strict();

const taskPullRequestSchema = z
  .object({
    url: z.string().url(),
    number: z.number().int().positive(),
    title: z.string(),
    state: z.enum(["open", "draft", "merged", "closed"]),
    updatedAt: z.string(),
    threadIds: z.array(z.string().startsWith("thr_")).min(1),
  })
  .strict();

const presetSchema = z
  .object({
    id: idSchema,
    name: z.string(),
    providerId: z.string(),
    modelId: z.string(),
    reasoningLevel: presetReasoningLevelSchema,
    serviceTier: presetServiceTierSchema.nullable(),
    permissionMode: presetPermissionModeSchema,
    environmentKind: presetEnvironmentKindSchema,
    baseBranch: nullablePresetTargetSchema,
    machineId: nullablePresetTargetSchema,
    instructions: z.string(),
    builtin: z.boolean(),
    createdAt: z.string(),
  })
  .strict();

const tasksDomainErrorSchema = z
  .object({
    code: z.enum([
      "task_parent_invalid",
      "task_epic_invalid",
      "task_execution_invalid",
      "secret_detected",
      "subtask_depth_exceeded",
      "subtask_project_mismatch",
      "label_project_mismatch",
      "project_not_empty",
      "project_prefix_conflict",
      "attachment_referenced",
      "idempotency_target_gone",
      "due_date_conflict",
      "dod_incomplete",
      "dod_context_changed",
    ]),
    message: z.string(),
    currentDueDate: dueDateSchema.nullable().optional(),
    unchecked: z.array(z.object({ id: z.string(), text: z.string() }).strict()).optional(),
    expectedDodContext: z.string().optional(),
  })
  .strict();

/** What happened to one session linked to a card that this change closed. */
export const closedThreadSchema = z
  .object({ threadId: z.string(), action: z.enum(["archived", "on_idle", "kept"]), reason: z.string().nullable() })
  .strict();
export type ClosedThread = z.infer<typeof closedThreadSchema>;

const taskMutationResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      task: taskSchema,
      /** Only when the change closed the card: the fate of every linked session. */
      closedThreads: z.array(closedThreadSchema).optional(),
      /** Only when the call asked to attach its own thread: whether that link was made, and why not. */
      attached: z.boolean().optional(),
      attachWarning: z.string().optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: tasksDomainErrorSchema }).strict(),
]);

const projectMutationResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), project: projectSchema }).strict(),
  z.object({ ok: z.literal(false), error: tasksDomainErrorSchema }).strict(),
]);

const projectDeleteResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), deleted: z.boolean() }).strict(),
  z.object({ ok: z.literal(false), error: tasksDomainErrorSchema }).strict(),
]);

const attachmentDeleteResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      deleted: z.literal(true),
      attachment: attachmentSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      deleted: z.literal(false),
      attachment: z.null(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: tasksDomainErrorSchema }).strict(),
]);

const taskLabelsSchema = z
  .array(idSchema)
  .max(100)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    "must not contain duplicates",
  );

const updateTaskInputSchema = z
  .object({
    taskId: idSchema,
    title: nonBlankStringSchema.optional(),
    description: z.string().optional(),
    progressNote: z.string().nullable().optional(),
    status: taskStatusSchema.optional(),
    dodOverrideReason: z.string().optional(),
    dodAuthorization: z.string().optional(),
    reportDodRefusal: z.literal(true).optional(),
    expectedDodContext: z.string().optional(),
    priority: taskPrioritySchema.optional(),
    dueDate: dueDateSchema.nullable().optional(),
    expectedDueDate: dueDateSchema.nullable().optional(),
    parentTaskId: idSchema.nullable().optional(),
    type: z.enum(TASK_TYPES).optional(),
    epicId: idSchema.nullable().optional(),
    labelIds: taskLabelsSchema.optional(),
    agentThreadId: evidenceThreadSchema.nullable().optional(),
    /** Attach the calling thread (`agentThreadId`) to the card in the same write; only with a progress note, as `update --progress` does. */
    attachCaller: z.boolean().optional(),
    authorName: nonBlankStringSchema.default("You"),
  })
  .strict()
  .refine((input) => input.expectedDueDate === undefined || input.dueDate !== undefined, { message: "expectedDueDate requires dueDate" })
  .refine(
    (input) =>
      input.title !== undefined ||
      input.description !== undefined ||
      input.progressNote !== undefined ||
      input.status !== undefined ||
      input.priority !== undefined ||
      input.dueDate !== undefined ||
      input.parentTaskId !== undefined ||
      input.type !== undefined ||
      input.epicId !== undefined ||
      input.labelIds !== undefined,
    { message: "at least one task field must be updated" },
  );

const updateProjectInputSchema = z
  .object({
    projectId: idSchema,
    name: nonBlankStringSchema.optional(),
    workflowPolicy: workflowPolicySchema.optional(),
    statuses: taskStatusesSchema.optional(),
    // The stored statuses `statuses` was built on: the write is refused when they changed meanwhile.
    baseStatuses: taskStatusesSchema.optional(),
    // Deleting statuses: each deleted id that still holds cards names the listed status they move to, in this same write.
    statusMoves: z.record(taskStatusSchema, taskStatusSchema).optional(),
    // Who the deletion moves are written as; the owner's app sends "You".
    authorName: nonBlankStringSchema.optional(),
    autoArchiveAfterDays: autoArchiveAfterDaysSchema.optional(),
    staleIdleMinutes: staleIdleThresholdSchema.optional(),
    /** Remind a card's lead that stopped with nothing to wake it, then the manager (default on). */
    leadIdleNotices: archiveSettingSchema.optional(),
    leadIdleMinutes: leadIdleMinutesSchema.optional(),
    statusNotifications: statusNotificationsSchema.optional(),
    archiveThreadsOnClose: archiveSettingSchema.optional(),
    /** v28: the spec-confirmation gate and the approved-plan freeze (default off). */
    strictPlanning: archiveSettingSchema.optional(),
    planFreeze: archiveSettingSchema.optional(),
    overview: archiveSettingSchema.optional(),
    maxPlanIterations: maxPlanIterationsSchema.optional(),
    ownerLanguage: ownerLanguageSchema.optional(),
    /** v21: archive a dedicated plan reviewer after approval (default on). */
    archiveReviewerOnApproval: archiveSettingSchema.optional(),
    /** Tell the project manager about a saved scope change of an approved plan (absent means on). */
    notifyManagerOnPlanScopeChange: archiveSettingSchema.optional(),
    /** Steer a reviewer's verdict into its lead's running turn instead of queueing it (absent means off). */
    steerReviewerVerdicts: archiveSettingSchema.optional(),
    /** Who may record a plan exemption on a card (absent means off); local to this machine, never in a snapshot. */
    dodEnabled: archiveSettingSchema.optional(),
    planExemptionPolicy: planExemptionPolicySchema.optional(),
    /** Whether starts of executor, designer and QA sessions wait for the owner's Approve on the Recap (absent means off); local to this machine, never in a snapshot. */
    requireRecapApproval: archiveSettingSchema.optional(),
    sessionRoleInstructions: sessionRoleInstructionsSchema.optional(),
    planning: planningSchema.optional(),
    color: nonBlankStringSchema.optional(),
    folderId: idSchema.nullable().optional(),
    linkedBbProjectId: z.string().startsWith("proj_").nullable().optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.workflowPolicy !== undefined ||
      input.statuses !== undefined ||
      input.autoArchiveAfterDays !== undefined ||
      input.staleIdleMinutes !== undefined ||
      input.leadIdleNotices !== undefined ||
      input.leadIdleMinutes !== undefined ||
      input.statusNotifications !== undefined ||
      input.archiveThreadsOnClose !== undefined ||
      input.strictPlanning !== undefined ||
      input.planFreeze !== undefined ||
      input.overview !== undefined ||
      input.maxPlanIterations !== undefined ||
      input.ownerLanguage !== undefined ||
      input.archiveReviewerOnApproval !== undefined ||
      input.notifyManagerOnPlanScopeChange !== undefined ||
      input.steerReviewerVerdicts !== undefined ||
      input.dodEnabled !== undefined ||
      input.planExemptionPolicy !== undefined ||
      input.requireRecapApproval !== undefined ||
      input.sessionRoleInstructions !== undefined ||
      input.planning !== undefined ||
      input.name !== undefined ||
      input.color !== undefined ||
      input.folderId !== undefined ||
      input.linkedBbProjectId !== undefined,
    { message: "at least one project field must be updated" },
  )
  .refine((input) => input.strictPlanning === undefined || (input.planFreeze === undefined && input.overview === undefined),
    { message: "Update strictPlanning or the independent switches, not both" });

const updateLabelInputSchema = z
  .object({
    labelId: idSchema,
    name: nonBlankStringSchema.optional(),
    color: nonBlankStringSchema.optional(),
  })
  .strict()
  .refine((input) => input.name !== undefined || input.color !== undefined, {
    message: "at least one label field must be updated",
  });

const updatePresetInputSchema = z
  .object({
    presetId: idSchema,
    name: nonBlankStringSchema.optional(),
    providerId: nonBlankStringSchema.optional(),
    modelId: nonBlankStringSchema.optional(),
    reasoningLevel: presetReasoningLevelSchema.optional(),
    serviceTier: presetServiceTierSchema.nullable().optional(),
    permissionMode: presetPermissionModeSchema.optional(),
    environmentKind: presetEnvironmentKindSchema.optional(),
    baseBranch: nullablePresetTargetSchema.optional(),
    machineId: nullablePresetTargetSchema.optional(),
    instructions: z.string().optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.name !== undefined ||
      input.providerId !== undefined ||
      input.modelId !== undefined ||
      input.reasoningLevel !== undefined ||
      input.serviceTier !== undefined ||
      input.permissionMode !== undefined ||
      input.environmentKind !== undefined ||
      input.baseBranch !== undefined ||
      input.machineId !== undefined ||
      input.instructions !== undefined,
    { message: "at least one preset field must be updated" },
  )
  .superRefine((input, ctx) => {
    if (
      input.environmentKind === "project-default" &&
      input.baseBranch !== undefined &&
      input.baseBranch !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["baseBranch"],
        message: "requires environmentKind new-worktree",
      });
    }
    if (
      input.environmentKind === "project-default" &&
      input.machineId !== undefined &&
      input.machineId !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["machineId"],
        message: "requires environmentKind new-worktree",
      });
    }
  });

const sequenceNameSchema = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/);
const sequenceNumberSchema = z.number().int().nonnegative().safe();
const sequenceSchema = z.object({ projectId: idSchema, name: sequenceNameSchema, next: sequenceNumberSchema, format: z.string() }).strict();
const sequenceClaimSchema = z.object({ id: z.number().int(), projectId: idSchema, name: sequenceNameSchema, value: sequenceNumberSchema, rendered: z.string(), taskId: idSchema.nullable(), taskKey: z.string(), prUrl: z.string().nullable(), threadId: z.string().nullable(), claimedAt: z.string(), state: z.enum(["active", "released"]), releasedAt: z.string().nullable(), reason: z.string().nullable() }).strict();
const sequenceKeySchema = z.object({ projectId: idSchema, name: sequenceNameSchema }).strict();

export const planAuthorSchema = z
  .object({
    kind: z.enum(["agent", "person"]),
    threadId: z.string().regex(/^thr_/).nullable().default(null),
    name: nonBlankStringSchema,
  })
  .strict();
export const planStateSchema = z.enum(PLAN_STATES);
/** Version metadata; bodies are read one version at a time. */
export const planVersionSchema = z
  .object({
    version: z.number().int().min(1),
    baseVersion: z.number().int().min(0),
    op: z.enum(PLAN_OPS),
    target: z.string().nullable(),
    summary: z.string(),
    author: planAuthorSchema,
    createdAt: z.string(),
    added: z.number().int().min(0),
    removed: z.number().int().min(0),
  })
  .strict();
/** Who approves the plan: the owner, or a reviewer thread. A plan stored before reviewers existed has the owner. */
export const planReviewerSchema = z
  .object({ kind: z.enum(["owner", "thread"]), threadId: z.string().regex(/^thr_/).nullable().default(null) })
  .strict();
/** The most the Recap field holds, in bytes of UTF-8. */
export const RECAP_MAX_BYTES = 4 * 1024;
/**
 * The Recap of a plan: its own field, written by the lead for the owner's information, and the owner's acknowledgement that he read it.
 * `acknowledged` means the acknowledged revision is the current one; `waiting` that the owner is waited on to read it (an approved plan
 * in a project with strict planning, a Recap, and an unread revision). `body` is null and `revision` counts on when it was cleared or never set.
 */
export const planRecapSchema = z
  .object({
    body: z.string().nullable(),
    revision: z.number().int().min(0),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
    acknowledged: z.boolean(),
    acknowledgedAt: z.string().nullable(),
    acknowledgedBy: z.string().nullable(),
    /** When the Recap was first acknowledged; set once and never cleared, whatever happens to the Recap later. */
    firstAcknowledgedAt: z.string().nullable(),
    /** The revision the owner last acknowledged and its exact text, both null unless that text is held (a Recap acknowledged before it was kept has none). */
    baselineRevision: z.number().int().min(1).nullable().default(null),
    baselineBody: z.string().nullable().default(null),
    waiting: z.boolean(),
    /** The project requires the owner's Approve on the Recap before executor, designer and QA starts. */
    approvalRequired: z.boolean().default(false),
    /** The owner approved this revision (his explicit Approve when the gate is on, the acknowledgement otherwise), has no standing objection to it and no refresh is owed. */
    approved: z.boolean().default(false),
    /** The revision the owner explicitly approved while the gate was on; null before the first such Approve and after an objection to it. */
    gateApprovedRevision: z.number().int().min(1).nullable().default(null),
    /** A scope change of the approved plan is waiting for the lead to save a new Recap. */
    refreshRequired: z.boolean().default(false),
    /** The owner's request for changes to one revision; it blocks only while that revision is the current one. */
    changesRequested: z.object({ revision: z.number().int().min(1), comment: z.string(), at: z.string().nullable(), by: z.string().nullable() }).strict().nullable().default(null),
  })
  .strict();
export type PlanRecap = z.infer<typeof planRecapSchema>;
/**
 * Whether the start of an executor, designer or QA session on the card is held back by the owner's Approve on the Recap, and why (the contract Spawn Gate reads).
 * Always the card's current state, whatever plan version a read asked for. `blocked` is only true while `enabled`; `reason` says what is missing, `approved`
 * and `fast_path` (a recorded plan exemption and no plan) and `planning_not_required` open the gate.
 */
export const recapGateSchema = z
  .object({
    enabled: z.boolean(),
    blocked: z.boolean(),
    reason: z.enum(["off", "planning_not_required", "fast_path", "plan_not_approved", "recap_refresh_required", "recap_missing", "recap_changes_requested", "recap_not_approved", "approved"]),
    recapRevision: z.number().int().min(1).nullable(),
    approvedRecapRevision: z.number().int().min(1).nullable(),
  })
  .strict();
export type RecapGateState = z.infer<typeof recapGateSchema>;
export const taskPlanHeadSchema = z
  .object({
    taskId: idSchema,
    format: z.enum(PLAN_FORMATS),
    version: z.number().int().min(1),
    state: planStateSchema,
    updatedAt: z.string(),
    updatedBy: planAuthorSchema,
    reviewer: planReviewerSchema,
    /** The version that was submitted for review; null when the plan was never submitted with a reviewer. */
    reviewVersion: z.number().int().min(1).nullable(),
    /** The version the plan was last approved at; it never clears, and a newer approval moves it forward. Null before the first approval. */
    approvedVersion: z.number().int().min(1).nullable().default(null),
    /** When that approval happened; null before the first approval, and for a plan whose approval time could not be recovered. */
    approvedAt: z.string().nullable().default(null),
    /** When the first `scope` edit since the current approval was saved; every approval clears it. While set, the next review is a full one. */
    scopeChangedAt: z.string().nullable().default(null),
    /** The Recap state in a project with strict planning; null when strict planning is off. */
    recap: planRecapSchema.nullable().default(null),
    /** The version of the first approval; set once and never moved. */
    firstApprovedVersion: z.number().int().min(1).nullable().default(null),
  })
  .strict();
export const PLAN_REVIEW_OUTCOMES = ["pending", "changes_requested", "approved", "superseded", "reassigned"] as const;
/** One review attempt: a plan version, the reviewer it went to and how that attempt ended. */
export const planReviewSchema = z
  .object({
    version: z.number().int().min(1),
    reviewer: planReviewerSchema,
    submittedByThread: z.string().regex(/^thr_/).nullable(),
    submittedAt: z.string(),
    outcome: z.enum(PLAN_REVIEW_OUTCOMES),
    decidedAt: z.string().nullable(),
    decidedBy: z.string().nullable(),
  })
  .strict();
const planErrorCodes = ["planning_off", "plan_conflict", "plan_no_change", "plan_invalid", "plan_archived", "plan_state", "secret_detected", "plan_frozen", "plan_iteration_limit", "stale_recap"] as const;
/** What happened to the notice of a saved scope change: told, failed (with the reason), or no live manager (`gone`: it is archived or deleted; `none`: the project has none), or `disabled` (the project turned these notices off: no manager was looked up and nothing was sent). */
export const scopeNoticeSchema = z
  .object({ recipient: z.string().nullable(), outcome: z.enum(["told", "failed", "gone", "none", "disabled"]), reason: z.string().optional() })
  .strict();
export type ScopeNotice = z.infer<typeof scopeNoticeSchema>;
const planErrorSchema = z
  .object({
    code: z.enum(planErrorCodes),
    message: z.string(),
  })
  .strict();
const planMutationResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), plan: taskPlanHeadSchema, version: planVersionSchema.nullable() }).strict(),
  z.object({ ok: z.literal(false), error: planErrorSchema }).strict(),
]);
/** `owner` or a thread id; the plan author picks it on submit. */
export const planReviewerInputSchema = z.string().regex(/^(owner|thr_[A-Za-z0-9_-]+)$/, "use owner or a thread id such as thr_example");
const planSubmitResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      plan: taskPlanHeadSchema,
      version: z.null(),
      /** `submitted` is a new review, `resent` a repeat to the same reviewer (no new event), `reassigned` a change of reviewer. */
      outcome: z.enum(["submitted", "resent", "reassigned"]),
      /** The wake of the reviewer thread; null when the owner reviews. */
      delivered: z.enum(["sent", "failed"]).nullable(),
      /** What to do when the wake failed. */
      deliveryHint: z.string().nullable(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: planErrorSchema }).strict(),
]);
const planDeliverySchema = z.enum(["sent", "failed", "no_thread"]);
/** An owner's state change; `deliveries` lists who was told about an approval or a request for changes (empty when nothing was sent). */
const planStateResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      plan: taskPlanHeadSchema,
      version: planVersionSchema.nullable(),
      deliveries: z.array(z.object({ role: z.enum(["actor", "copy"]), delivered: planDeliverySchema, threadId: z.string().nullable() }).strict()).default([]),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: planErrorSchema }).strict(),
]);
/** On a frozen plan an agent declares what its change is: a fix inside the approved scope, or a new or changed part. */
export const PLAN_EDIT_KINDS = ["defect", "scope"] as const;
const planWriteBase = { taskId: idSchema, baseVersion: z.number().int().min(0), summary: z.string(), author: planAuthorSchema, editKind: z.enum(PLAN_EDIT_KINDS).optional() };
/** One save may carry 1 to 32 edits; their serialized JSON is at most 512 KiB. */
export const PLAN_BATCH_MAX_EDITS = 32;
export const PLAN_BATCH_MAX_BYTES = 512 * 1024;
/**
 * Strictness for the batch objects, checked on the raw input before zod reads it, with a fixed diagnostic that holds only the path.
 * zod's own strict error carries the caller's key names, which are unguarded draft text, and a looseObject cannot be checked after
 * the parse: it drops an own `__proto__` key that JSON.parse produced. Only own keys count, so `constructor` and `toString` are unknown.
 */
const hasUnknownField = (value: unknown, allowed: readonly string[]) =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).some((key) => !allowed.includes(key));
const BATCH_EDIT_FIELDS = { section: ["op", "section", "body"], fragment: ["op", "find", "replace"] } as const;
const BATCH_INPUT_FIELDS = [...Object.keys(planWriteBase), "op", "edits"];
const opOf = (value: unknown) => (typeof value === "object" && value !== null ? (value as { op?: unknown }).op : undefined);
const batchEditsArray = z
  .array(
    z.discriminatedUnion("op", [
      z.object({ op: z.literal("section"), section: z.string(), body: z.string() }),
      z.object({ op: z.literal("fragment"), find: z.string(), replace: z.string() }),
    ]),
  )
  .min(1)
  .max(PLAN_BATCH_MAX_EDITS)
  .refine((edits) => new TextEncoder().encode(JSON.stringify(edits)).length <= PLAN_BATCH_MAX_BYTES, { message: `The edits exceed ${PLAN_BATCH_MAX_BYTES / 1024} KiB` });
// The cast keeps the declared type: the guard stage in front only adds the raw-key check.
export const planBatchEditsSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (!Array.isArray(raw)) return;
    raw.forEach((edit, index) => {
      const op = opOf(edit);
      if ((op === "section" || op === "fragment") && hasUnknownField(edit, BATCH_EDIT_FIELDS[op])) ctx.addIssue({ code: "custom", message: "Unknown field", path: [index] });
    });
  })
  .pipe(batchEditsArray) as unknown as typeof batchEditsArray;
const savePlanUnion = z.discriminatedUnion("op", [
  z.object({ ...planWriteBase, op: z.literal("replace"), body: z.string() }).strict(),
  z.object({ ...planWriteBase, op: z.literal("section"), section: z.string(), body: z.string() }).strict(),
  z.object({ ...planWriteBase, op: z.literal("fragment"), find: z.string(), replace: z.string() }).strict(),
  z.object({ ...planWriteBase, op: z.literal("batch"), edits: planBatchEditsSchema }),
  z.object({ ...planWriteBase, op: z.literal("restore"), restoreVersion: z.number().int().min(1) }).strict(),
]);
const savePlanInputSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (opOf(raw) === "batch" && hasUnknownField(raw, BATCH_INPUT_FIELDS)) ctx.addIssue({ code: "custom", message: "Unknown field" });
  })
  .pipe(savePlanUnion) as unknown as typeof savePlanUnion;
export const SETTABLE_PLAN_STATES = ["in_review", "approved", "changes_requested"] as const;

export const planNoteKindSchema = z.enum(PLAN_NOTE_KINDS);
export const planNoteStateSchema = z.enum(PLAN_NOTE_STATES);
/** An owner's note on the plan; the anchor (exact, prefix, suffix) is null for a general note. */
export const planNoteSchema = z
  .object({
    id: idSchema,
    taskId: idSchema,
    number: z.number().int().min(1),
    kind: planNoteKindSchema,
    exact: z.string().max(PLAN_NOTE_QUOTE_MAX).nullable(),
    prefix: z.string().max(PLAN_NOTE_CONTEXT_MAX).nullable(),
    suffix: z.string().max(PLAN_NOTE_CONTEXT_MAX).nullable(),
    headingPath: z.string().max(PLAN_NOTE_HEADING_MAX).nullable(),
    madeOnVersion: z.number().int().min(1),
    body: z.string().max(PLAN_NOTE_BODY_MAX),
    state: planNoteStateSchema,
    sentInVersion: z.number().int().min(1).nullable(),
    sentAt: z.string().nullable(),
    reply: z.string().max(PLAN_NOTE_BODY_MAX).nullable(),
    replyBy: z.string().nullable(),
    repliedAt: z.string().nullable(),
    addressedInVersion: z.number().int().min(1).nullable(),
    authorName: nonBlankStringSchema,
    /** `person` is the owner; `thread` is a reviewer thread. Older notes are the owner's. */
    authorKind: z.enum(["person", "thread"]).default("person"),
    authorThread: z.string().regex(/^thr_/).nullable().default(null),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
/** Notes per state; `open` are the sent ones the agent has not answered yet. */
export const planNoteCountsSchema = z
  .object({ draft: z.number().int().min(0), open: z.number().int().min(0), addressed: z.number().int().min(0), resolved: z.number().int().min(0) })
  .strict();
const planNoteErrorSchema = z
  .object({ code: z.enum(planErrorCodes), message: z.string() })
  .strict();
const planNoteResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), note: planNoteSchema }).strict(),
  z.object({ ok: z.literal(false), error: planNoteErrorSchema }).strict(),
]);
const createPlanNoteInputSchema = z
  .object({
    taskId: idSchema,
    kind: planNoteKindSchema,
    exact: z.string().max(PLAN_NOTE_QUOTE_MAX).nullish(),
    prefix: z.string().max(PLAN_NOTE_CONTEXT_MAX).nullish(),
    suffix: z.string().max(PLAN_NOTE_CONTEXT_MAX).nullish(),
    headingPath: z.string().max(PLAN_NOTE_HEADING_MAX).nullish(),
    /** The version the selection was made on; defaults to the current one. */
    madeOnVersion: z.number().int().min(1).optional(),
    body: z.string().max(PLAN_NOTE_BODY_MAX).default(""),
    authorName: nonBlankStringSchema.default("You"),
  })
  .strict();
export const recapNoteKindSchema = z.enum(RECAP_NOTE_KINDS);
/** The owner's note on a quoted passage of one Recap revision. Numbered R1, R2 … per card; `madeOnRevision` never changes. */
export const recapNoteSchema = z
  .object({
    id: idSchema,
    taskId: idSchema,
    number: z.number().int().min(1),
    kind: recapNoteKindSchema,
    exact: z.string().min(1).max(PLAN_NOTE_QUOTE_MAX),
    prefix: z.string().max(PLAN_NOTE_CONTEXT_MAX),
    suffix: z.string().max(PLAN_NOTE_CONTEXT_MAX),
    madeOnRevision: z.number().int().min(1),
    body: z.string().max(PLAN_NOTE_BODY_MAX),
    state: planNoteStateSchema,
    sentInRevision: z.number().int().min(1).nullable(),
    sentAt: z.string().nullable(),
    reply: z.string().max(PLAN_NOTE_BODY_MAX).nullable(),
    replyBy: z.string().nullable(),
    repliedAt: z.string().nullable(),
    addressedInRevision: z.number().int().min(1).nullable(),
    authorName: nonBlankStringSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
const recapNoteResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), note: recapNoteSchema }).strict(),
  z.object({ ok: z.literal(false), error: planNoteErrorSchema }).strict(),
]);
const createRecapNoteInputSchema = z
  .object({
    taskId: idSchema,
    kind: recapNoteKindSchema,
    exact: z.string().min(1).max(PLAN_NOTE_QUOTE_MAX),
    prefix: z.string().max(PLAN_NOTE_CONTEXT_MAX).default(""),
    suffix: z.string().max(PLAN_NOTE_CONTEXT_MAX).default(""),
    /** The Recap revision on screen when the passage was selected; it must still be the current one. */
    revision: z.number().int().min(1),
    body: z.string().max(PLAN_NOTE_BODY_MAX).default(""),
    authorName: nonBlankStringSchema.default("You"),
  })
  .strict();
const planReviewResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      plan: taskPlanHeadSchema,
      delivered: planDeliverySchema,
      threadId: z.string().nullable(),
      /** One entry per recipient: the actor, who gets the actionable message, and an informational copy for the other thread. */
      deliveries: z.array(z.object({ role: z.enum(["actor", "copy"]), delivered: planDeliverySchema, threadId: z.string().nullable() }).strict()),
      notes: z.number().int().min(0),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: planNoteErrorSchema }).strict(),
]);

/** Why a queued card is not started yet; computed when read, never stored. `readAt` is when the capacity behind it was read. */
export const queueWaitingSchema = z.object({
  reason: z.enum(["blocked", "recap_approval", "scheduled", "behind_head", "project_limit", "capacity_full", "capacity_unknown", "no_manager", "no_live_manager", "ready", "reminding", "reminder_failed", "reminded", "reminder_unconfirmed", "reminder_on_card", "auto_start", "auto_launching", "auto_retry_wait", "auto_refused", "auto_reconcile", "auto_manager_wait", "auto_gate_wait", "auto_skipped", "delivery_held"]),
  detail: z.string(), readAt: z.string().optional(),
  blockers: z.array(z.object({ key: z.string(), status: z.string() }).strict()).optional(),
}).strict();
const queueKindSchema = z.enum(["executor", "start"]);
const queueEntrySchema = z.object({ taskId: idSchema, key: z.string(), title: z.string(), status: z.string(), position: z.number().int().positive(), addedBy: z.string(), addedAt: z.string(), waiting: queueWaitingSchema.optional() }).strict();
/** One card of the project's single queue; `threadId` is the lead it is queued for (null: no lead). */
const projectQueueEntrySchema = queueEntrySchema.extend({ threadId: z.string().nullable() }).strict();
/** A read-only group of the cards queued for one lead (`threadId`), or for none (null); positions are the project-wide ranks. */
const queueSchema = z.object({ projectId: idSchema, kind: queueKindSchema, threadId: z.string().nullable(), entries: z.array(queueEntrySchema) }).strict();
const queueResultSchema = z.object({ changeId: z.string(), taskId: idSchema, kind: queueKindSchema, threadId: z.string().nullable(), projectId: idSchema, position: z.number().int().positive() }).strict();
/** Where a card stands in the project's queue: `position` is its project-wide rank, `lanePosition` its place among the cards queued for the same lead (1 is the lead's current card), `threadId` the lead (null: none), `waiting` says why it is not started. */
export const cardQueueSchema = z.object({ kind: queueKindSchema, threadId: z.string().nullable(), position: z.number().int().positive(), lanePosition: z.number().int().positive().optional(), waiting: queueWaitingSchema.optional() }).strict();

/** The provider, model and options of an agent start (no preset); `permissionMode` is `auto` when not given. */
export const startAgentSchema = z.object({
  providerId: nonBlankStringSchema, model: nonBlankStringSchema, reasoningLevel: nonBlankStringSchema.optional(), serviceTier: nonBlankStringSchema.optional(), permissionMode: presetPermissionModeSchema.optional(),
}).strict();
export type StartAgent = z.infer<typeof startAgentSchema>;
/** A card's scheduled start (schedule/): a time and what launches at it. */
export const scheduledStartSchema = z.object({
  id: z.string(), taskId: idSchema, at: z.string(), mode: z.enum(["spawn_gate", "preset"]),
  state: z.enum(["scheduled", "launching", "launched", "refused", "unknown", "canceled"]),
  setter: z.string(), manual: z.boolean().optional(), builderArgs: z.array(z.string()).optional(), presetId: z.string().optional(), presetName: z.string().optional(), agent: startAgentSchema.optional(), brief: z.string().optional(),
  threadId: z.string().optional(), parentThreadId: z.string().optional(), error: z.string().optional(), reasonCode: z.string().optional(), policyError: z.string().optional(),
}).strict();
/** What the card JSON and the board chips carry of it. */
export const cardScheduledStartSchema = z.object({
  at: z.string(), mode: z.enum(["spawn_gate", "preset"]), state: z.enum(["scheduled", "launching", "launched", "refused", "unknown", "canceled"]),
  setter: z.string(), manual: z.boolean().optional(), agent: startAgentSchema.optional(), threadId: z.string().optional(), error: z.string().optional(),
}).strict();
const startLaunchInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("gate"), args: z.array(z.string()).max(64).optional() }).strict(),
  z.object({ kind: z.literal("preset"), presetId: idSchema, brief: z.string().max(20_000).optional() }).strict(),
  z.object({ kind: z.literal("agent"), brief: z.string().max(20_000).optional(), ...startAgentSchema.shape }).strict(),
]);
/** A start now launches through Spawn Gate's builder or an agent (a preset is only for a scheduled start), or, for the first card of an executor queue, sends the card to that session (`thread`, no arguments). */
const startNowLaunchSchema = z.discriminatedUnion("kind", [startLaunchInputSchema.options[0], startLaunchInputSchema.options[2], z.object({ kind: z.literal("thread") }).strict()]);
/** A manual start of a queued card to its executor session: `sent`, a definite `failed`, or an `unknown` outcome that only a person resolves. */
export const queueStartSchema = z.object({ id: z.string(), taskId: idSchema, threadId: z.string(), state: z.enum(["sending", "sent", "failed", "unknown"]), error: z.string().optional() }).strict();
export type QueueStartInfo = z.infer<typeof queueStartSchema>;
const startLogRowSchema = z.object({ id: z.number().int(), taskId: z.string().nullable(), taskKey: z.string().nullable(), projectId: z.string().nullable(), startId: z.string().nullable(), at: z.string(), event: z.string(), actor: z.string().nullable(), detail: z.record(z.string(), z.unknown()) }).strict();
const scheduleResultSchema = z.object({ scheduledStart: scheduledStartSchema }).strict();

/** A UTC instant exactly as `toISOString` writes it, so the text compares like the stored times. Never throws on a malformed value. */
function isIsoInstant(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export const decisionDeliverySchema = z.object({
  outcome: z.enum(["sent", "no_lead", "recipient_unavailable", "failed", "skipped"]),
  targetThreadId: z.string().nullable(),
  reason: z.string().nullable(),
}).strict();
export const decisionContextSchema = z.object({
  latestDecision: z.object({ id: z.string(), text: z.string(), author: z.string(), time: z.string() }).strict().nullable(),
  latestOwnerAnswer: z.object({ questionId: z.string(), text: z.string(), author: z.string(), time: z.string(), revision: z.number().int() }).strict().nullable(),
  earlierDecisionCount: z.number().int().nonnegative(), earlierOwnerAnswerCount: z.number().int().nonnegative(),
  decisionHistoryCommand: z.string(), ownerAnswerHistoryCommand: z.string(),
}).strict();

export const tasksRpcContract = {
  listReportTypes: {
    input: z.object({projectId: z.string()}).strict(),
    output: z.object({projectId: z.string(), types: z.array(z.object({kind: z.string(), when: z.string().nullable(), action: z.string().nullable(), recipient: z.enum(["lead", "manager", "both", "up", "none"]), deliveryMode: z.enum(["queue", "steer"])}).strict())}).strict(),
  },
  updatePauseMode: {
    input: z.object({ projectId: idSchema, mode: z.enum(["off", "on"], { error: (issue) => (issue.input === "ab" ? "the A/B trial was ended; choose on or off" : undefined) }) }).strict(),
    output: z.object({ mode: z.enum(["off", "on"]) }).strict(),
  },
  // The project's one ordered queue of cards: each card names the lead it is queued for, or none. `queueList` is its read-only projection by lead.
  projectQueueList: {
    input: z.object({ projectId: idSchema }).strict(),
    output: z.object({ entries: z.array(projectQueueEntrySchema) }).strict(),
  },
  // The cards grouped by the lead they are queued for (or the ones with no lead); positions are the project-wide ranks.
  queueList: {
    input: z.object({ threadId: z.string().startsWith("thr_").optional(), projectId: idSchema.optional(), start: z.boolean().optional() }).strict()
      .refine((value) => value.threadId || value.projectId, "threadId or projectId is required").refine((value) => !value.start || (value.projectId && !value.threadId), "the cards with no lead are asked for by projectId alone"),
    output: z.object({ queues: z.array(queueSchema) }).strict(),
  },
  queueAdd: {
    input: z.object({ taskId: idSchema, threadId: z.string().startsWith("thr_").optional(), start: z.boolean().optional(), position: z.number().int().min(1).optional(), actor: z.string().min(1) }).strict()
      .refine((value) => Boolean(value.threadId) !== Boolean(value.start), "name a lead thread or no lead (start), exactly one"),
    output: queueResultSchema,
  },
  queueMove: {
    input: z.object({ taskId: idSchema, position: z.number().int().min(1), actor: z.string().min(1) }).strict(),
    output: queueResultSchema,
  },
  queueRemove: {
    input: z.object({ taskId: idSchema, actor: z.string().min(1) }).strict(),
    output: queueResultSchema,
  },
  // The daily evidence of repeating queue reminders: idle-ready hours (the project once, and per queue head), reminders sent, and the latest reminders.
  queueIdleReport: {
    input: z.object({ projectId: idSchema, days: z.number().int().min(1).max(120).optional() }).strict(),
    output: z.object({
      days: z.array(z.object({ day: z.string(), idleReadyHours: z.number(), reminders: z.number().int(), headHours: z.record(z.string(), z.number()) }).strict()),
      digests: z.array(z.object({ createdAt: z.string(), cause: z.string(), state: z.string(), attempts: z.number().int(), ready: z.array(z.string()) }).strict()),
    }).strict(),
  },
  // The daily evidence of the working-on-a-not-started-card reminders: distinct cards and observed card-hours (executor work and inherited parent links apart), confirmed reminders and what followed, and the sampling coverage.
  workingNotStartedReport: {
    input: z.object({ projectId: idSchema, days: z.number().int().min(1).max(120).optional() }).strict(),
    output: z.object({
      mode: z.enum(["off", "measure", "remind"]),
      days: z.array(z.object({
        day: z.string(),
        executor: z.object({ cards: z.number().int(), cardHours: z.number() }).strict(),
        parent: z.object({ cards: z.number().int(), cardHours: z.number() }).strict(),
        reminders: z.object({
          executor: z.object({ enqueued: z.number().int(), delivered: z.number().int(), withdrawn: z.number().int(), followedByMove: z.number().int() }).strict(),
          parent: z.object({ enqueued: z.number().int(), delivered: z.number().int(), withdrawn: z.number().int(), followedByMove: z.number().int(), followedByDetach: z.number().int() }).strict(),
        }).strict(),
        measured: z.number().int(),
        coverage: z.object({ sweeps: z.number().int(), unknownObservations: z.number().int() }).strict(),
      }).strict()),
      recent: z.array(z.object({ createdAt: z.string(), cause: z.string(), kind: z.enum(["executor", "parent"]), key: z.string(), status: z.string(), recipient: z.string().nullable(), state: z.string(), confirmedAt: z.string().nullable(), admittedAt: z.string().nullable(), withdrawnAt: z.string().nullable(), followed: z.enum(["status", "detached"]).nullable(), withdrawnBecause: z.string().nullable() }).strict()),
    }).strict(),
  },
  updateQueueMode: {
    input: z.object({ projectId: idSchema, mode: z.enum(["off", "on"], { error: (issue) => (issue.input === "trial" ? "trial was removed; use on or off" : undefined) }) }).strict(),
    output: z.object({ mode: z.enum(["off", "on"]) }).strict(),
  },
  // A card's scheduled start: at its time Work Board launches the session (Spawn Gate's start, or a preset). `actor` is a thread id, or `owner` from the app.
  scheduleStart: {
    input: z.object({ taskId: idSchema, at: z.string().min(1), launch: startLaunchInputSchema, actor: z.string().min(1) }).strict(),
    output: scheduleResultSchema,
  },
  // Start now: validates the launch, then runs a start due this moment through the same launch path; the answer is the start's final state.
  startNow: {
    input: z.object({ taskId: idSchema, launch: startNowLaunchSchema, actor: z.string().min(1) }).strict(),
    output: z.union([scheduleResultSchema, z.object({ queueStart: queueStartSchema }).strict()]),
  },
  // The answer to a start to a session whose outcome is unknown: it arrived (`sent`) or it did not (`not-sent`).
  resolveQueueStart: {
    input: z.object({ taskId: idSchema, outcome: z.enum(["sent", "not-sent"]), actor: z.string().min(1) }).strict(),
    output: z.object({ queueStart: queueStartSchema }).strict(),
  },
  changeScheduledStart: {
    input: z.object({ taskId: idSchema, at: z.string().min(1).optional(), launch: startLaunchInputSchema.optional(), actor: z.string().min(1) }).strict(),
    output: scheduleResultSchema,
  },
  cancelScheduledStart: {
    input: z.object({ taskId: idSchema, reason: z.string().max(300).optional(), actor: z.string().min(1) }).strict(),
    output: scheduleResultSchema,
  },
  resolveScheduledStart: {
    input: z.object({ taskId: idSchema, launchedThreadId: z.string().startsWith("thr_").optional(), stoppedThreadId: z.string().startsWith("thr_").optional(), notLaunched: z.boolean().optional(), actor: z.string().min(1) }).strict()
      .refine((value) => Number(value.launchedThreadId !== undefined) + Number(value.stoppedThreadId !== undefined) + Number(value.notLaunched === true) === 1, "give launchedThreadId, stoppedThreadId or notLaunched, exactly one"),
    output: scheduleResultSchema,
  },
  getScheduledStart: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ scheduledStart: scheduledStartSchema.nullable() }).strict(),
  },
  // What a start form needs: how the project's sessions launch (null when the policy could not be read) and the defaults.
  scheduleOptions: {
    input: z.object({ projectId: idSchema }).strict(),
    output: z.object({ mode: z.enum(["spawn_gate", "preset"]).nullable(), error: z.string().optional(), defaultArgs: z.string(), presets: z.array(z.object({ id: z.string(), name: z.string() }).strict()) }).strict(),
  },
  // The dry run of a start form's Check button; a refusal is the answer, not a failure.
  checkScheduledStart: {
    input: z.object({ taskId: idSchema, launch: startLaunchInputSchema, actor: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean(), mode: z.enum(["spawn_gate", "preset"]).optional(), error: z.string().optional(), reasonCode: z.string().optional() }).strict(),
  },
  listScheduledStartLog: {
    input: z.object({ taskId: idSchema.optional(), projectId: idSchema.optional(), limit: z.number().int().min(1).max(1000).optional() }).strict().refine((value) => value.taskId || value.projectId, "taskId or projectId is required"),
    output: z.object({ events: z.array(startLogRowSchema) }).strict(),
  },
  pauseTask: {
    input: z.object({ taskId: idSchema, reason: z.string().trim().min(1).max(300), durationMs: z.number().int().min(60000), actor: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true), until: z.string() }).strict(),
  },
  resumeTask: {
    input: z.object({ taskId: idSchema, actor: z.string().min(1) }).strict(),
    output: z.object({ ended: z.number().int().nonnegative(), pending: z.boolean(), diagnostic: z.string().nullable() }).strict(),
  },
  listPauses: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ pauses: z.array(z.object({ id: z.string(), source: z.string(), signal: z.string(), threadId: z.string(), reason: z.string(), startedAt: z.string(), until: z.string().nullable() }).strict()), automatic: z.string(), pendingResume: z.boolean() }).strict(),
  },
  listPauseLog: {
    input: z.object({ taskId: idSchema.optional(), projectId: idSchema.optional(), since: z.string().datetime().optional(), cursor: z.number().int().positive().optional(), limit: z.number().int().min(1).max(200).default(50) }).strict(),
    output: z.object({ entries: z.array(z.record(z.string(), z.unknown())), nextCursor: z.number().nullable() }).strict(),
  },
  // One per-project setting at a time; without a key, get lists them all.
  "config.get": {
    input: z.object({ projectId: z.string(), key: z.string().optional() }).strict(),
    output: z.object({ projectId: z.string(), values: z.record(z.string(), z.unknown()) }).strict(),
  },
  // `expected` (git.* keys): the stored value the change was built on; the write is refused when it differs.
  // `expected` (sessionRoles): the revision the roles were read at; `authorization`: the manager's one-use reference for sessionRoles.
  "config.set": {
    input: z.object({ projectId: z.string(), key: z.string(), value: z.unknown(), expected: z.unknown().optional(), authorization: z.string().min(1).optional() }).strict(),
    output: z.object({ projectId: z.string(), key: z.string(), value: z.unknown() }).strict(),
  },
  // The native global fields Work Board owns, written only for the keys given; the settings page's General group.
  // `expected`: the stored values the change was built on; a write over values changed meanwhile is refused.
  "globalSettings.set": {
    input: z.object({ values: globalSettingsPatchSchema, expected: globalSettingsPatchSchema.optional() }).strict(),
    output: z.object({ values: globalSettingsPatchSchema }).strict(),
  },
  // The stored native fields with their defaults, for a page that has to reread them after a refused write.
  "globalSettings.get": {
    input: z.object({}).strict(),
    output: z.object({ values: globalSettingsPatchSchema }).strict(),
  },
  ...storageMethods,
  listTaskDependencies: {
    input: z.object({ taskId: idSchema }).strict(),
    output: taskDependenciesSchema,
  },
  addTaskDependency: {
    input: z.object({ taskId: idSchema, blockingTaskId: idSchema, authorName: nonBlankStringSchema.default("Owner") }).strict(),
    output: z.object({ changed: z.boolean() }).strict(),
  },
  removeTaskDependency: {
    input: z.object({ taskId: idSchema, blockingTaskId: idSchema, authorName: nonBlankStringSchema.default("Owner") }).strict(),
    output: z.object({ changed: z.boolean() }).strict(),
  },
  addTaskRelation: {
    input: z.object({ taskId: idSchema, relatedTaskId: idSchema, authorName: nonBlankStringSchema.default("Owner") }).strict(),
    output: z.object({ changed: z.boolean() }).strict(),
  },
  removeTaskRelation: {
    input: z.object({ taskId: idSchema, relatedTaskId: idSchema, authorName: nonBlankStringSchema.default("Owner") }).strict(),
    output: z.object({ changed: z.boolean() }).strict(),
  },
  ...gitSyncMethods,
  createSequence: { input: sequenceKeySchema.extend({ next: sequenceNumberSchema, format: z.string().max(40).default("{n}") }), output: z.object({ sequence: sequenceSchema }).strict() },
  listSequences: { input: z.object({ projectId: idSchema }).strict(), output: z.object({ sequences: z.array(sequenceSchema) }).strict() },
  showSequence: { input: sequenceKeySchema, output: z.object({ sequence: sequenceSchema, claims: z.array(sequenceClaimSchema) }).strict() },
  setSequenceNext: { input: sequenceKeySchema.extend({ next: sequenceNumberSchema, force: z.boolean().default(false) }), output: z.object({ sequence: sequenceSchema }).strict() },
  deleteSequence: { input: sequenceKeySchema, output: z.object({ deleted: z.boolean() }).strict() },
  claimSequence: { input: sequenceKeySchema.extend({ taskId: idSchema, prUrl: z.string().url().nullable().default(null), threadId: z.string().nullable().default(null), another: z.boolean().default(false) }), output: z.object({ claim: sequenceClaimSchema }).strict() },
  releaseClaim: { input: sequenceKeySchema.extend({ value: sequenceNumberSchema, reason: nonBlankStringSchema }), output: z.object({ claim: sequenceClaimSchema }).strict() },
  listTaskClaims: { input: z.object({ taskId: idSchema }).strict(), output: z.object({ claims: z.array(sequenceClaimSchema) }).strict() },

  ...lockMethods,
  ...activeLimitMethods,
  ...attentionUiMethods,
  createFolder: {
    input: z
      .object({
        name: nonBlankStringSchema,
        parentFolderId: idSchema.nullable().default(null),
      })
      .strict(),
    output: z.object({ folder: folderSchema }).strict(),
  },
  renameFolder: {
    input: z
      .object({ folderId: idSchema, name: nonBlankStringSchema })
      .strict(),
    output: z.object({ folder: folderSchema }).strict(),
  },
  moveFolder: {
    input: z
      .object({ folderId: idSchema, parentFolderId: idSchema.nullable() })
      .strict(),
    output: z.object({ folder: folderSchema }).strict(),
  },
  deleteFolder: {
    input: z.object({ folderId: idSchema }).strict(),
    output: z
      .object({
        deleted: z.boolean(),
        movedProjectIds: z.array(idSchema),
        movedFolderIds: z.array(idSchema),
      })
      .strict(),
  },
  listFolders: {
    input: z.null(),
    output: z.object({ folders: z.array(folderSchema) }).strict(),
  },
  getBoardPreferences: {
    input: z.null(),
    output: boardPreferencesSchema,
  },
  setBoardPreferences: {
    input: boardPreferencesSchema,
    output: boardPreferencesSchema,
  },
  createProject: {
    input: z
      .object({
        name: nonBlankStringSchema,
        prefix: projectPrefixSchema,
        color: nonBlankStringSchema,
        folderId: idSchema.nullable().default(null),
        linkedBbProjectId: z
          .string()
          .startsWith("proj_")
          .nullable()
          .default(null),
      })
      .strict(),
    output: z.object({ project: projectSchema }).strict(),
  },
  // The project's session roles. The write is the owner's app route (the general settings convention: no call proves the owner);
  // the project's manager writes them through `config.set sessionRoles` with a one-use authorization instead.
  getSessionRoles: {
    input: z.object({ projectId: idSchema }).strict(),
    output: sessionRoleCatalogSchema,
  },
  updateSessionRoles: {
    input: z.object({ projectId: idSchema, roles: z.array(sessionRoleSchema), expectedRevision: z.number().int().min(0) }).strict(),
    output: sessionRoleCatalogSchema,
  },
  updateProject: {
    input: updateProjectInputSchema,
    output: z.object({ project: projectSchema }).strict(),
  },
  renameProjectPrefix: {
    input: z
      .object({ projectId: idSchema, prefix: projectPrefixSchema })
      .strict(),
    output: projectMutationResultSchema,
  },
  deleteProject: {
    input: z
      .object({ projectId: idSchema, force: z.boolean().default(false) })
      .strict(),
    output: projectDeleteResultSchema,
  },
  listProjects: {
    input: z.object({ folderId: idSchema.nullable().optional() }).strict(),
    output: z.object({ projects: z.array(projectSchema) }).strict(),
  },
  // What deleting a status would touch: the cards of the project in each status, archived ones counted apart.
  statusCardCounts: {
    input: z.object({ projectId: idSchema }).strict(),
    output: z.object({ counts: z.record(z.string(), z.object({ cards: z.number().int(), archived: z.number().int() }).strict()) }).strict(),
  },
  createTask: {
    input: z
      .object({
        projectId: idSchema,
        idempotencyKey: z.string().min(1).max(200).optional(),
        dodItems: z.array(z.string()).optional(),
        agentThreadId: evidenceThreadSchema.nullable().optional(),
        title: nonBlankStringSchema,
        description: z.string().default(""),
        status: taskStatusSchema.optional(),
        priority: taskPrioritySchema.default("none"),
        dueDate: dueDateSchema.nullable().default(null),
        parentTaskId: idSchema.nullable().default(null),
        type: z.enum(TASK_TYPES).default("task"),
        epicId: idSchema.nullable().default(null),
        labelIds: taskLabelsSchema.default([]),
        template: nonBlankStringSchema.optional(),
        // Ignored since executors were removed (0.33); still accepted because Answers sends it.
        requesterThreadId: z.string().nullable().optional(),
      })
      .strict(),
    output: taskMutationResultSchema,
  },
  listQuestions: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ questions: z.array(questionSchema.safeExtend({
      /** The card that holds the other end of a supersede link that leaves this card (read side only; never stored or exported). */
      supersedesTask: questionLinkedTaskSchema.optional(),
      supersededByTask: questionLinkedTaskSchema.optional(),
      answerCommentId: idSchema.nullable().optional(),
      answerAttachments: z.array(z.object({ id: idSchema, fileName: z.string(), mime: z.string(), sizeBytes: z.number().int().nonnegative() }).strict()).optional(),
      /** Oracle's part in this revision (read side only, never stored or exported): holding the question, or the author of its saved answer. */
      oracle: z.object({ state: z.enum(["pending", "assigned", "answered"]), threadId: z.string() }).strict().optional(),
    })) }).strict(),
  },
  questionCounts: {
    input: z.object({ taskIds: z.array(idSchema).max(500) }).strict(),
    output: z
      .object({
        counts: z.array(
          z
            .object({
              taskId: idSchema,
              unanswered: z.number().int().nonnegative(),
              decisions: z.number().int().nonnegative().default(0),
              checks: z.number().int().nonnegative().default(0),
              waitingOnOwner: z.boolean().default(false),
              /** The owner is waited on to read the plan's Recap; it is counted in `unanswered` and in `waitingOnOwner`. */
              recapWaiting: z.boolean().default(false),
              newestUnansweredAt: z.string().nullable().default(null),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  createQuestion: {
    input: z
      .object({
        ...checkNoteInputs,
        authorName: nonBlankStringSchema.optional(),
        taskId: idSchema,
        kind: z.enum(["decision", "check"]).default("decision"),
        askedByThread: evidenceThreadSchema.nullable().default(null),
        prompt: nonBlankStringSchema.max(10_000),
        steps: z.array(nonBlankStringSchema.max(500)).max(10).optional(),
        mode: z.enum(["single", "multiple"]).default("single"),
        allowOther: z.boolean().optional(),
        options: z
          .array(
            z.union([nonBlankStringSchema.max(500), questionOptionInputSchema]),
          )
          .min(0)
          .max(20).default([]),
        /** A check whose state changed replaces this check at the named revision; the old one closes. */
        supersedes: z.object({
          questionId: idSchema,
          revision: z.number().int().positive(),
          /** The card that holds the replaced check, when it is not the card that gets the new one; it must be linked to it. */
          taskId: idSchema.optional(),
        }).strict().optional(),
      })
      .strict(),
    output: z.object({ question: questionSchema, planWake: planWakeSchema.optional(), warnings: z.array(z.string()).optional() }).strict(),
  },
  answerQuestion: {
    input: z
      .object({
        questionId: idSchema,
        attachmentIds: z.array(idSchema).optional(),
        selectedOptionIds: z.array(idSchema).max(20).default([]),
        answerText: z.string().trim().max(10_000).nullable().optional(),
        revision: z.number().int().positive(),
        authorName: nonBlankStringSchema.default("You"),
        /** Set by the CLI when it runs in a thread: only the owner answers a stored understanding question (`spec: true`). */
        agentAnswer: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        question: questionSchema,
        commentId: idSchema.nullable(),
        attachmentIds: z.array(idSchema),
        notification: z
          .enum(["sent", "failed", "none", "unchanged", "held"])
          .optional(),
        planWake: planWakeSchema.optional(),
      })
      .strict(),
  },
  updateQuestion: {
    input: z
      .object({
        ...checkNoteInputs,
        questionId: idSchema,
        revision: z.number().int().positive(),
        prompt: nonBlankStringSchema.max(10_000),
        /** Omitted keeps the current steps; [] clears them. */
        steps: z.array(nonBlankStringSchema.max(500)).max(10).optional(),
        mode: z.enum(["single", "multiple"]),
        options: z
          .array(questionOptionInputSchema.extend({ id: idSchema.optional() }))
          .min(1)
          .max(20),
        allowOther: z.boolean().optional(),
        reopen: z.boolean().optional(),
        /** The thread reopening an answered question becomes its asker. */
        askedByThread: evidenceThreadSchema.optional(),
        authorName: nonBlankStringSchema.default("You"),
      })
      .strict(),
    output: z.object({ question: questionSchema, planWake: planWakeSchema.optional(), warnings: z.array(z.string()).optional() }).strict(),
  },
  withdrawQuestion: {
    input: z.object({
      taskId: idSchema, questionId: idSchema, revision: z.number().int().positive(),
      reason: nonBlankStringSchema.max(500), authorName: nonBlankStringSchema.default("You"),
      ownerDecision: withdrawalDecisionSchema.optional(),
    }).strict(),
    output: z.object({ question: questionSchema, planWake: planWakeSchema.optional() }).strict(),
  },
  deleteQuestion: {
    input: z
      .object({ questionId: idSchema, revision: z.number().int().positive() })
      .strict(),
    output: z.object({ deleted: z.boolean(), planWake: planWakeSchema.optional() }).strict(),
  },
  listTemplates: {
    input: z.object({ projectId: idSchema }).strict(),
    output: z.object({ templates: z.array(templateSchema) }).strict(),
  },
  setTemplate: {
    input: z
      .object({
        projectId: idSchema,
        name: nonBlankStringSchema.max(100),
        body: z.string(),
        labelId: idSchema.nullable().default(null),
      })
      .strict(),
    output: z.object({ template: templateSchema }).strict(),
  },
  deleteTemplate: {
    input: z.object({ templateId: idSchema }).strict(),
    output: z.object({ deleted: z.boolean() }).strict(),
  },
  getTask: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ task: taskSchema.nullable() }).strict(),
  },
  getTaskByKey: {
    input: z.object({ taskKey: nonBlankStringSchema }).strict(),
    output: z.object({ task: taskSchema.nullable() }).strict(),
  },
  // Which of these keys are cards, current or old (an alias kept after a project move): one batched read for text rendering.
  resolveTaskKeys: {
    input: z.object({ keys: z.array(nonBlankStringSchema).max(500) }).strict(),
    output: z
      .object({
        tasks: z.array(
          z
            .object({
              key: z.string(),
              currentKey: z.string(),
              title: z.string(),
              status: z.string(),
              statusName: z.string(),
              archived: z.boolean(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  updateTask: {
    input: updateTaskInputSchema,
    output: taskMutationResultSchema,
  },
  deleteTask: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ deleted: z.boolean() }).strict(),
  },
  archiveTask: {
    input: z.object({ taskId: idSchema, archived: z.boolean(), authorName: nonBlankStringSchema.default("You") }).strict(),
    output: taskMutationResultSchema,
  },
  archiveCompleted: {
    input: z.object({ projectId: idSchema, authorName: nonBlankStringSchema.default("You") }).strict(),
    output: z.object({ archivedCount: z.number().int().nonnegative() }).strict(),
  },
  getContextPack: {
    input: z.object({ taskId: idSchema, version: z.number().int().positive().optional() }).strict(),
    output: z.object({ contextPack: contextPackVersionSchema.nullable() }).strict(),
  },
  listContextPacks: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ versions: z.array(contextPackMetadataSchema) }).strict(),
  },
  saveContextPack: {
    input: z.object({ taskId: idSchema, pack: contextPackSchema, author: planAuthorSchema }).strict(),
    output: z.object({ contextPack: contextPackVersionSchema }).strict(),
  },
  getTaskPlan: {
    input: z.object({ taskId: idSchema, version: z.number().int().min(1).optional() }).strict(),
    output: z.object({ plan: taskPlanHeadSchema.extend({ requested: planVersionSchema.extend({ body: z.string() }).strict(), noteCounts: planNoteCountsSchema, /** Derived: in review while the card has an open owner decision. */ paused: z.boolean().default(false), /** Derived: every open decision of a paused review is held by Oracle. */ pausedOnOracle: z.boolean().optional() }).strict().nullable(), recapGate: recapGateSchema }).strict(),
  },
  listTaskPlanVersions: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ plan: taskPlanHeadSchema.nullable(), versions: z.array(planVersionSchema), noteCounts: planNoteCountsSchema, paused: z.boolean().default(false), pausedOnOracle: z.boolean().optional() }).strict(),
  },
  listPlanNotes: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ notes: z.array(planNoteSchema) }).strict(),
  },
  createPlanNote: { input: createPlanNoteInputSchema, output: planNoteResultSchema },
  // Only a draft note can be edited or deleted; once sent it is the record of what the agent was told.
  updatePlanNote: {
    input: z.object({ noteId: idSchema, body: z.string().max(PLAN_NOTE_BODY_MAX) }).strict(),
    output: planNoteResultSchema,
  },
  deletePlanNote: {
    input: z.object({ noteId: idSchema }).strict(),
    output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true) }).strict(), z.object({ ok: z.literal(false), error: planNoteErrorSchema }).strict()]),
  },
  // The owner closes an answered note ("resolved") or reopens it ("draft": it goes out again with the next send).
  setPlanNoteState: {
    input: z.object({ noteId: idSchema, state: z.enum(["resolved", "draft"]) }).strict(),
    output: planNoteResultSchema,
  },
  // The agent answers a sent note; `addressed` marks it done in the current plan version.
  replyPlanNote: {
    input: z.object({ taskId: idSchema, number: z.number().int().min(1), body: z.string().max(PLAN_NOTE_BODY_MAX), addressed: z.boolean().default(false), author: planAuthorSchema }).strict(),
    output: planNoteResultSchema,
  },
  // The owner's notes on the Recap. Only the owner writes them (the app); the session that updates the Recap lists and answers them.
  // `token` stands for the exact set and content of the owner's drafts: sending them (with the Recap decision) must present it.
  listRecapNotes: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ notes: z.array(recapNoteSchema), token: z.string(), revision: z.number().int().min(0) }).strict(),
  },
  createRecapNote: { input: createRecapNoteInputSchema, output: recapNoteResultSchema },
  // Only a draft can be edited or deleted; once sent it is the record of what the session was told.
  updateRecapNote: {
    input: z.object({ noteId: idSchema, body: z.string().max(PLAN_NOTE_BODY_MAX) }).strict(),
    output: recapNoteResultSchema,
  },
  deleteRecapNote: {
    input: z.object({ noteId: idSchema }).strict(),
    output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true) }).strict(), z.object({ ok: z.literal(false), error: planNoteErrorSchema }).strict()]),
  },
  // The owner resolves a sent or answered note, or reopens an answered or resolved one as a draft (same R-number, quote and revision).
  setRecapNoteState: {
    input: z.object({ noteId: idSchema, state: z.enum(["resolved", "draft"]) }).strict(),
    output: recapNoteResultSchema,
  },
  // The session answers a sent or answered note; `addressed` marks it done in the current Recap revision. A person author is refused.
  replyRecapNote: {
    input: z.object({ taskId: idSchema, number: z.number().int().min(1), body: z.string().max(PLAN_NOTE_BODY_MAX), addressed: z.boolean().default(false), author: planAuthorSchema }).strict(),
    output: recapNoteResultSchema,
  },
  sendPlanFeedback: {
    input: z.object({ taskId: idSchema, author: planAuthorSchema }).strict(),
    output: planReviewResultSchema,
  },
  approvePlan: {
    input: z.object({ taskId: idSchema, author: planAuthorSchema, note: z.string().max(PLAN_NOTE_BODY_MAX).optional() }).strict(),
    output: planReviewResultSchema,
  },
  // Sets (a body) or clears (null) the Recap field: no plan version, no base version, any plan state. The new revision is returned.
  setPlanRecap: {
    input: z.object({ taskId: idSchema, body: z.string().nullable(), author: planAuthorSchema, includeRewriteWarning: z.literal(true).optional() }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), plan: taskPlanHeadSchema, revision: z.number().int().min(1), rewriteWarning: z.object({ baselineRevision: z.number().int().min(1), revision: z.number().int().min(1), changedWordPercent: z.number().int().min(0).max(100), paragraphs: z.array(z.number().int().min(1)).max(5), additionalParagraphCount: z.number().int().min(0) }).strict().optional() }).strict(),
      z.object({ ok: z.literal(false), error: planErrorSchema }).strict(),
    ]),
  },
  // Records (enabled) or clears a card's plan exemption with the one-use authorization a manager or lead prepared for exactly this change.
  setTaskPlanExemption: {
    input: z.object({ taskId: idSchema, enabled: z.boolean(), reason: z.string(), authorization: z.string().min(1) }).strict(),
    output: z.object({ task: taskSchema }).strict(),
  },
  // The owner marks a revision of the Recap as read; an agent author and a stale revision are refused.
  acknowledgePlanRecap: {
    // `baselineRevision` is the revision the displayed diff is against (null: none held); omitted, only `revision` is checked.
    input: z.object({ taskId: idSchema, revision: z.number().int().min(1), baselineRevision: z.number().int().min(1).nullable().optional(), author: planAuthorSchema }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), plan: taskPlanHeadSchema }).strict(),
      z.object({ ok: z.literal(false), error: planErrorSchema }).strict(),
    ]),
  },
  // The owner asks for changes to a revision of the Recap; the comment lands on the card and the notice routes planner, lead, then manager. With `notes` his drafts of Recap
  // notes go in the same decision (token and the ordered ids of exactly the drafts he saw): then the comment may be empty. `baselineRevision`
  // is the revision the displayed diff was against; with the revision it is the displayed pair. An identical repeat returns the first outcome.
  requestPlanRecapChanges: {
    input: z
      .object({
        taskId: idSchema,
        revision: z.number().int().min(1),
        baselineRevision: z.number().int().min(1).nullable().optional(),
        comment: z.string(),
        notes: z.object({ token: z.string().min(1).max(200), ids: z.array(idSchema).max(500) }).strict().optional(),
        author: planAuthorSchema,
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z
        .object({
          ok: z.literal(true),
          plan: taskPlanHeadSchema,
          // Set when notes were sent (or an identical send was repeated): their R-numbers in Recap order, whether this is a repeat, and the delivery of the first send.
          sent: z.object({ numbers: z.array(z.number().int().min(1)), replayed: z.boolean(), delivery: z.enum(["pending", "sent", "failed", "no_thread"]) }).strict().nullable().default(null),
        })
        .strict(),
      z.object({ ok: z.literal(false), error: planErrorSchema }).strict(),
    ]),
  },
  saveTaskPlan: {
    input: savePlanInputSchema,
    output: z.discriminatedUnion("ok", [
      z
        .object({
          ok: z.literal(true),
          plan: taskPlanHeadSchema,
          version: planVersionSchema.nullable(),
          /** Set when the first version moved the card into the planning status in the same write: its id and name. */
          movedTo: z.object({ status: z.string(), label: z.string() }).strict().nullable().default(null),
          /** Set when an agent saved a `defect` fix of a frozen plan: the approved version it goes back to review against. */
          defectFixOf: z.number().int().min(1).nullable().default(null),
          /** Set when an agent saved a `scope` change of a frozen plan; the notice is the manager's. */
          scopeChange: z.object({ notice: scopeNoticeSchema }).strict().nullable().default(null),
        })
        .strict(),
      z.object({ ok: z.literal(false), error: planErrorSchema }).strict(),
    ]),
  },
  diffTaskPlan: {
    input: z.object({ taskId: idSchema, from: z.number().int().min(0).optional(), to: z.number().int().min(1).optional() }).strict(),
    output: z.object({ from: z.number().int().min(0), to: z.number().int().min(1), patch: z.string(), added: z.number().int().min(0), removed: z.number().int().min(0) }).strict(),
  },
  submitTaskPlan: {
    input: z.object({ taskId: idSchema, author: planAuthorSchema, reviewer: planReviewerInputSchema.optional(), dedicatedReviewer: z.boolean().optional() }).strict(),
    output: planSubmitResultSchema,
  },
  getPlanIterationHolds: {
    input: z.object({ projectId: idSchema }).strict(),
    output: z.object({ holds: z.array(z.object({ taskId: idSchema, used: z.number().int().min(0), limit: z.number().int().positive() }).strict()) }).strict(),
  },
  getPlanIterationDecision: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({
      questionIds: z.array(idSchema),
      decision: z.object({
        questionId: idSchema, cutOptionId: idSchema, choice: z.enum(["cut", "split", "grant"]).nullable(),
        additionalVersions: z.number().int().positive(), allowance: z.number().int().positive().nullable(),
        used: z.number().int().min(0), limit: z.number().int().positive(), held: z.boolean(),
      }).strict().nullable(),
    }).strict(),
  },
  listPlanReviews: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ reviews: z.array(planReviewSchema), paused: z.boolean().default(false), pausedOnOracle: z.boolean().optional() }).strict(),
  },
  setTaskPlanState: {
    input: z.object({ taskId: idSchema, state: z.enum(SETTABLE_PLAN_STATES), author: planAuthorSchema }).strict(),
    output: planStateResultSchema,
  },
  reportLog: {
    input: z.object({ taskId: idSchema, limit: z.number().int().min(1).max(100).default(50), cursor: z.number().int().positive().optional() }).strict(),
    output: z.object({ entries: z.array(z.object({ id: z.number(), reportId: z.string(), createdAt: z.string(), projectId: z.string(), taskId: z.string(), taskKey: z.string(), sender: z.string(), kind: z.string().nullable(), incident: z.boolean(), route: z.string(), targetRole: z.string(), targetThread: z.string().nullable(), mode: z.string(), outcome: z.string(), reason: z.string() }).strict()), nextCursor: z.number().nullable() }).strict(),
  },
  listTasks: {
    input: z
      .object({
        ...taskDateFiltersSchema.shape,
        progressKind: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/i).transform((v) => v.toLowerCase()).optional(),
        archive: z.enum(["active", "archived", "all"]).default("active"),
        projectId: idSchema.optional(),
        statuses: z.array(taskStatusSchema).optional(),
        excludeStatuses: z.array(taskStatusSchema).optional(),
        priorities: z.array(taskPrioritySchema).optional(),
        labelIds: z.array(idSchema).optional(),
        activeOnly: z.boolean().default(false),
        staleStatus: z.boolean().default(false),
        waitingOnOwner: z.boolean().default(false),
        planDebt: z.boolean().default(false),
        parentTaskId: idSchema.nullable().optional(),
        type: z.enum(TASK_TYPES).optional(),
        epicId: idSchema.nullable().optional(),
        search: z.string().optional(),
        sort: taskSortSchema.default("manual"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(TASKS_PAGE_MAX_LIMIT)
          .default(TASKS_PAGE_DEFAULT_LIMIT),
        cursor: nonBlankStringSchema.optional(),
        allowStaleCursor: z.boolean().default(false),
        // List projection: rows come back with description "" and progressNote null (full text stays on getTask*).
        omitBodies: z.boolean().default(false),
      })
      .strict(),
    output: z
      .object({
        tasks: z.array(taskSchema),
        staleStatusFlags: z.array(z.object({ taskId: idSchema, flags: z.array(z.string()) }).strict()).default([]),
        nextCursor: z.string().nullable(),
      })
      .strict(),
  },
  boardMove: {
    input: z
      .object({
        taskId: idSchema,
        status: taskStatusSchema,
        beforeTaskId: idSchema.nullable().optional(),
        afterTaskId: idSchema.nullable().optional(),
        reportDodRefusal: z.literal(true).optional(),
        agentThreadId: evidenceThreadSchema.nullable().optional(),
        authorName: nonBlankStringSchema.default("You"),
      })
      .strict(),
    output: taskMutationResultSchema,
  },
  moveTaskToProject: {
    input: z
      .object({
        taskId: idSchema,
        projectId: idSchema,
        agentThreadId: evidenceThreadSchema.nullable().optional(),
        authorName: nonBlankStringSchema.default("You"),
      })
      .strict(),
    output: taskMutationResultSchema,
  },
  createLabel: {
    input: z
      .object({
        projectId: idSchema,
        name: nonBlankStringSchema,
        color: nonBlankStringSchema,
      })
      .strict(),
    output: z.object({ label: labelSchema }).strict(),
  },
  updateLabel: {
    input: updateLabelInputSchema,
    output: z.object({ label: labelSchema }).strict(),
  },
  deleteLabel: {
    input: z.object({ labelId: idSchema }).strict(),
    output: z.object({ deleted: z.boolean() }).strict(),
  },
  listLabels: {
    input: z.object({ projectId: idSchema }).strict(),
    output: z.object({ labels: z.array(labelSchema) }).strict(),
  },
  createComment: {
    input: z
      .object({
        taskId: idSchema,
        body: z.string(),
        evidence: evidenceSchema.optional(),
        notify: z.boolean(),
        allowEmptyBody: z.boolean().default(false),
      })
      .strict()
      .refine((input) => input.allowEmptyBody || input.body.trim().length > 0, {
        path: ["body"],
        message: "Comment body cannot be empty",
      }),
    output: z.object({ comment: commentSchema, delivery: decisionDeliverySchema.optional() }).strict(),
  },
  createDecisionComment: {
    input: z.object({ taskId: idSchema, body: z.string(), authorization: z.string() }).strict(),
    output: z.object({ comment: commentSchema, delivery: decisionDeliverySchema }).strict(),
  },
  setDecisionComment: {
    input: z.object({ taskId: idSchema, commentId: idSchema, decision: z.boolean(), authorization: z.string() }).strict(),
    output: z.object({ comment: commentSchema, delivery: decisionDeliverySchema }).strict(),
  },
  createOwnerDecisionComment: {
    input: z.object({ taskId: idSchema, body: z.string() }).strict(),
    output: z.object({ comment: commentSchema, delivery: decisionDeliverySchema }).strict(),
  },
  setOwnerDecisionComment: {
    input: z.object({ taskId: idSchema, commentId: idSchema, decision: z.boolean() }).strict(),
    output: z.object({ comment: commentSchema, delivery: decisionDeliverySchema }).strict(),
  },
  listDecisionComments: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ comments: z.array(commentSchema) }).strict(),
  },
  getDecisionTarget: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ kind: z.enum(["ready", "unavailable", "none"]), threadId: z.string().nullable(), title: z.string().nullable() }).strict(),
  },
  listComments: {
    // `withRevision` is opt-in: legacy callers get the exact old response (no `revision` key, no extra query).
    input: z.object({ taskId: idSchema, resolveMetadata: z.boolean().optional(), withRevision: z.boolean().optional() }).strict(),
    output: z.object({ comments: z.array(displayCommentSchema), revision: z.string().optional() }).strict(),
  },
  /** Cheap change token of a task's comments and their attachments: `<comments part>|<attachments part>`. */
  commentsRevision: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z.object({ revision: z.string() }).strict(),
  },
  /** Thread title/provider of the agent comments of a task; `complete: false` when a lookup failed (retry later). */
  listCommentThreads: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z
      .object({
        threads: z.array(
          z
            .object({ threadId: z.string(), threadTitle: z.string().nullable(), provider: commentProviderSchema.nullable(), threadAvailable: z.boolean().optional() })
            .strict(),
        ),
        complete: z.boolean(),
      })
      .strict(),
  },
  listAttachments: {
    input: z.union([
      z.object({ taskId: idSchema }).strict(),
      z.object({ commentId: idSchema }).strict(),
      z.object({ commentsOfTaskId: idSchema, withRevision: z.boolean().optional() }).strict(),
    ]),
    output: z.object({ attachments: z.array(attachmentSchema), revision: z.string().optional() }).strict(),
  },
  deleteAttachment: {
    input: z
      .object({
        attachmentId: idSchema,
        removeDescriptionReferences: z.boolean().default(false),
      })
      .strict(),
    output: attachmentDeleteResultSchema,
  },
  getTaskCostSpans: {
    input: z.object({ taskId: idSchema }).strict(),
    /** Time windows of the threads that worked on the task tree, newest first; truncated past 2000. */
    output: z.object({ spans: z.array(costSpanSchema).max(2000), truncated: z.boolean(), taskCount: z.number() }).strict(),
  },
  listTaskThreads: {
    // `role`: only the attachments holding exactly this role key, a removed one included.
    input: z.object({ taskId: idSchema, reconcile: z.boolean().optional(), role: roleKeySchema.optional(), roleAvailability: z.boolean().optional() }).strict(),
    // `retiredLeads`: leads whose link cleanup removed (they read as former leads); they are listed when no role is asked for or `lead` is.
    output: z.object({ taskThreads: z.array(taskThreadSchema), retiredLeads: z.array(retiredLeadSchema), roleAvailability: z.record(z.string(), z.enum(["live", "unavailable", "unknown"])).optional() }).strict(),
  },
  setTaskActivity: {
    input: z.object({ taskId: idSchema, threadId: z.string().startsWith("thr_"), active: z.boolean() }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  listTaskCardMeta: {
    // A caller that already has the flags of its page skips them here, so they are not computed again at another instant.
    input: z.object({ taskIds: z.array(idSchema).max(500), skipStaleStatusFlags: z.boolean().optional() }).strict(),
    output: z.object({ metadata: z.array(z.object({
      taskId: idSchema,
      attachmentCount: z.number().int().nonnegative(),
      taskThreads: z.array(taskThreadSchema),
      activity: taskActivitySchema.optional(),
      blockedBy: z.array(dependencyTaskSchema).optional(),
      pauses: z.array(cardPauseSchema).optional(),
      advisories: z.array(taskAdvisorySchema).optional(),
      threadHealth: threadHealthSchema,
      staleStatusFlags: z.array(z.string()).default([]),
      queue: cardQueueSchema.optional(),
      scheduledStart: cardScheduledStartSchema.optional(),
    }).strict()) }).strict(),
  },
  /** Work Board app only: the cards with a confirmed status change in `[from, to)` (UTC instants), optionally into one of `statuses`. */
  listStatusTransitions: {
    input: z.object({
      from: z.string().refine(isIsoInstant, "from must be an ISO instant"),
      to: z.string().refine(isIsoInstant, "to must be an ISO instant"),
      projectId: idSchema.optional(),
      statuses: z.array(z.string().min(1)).max(100).optional(),
    }).strict(),
    output: z.object({ taskIds: z.array(idSchema) }).strict(),
  },
  listTaskPullRequests: {
    input: z.object({ taskId: idSchema }).strict(),
    output: z
      .object({
        pullRequests: z.array(taskPullRequestSchema),
        unavailableThreadIds: z.array(z.string().startsWith("thr_")),
      })
      .strict(),
  },
  createPreset: {
    input: z
      .object({
        name: nonBlankStringSchema,
        providerId: nonBlankStringSchema,
        modelId: nonBlankStringSchema,
        reasoningLevel: presetReasoningLevelSchema,
        serviceTier: presetServiceTierSchema.nullable().default(null),
        permissionMode: presetPermissionModeSchema,
        environmentKind: presetEnvironmentKindSchema.default("project-default"),
        baseBranch: nullablePresetTargetSchema.default(null),
        machineId: nullablePresetTargetSchema.default(null),
        instructions: z.string().default(""),
      })
      .strict()
      .superRefine((input, ctx) => {
        if (
          input.environmentKind === "project-default" &&
          input.baseBranch !== null
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["baseBranch"],
            message: "requires environmentKind new-worktree",
          });
        }
        if (
          input.environmentKind === "project-default" &&
          input.machineId !== null
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["machineId"],
            message: "requires environmentKind new-worktree",
          });
        }
      }),
    output: z.object({ preset: presetSchema }).strict(),
  },
  updatePreset: {
    input: updatePresetInputSchema,
    output: z.object({ preset: presetSchema }).strict(),
  },
  deletePreset: {
    input: z.object({ presetId: idSchema }).strict(),
    output: z.object({ deleted: z.boolean() }).strict(),
  },
  listPresets: {
    input: z.null(),
    output: z.object({ presets: z.array(presetSchema) }).strict(),
  },
  listMachines: {
    input: z.object({}).strict(),
    output: z
      .object({
        machines: z.array(
          z.object({ id: z.string(), name: z.string() }).strict(),
        ),
      })
      .strict(),
  },
  searchThreads: {
    input: z
      .object({
        query: z.string(),
        limit: z.number().int().positive().optional(),
      })
      .strict(),
    output: z
      .object({
        threads: z.array(
          z
            .object({
              id: z.string(),
              title: z.string(),
              status: threadSearchStatusSchema,
            })
            .strict(),
        ),
      })
      .strict(),
  },
  listBbProjects: {
    input: z.null(),
    output: z
      .object({
        bbProjects: z.array(
          z
            .object({ id: z.string().startsWith("proj_"), name: z.string() })
            .strict(),
        ),
      })
      .strict(),
  },
  getNavigationBadgeCriteria: {
    input: z.null(),
    output: z.object({ criteria: z.array(z.enum(BADGE_CRITERIA)) }).strict(),
  },
  setNavigationBadgeCriteria: {
    input: z.object({ criteria: z.array(z.enum(BADGE_CRITERIA)).max(BADGE_CRITERIA.length) }).strict(),
    output: z.object({ criteria: z.array(z.enum(BADGE_CRITERIA)) }).strict(),
  },
  navigationBadge: {
    input: z.null(),
    output: z
      .object({
        count: z.number().int().nonnegative(),
        counts: z.partialRecord(z.enum(BADGE_CRITERIA), z.number().int().nonnegative()),
        criteria: z.array(z.enum(BADGE_CRITERIA)),
        timeBased: z.boolean(),
      })
      .strict(),
  },
  sidebarOpenTaskCount: {
    input: z.null(),
    output: z
      .object({ openTaskCount: z.number().int().nonnegative() })
      .strict(),
  },
  sidebarSummary: {
    input: z.null(),
    output: z
      .object({
        projects: z.array(
          z
            .object({
              projectId: idSchema,
              taskCount: z.number().int().nonnegative(),
              activeAgentCount: z.number().int().nonnegative(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
} as const satisfies PluginRpcContract;

export type PlanIterationDecision = z.output<typeof tasksRpcContract.getPlanIterationDecision.output>;
export type TasksRpcContract = typeof tasksRpcContract;
export type Folder = z.infer<typeof folderSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Task = z.infer<typeof taskSchema>;
export type CardQueue = z.infer<typeof cardQueueSchema>;
export type ScheduledStartInfo = z.infer<typeof scheduledStartSchema>;
export type CardScheduledStart = z.infer<typeof cardScheduledStartSchema>;
export type TaskStatus = z.infer<typeof taskStatusSchema>;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type Label = z.infer<typeof labelSchema>;
export type Comment = z.infer<typeof commentSchema>;
export type CommentProvider = z.infer<typeof commentProviderSchema>;
export type DisplayComment = z.infer<typeof displayCommentSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
export type PlanAuthor = z.infer<typeof planAuthorSchema>;
export type PlanVersion = z.infer<typeof planVersionSchema>;
export type TaskPlanHead = z.infer<typeof taskPlanHeadSchema>;
export type PlanReviewer = z.infer<typeof planReviewerSchema>;
export type PlanReview = z.infer<typeof planReviewSchema>;
export type PlanNote = z.infer<typeof planNoteSchema>;
export type PlanNoteCounts = z.infer<typeof planNoteCountsSchema>;
export type CreatePlanNoteInput = z.input<typeof createPlanNoteInputSchema>;
export type RecapNote = z.infer<typeof recapNoteSchema>;
export type CreateRecapNoteInput = z.input<typeof createRecapNoteInputSchema>;
export type SaveTaskPlanInput = z.infer<typeof savePlanInputSchema>;
export type TaskThread = z.infer<typeof taskThreadSchema>;
export type ThreadHealth = z.infer<typeof threadHealthSchema>;
export type TaskPullRequest = z.infer<typeof taskPullRequestSchema>;
export type Preset = z.infer<typeof presetSchema>;
export type TasksDomainError = z.infer<typeof tasksDomainErrorSchema>;
export type TaskMutationResult = z.infer<typeof taskMutationResultSchema>;
export type BbProjectOption = z.infer<
  (typeof tasksRpcContract)["listBbProjects"]["output"]
>["bbProjects"][number];
export type SidebarProjectSummary = z.infer<
  (typeof tasksRpcContract)["sidebarSummary"]["output"]
>["projects"][number];

export interface TasksChangedEvent {
  taskId: string;
  projectId: string;
}

export interface ProjectsChangedEvent {
  projectId: string | null;
}

export interface CommentsChangedEvent {
  taskId: string;
}

export interface ThreadsChangedEvent {
  taskId: string;
}
