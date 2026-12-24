import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { decisionContextSchema, tasksRpcContract } from "./contract";

/**
 * Discoverable read API for other plugins (`bb plugin rpc list work-board`).
 * Keep it backward compatible: add optional fields, never rename or remove.
 */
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
