import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { decisionContextSchema, tasksRpcContract } from "./contract";

/**
 * Discoverable read API for other plugins (`bb plugin rpc list work-board`).
 * Keep it backward compatible: add optional fields, never rename or remove.
 */
const deliveryCard = z.object({
  key: z.string(),
  title: z.string(),
  type: z.enum(["task", "epic"]),
  epicKey: z.string().nullable(),
  archived: z.boolean(),
  createdAt: z.string(),
  /** First entry into the project's In progress role; null when it did not happen or is not known. */
  startedAt: z.string().nullable(),
  /** Start of the current close; null when the card is open or the time is not known. */
  closedAt: z.string().nullable(),
  outcome: z.enum(["done", "canceled"]).nullable(),
  /** Status segments, oldest first; `status` is null when the recorded name matches no status. */
  statuses: z.array(z.object({ status: z.string().nullable(), name: z.string().nullable(), from: z.string(), to: z.string().nullable() })),
  /** Sessions and when their time belonged to this card. */
  sessions: z.array(z.object({ threadId: z.string(), role: z.string().nullable(), spans: z.array(z.object({ from: z.string(), to: z.string().nullable() })) })),
  /** Code and plan review verdicts, oldest first; `threadId` is null for the owner. */
  reviews: z.array(
    z.object({
      kind: z.enum(["code", "plan"]),
      verdict: z.enum(["approve", "changes"]),
      at: z.string(),
      threadId: z.string().nullable(),
      head: z.string().optional(),
      version: z.number().int().optional(),
    }),
  ),
  prs: z.array(
    z.object({
      repository: z.string(),
      number: z.number().int(),
      url: z.string(),
      role: z.string(),
      state: z.string().nullable(),
      mergedAt: z.string().nullable(),
      /** When the PR was opened, and its size; null when not known, absent from an older Work Board. */
      openedAt: z.string().nullable().optional(),
      additions: z.number().int().nullable().optional(),
      deletions: z.number().int().nullable().optional(),
      changedFiles: z.number().int().nullable().optional(),
    }),
  ),
  /** Recorded pauses, oldest first; they may overlap, `to` is null while one runs. Absent from an older Work Board. */
  pauses: z.array(z.object({ reason: z.enum(["owner_question", "manual", "other"]), from: z.string(), to: z.string().nullable() })).optional(),
  /** Codes of what is missing; new codes may appear. */
  gaps: z.array(z.string()),
});

const publicStatus = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().optional(),
  color: z.string().optional(),
  /** Shared app icon (`experimental_Icon`) of the effective glyph, drawn in currentColor. */
  iconName: z.string(),
  /** Theme-aware CSS color matching Work Board, e.g. `var(--attention)`. */
  cssColor: z.string(),
});

const trackerRef = z.object({ id: z.string(), name: z.string(), url: z.string() });

/** Why `projectManager.v1` names no manager. A new reason is a new `.v2` method. */
const projectManagerReason = z.enum([
  "tracker_not_linked",
  "tracker_ambiguous",
  "manager_not_set",
  "manager_archived",
  "manager_deleted",
  "manager_other_project",
  /** The check did not settle: try again. This is not a vacancy. */
  "manager_unverified",
]);
export type ProjectManagerReason = z.infer<typeof projectManagerReason>;

const projectManagerAnswer = z.discriminatedUnion("status", [
  z.object({ status: z.literal("assigned"), tracker: trackerRef, manager: z.object({ threadId: z.string() }) }),
  z.object({
    status: z.literal("unavailable"),
    reason: projectManagerReason,
    /** null for `tracker_not_linked` and `tracker_ambiguous`. */
    tracker: trackerRef.nullable(),
  }),
]);
export type ProjectManagerAnswer = z.infer<typeof projectManagerAnswer>;

export const publicRpcContract = defineRpcContract({
  listReportTypes: tasksRpcContract.listReportTypes,
  getDecisionContext: { input: z.object({ taskId: z.string() }).strict(), output: decisionContextSchema },
  deliveryHistory: {
    input: z
      .object({
        /** A Work Board project id, or the id of a linked bb project (all its boards). */
        projectId: z.string(),
        /** The period is `[from, to)`. */
        from: z.iso.datetime(),
        to: z.iso.datetime(),
        /** `nextCursor` of the previous page. */
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .refine((input) => Date.parse(input.from) < Date.parse(input.to), "from must be before to"),
    output: z.object({
      cards: z.array(deliveryCard),
      /**
       * Who managed the requested trackers in the period, each tracker's rows oldest first, the same on every page. Null `from`: the start is not known;
       * null `to`: still the manager. Null `threadId`: the manager is not known; `candidates` are the sessions the available records name, and others may have managed.
       */
      managers: z.array(z.object({ trackerId: z.string(), threadId: z.string().nullable(), candidates: z.array(z.string()).optional(), from: z.string().nullable(), to: z.string().nullable() })),
      nextCursor: z.string().nullable(),
    }),
  },
  threadBoard: {
    input: z.object({ threadId: z.string().regex(/^thr_[A-Za-z0-9_-]+$/) }),
    output: z.object({
      /** The Work Board project linked to the thread's bb project; null when none is. */
      project: trackerRef.nullable(),
      columns: z.array(
        z.object({
          status: publicStatus,
          /** Active top-level tasks in the column; cards may hold fewer. */
          total: z.number().int(),
          cards: z.array(
            z.object({
              key: z.string(),
              title: z.string(),
              type: z.string(),
              priority: z.string(),
              /** The task is linked to this thread. */
              mine: z.boolean(),
              url: z.string(),
            }),
          ),
        }),
      ),
    }),
  },
  /** The manager of the tracker linked to a bb project. The version is in the name: incompatible changes get a new method. */
  "projectManager.v1": {
    input: z.object({ bbProjectId: z.string().regex(/^proj_[A-Za-z0-9_-]+$/) }).strict(),
    output: projectManagerAnswer,
  },
  threadTasks: {
    input: z.object({ threadId: z.string().regex(/^thr_[A-Za-z0-9_-]+$/) }),
    output: z.object({
      tasks: z.array(
        z.object({
          key: z.string(),
          title: z.string(),
          status: publicStatus,
          projectName: z.string(),
          archived: z.boolean(),
          /** How the thread is linked, e.g. "Attached", "Parent thread". */
          linkName: z.string(),
          linkedAt: z.string(),
          /** In-app path that opens the task in Work Board. */
          url: z.string(),
        }),
      ),
    }),
  },
});
