import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { PRESETS_REMOVED, idSchema, taskThreadSchema } from "../shared/contract";
import { roleKeySchema } from "../shared/session-roles";

const threadIdSchema = z.string().startsWith("thr_");

/** The removed preset calls keep their names, so a caller hears what to use instead of "unknown method". */
export const presetsRemoved = (): never => { throw new Error(PRESETS_REMOVED); };

export const delegationRpcContract = defineRpcContract({
  delegateToThread: {
    input: z.object({
      taskId: idSchema,
      threadId: threadIdSchema,
      extraInstructions: z.string().optional(),
    }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
  // Dispatch from an agent preset was removed: this refuses whatever it is sent, with what to use instead.
  delegate: { input: z.unknown(), output: z.never() },
  // `role` sets the session's role on a new attachment or an unassigned one; `authorization` is the manager's one-use reference
  // (Spawn Gate, the plugin caller, sets an active role without one). A failed role-bearing attach changes nothing.
  taskThreadsAttach: {
    input: z.object({ taskId: idSchema, threadId: threadIdSchema, role: roleKeySchema.optional(), authorization: z.string().min(1).optional() }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
  // The manager corrects or clears the role of an attached session with a one-use authorization.
  setTaskThreadRole: {
    input: z.object({ taskId: idSchema, threadId: threadIdSchema, role: roleKeySchema.nullable(), authorization: z.string().min(1) }).strict(),
    output: z.object({ taskThread: taskThreadSchema }).strict(),
  },
  // The owner's card role picker (the app route; never called from the CLI). `expected` is the role and former-lead state the card showed: a write over a changed state is refused.
  // `overLimitConfirmation` is sent only to repeat a request the full active-card limit refused, after the picker told the owner the limit is full: `projectId` is the tracker whose count it showed,
  // and a card now in another tracker is refused. It admits a role that needs a slot above the limit, for that one write; the route cannot prove who sent it, so every record of it says so.
  updateTaskThreadRole: {
    input: z.object({ taskId: idSchema, threadId: threadIdSchema, role: roleKeySchema.nullable(), expected: z.object({ role: roleKeySchema.nullable(), historicalLead: z.boolean() }).strict(), overLimitConfirmation: z.object({ allowOverLimit: z.literal(true), projectId: idSchema }).strict().optional() }).strict(),
    output: z.object({ taskThread: taskThreadSchema }).strict(),
  },
  taskThreadsDetach: {
    input: z.object({ taskId: idSchema, threadId: threadIdSchema }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
});

export type DelegationRpcContract = typeof delegationRpcContract;
