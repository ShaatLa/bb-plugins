import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { roleName } from "./card";
import { StartRefusal } from "./refusal";
import { readNeighbors } from "./work-board-neighbors";
import { cardKey, parentAttachments, readCard, readLinkedProjectManager, readLinkedTracker, readRequiredWorkBoard, readWorkBoard, requireOpenCard, scriptCardSelectors, WorkBoardReadError } from "./work-board";

const scopeLine = /^Scope: plugins\/([a-z0-9][a-z0-9_-]*)\/?$/;

export async function readBuilderAuthority(
  bb: BbPluginApi, projectId: string, parentThreadId: string, args: string[],
  env: Parameters<typeof readWorkBoard>[0], signal: AbortSignal, includeBrief = true,
) {
  const selectors = scriptCardSelectors(args, true);
  if (!selectors || !cardKey.safeParse(selectors.key).success) throw new StartRefusal("invalid_arguments", "Pass --card KEY and --role ROLE for the Work Board builder.");
  // Which roles exist is the builder config's answer; here only the shape is checked.
  if (!roleName.safeParse(selectors.role).success) throw new StartRefusal("builder:unknown_role", "Use a one-word role of lowercase letters, digits and hyphens.");
  const unverified = (cause?: unknown) => new StartRefusal("card_parent_role_unverified",
    `${selectors.key}: Cannot verify the card parent's authority. Retry when Work Board is available.${cause instanceof Error ? ` ${cause.message}` : ""}`, true);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const showArgs = ["show", selectors.key, ...(includeBrief && selectors.role === "review" ? [] : ["--brief"]), ...(includeBrief ? ["--with-plan"] : []), "--json"];
  const card = await readWorkBoard(env, showArgs, signal)
    .then(output => readCard(output, selectors.key, projectId));
  if (!card.task.id || !card.project.id) throw unverified();
  const trackerId = card.project.id;
  if (selectors.role === "lead" || !includeBrief) requireOpenCard(card);
  const lines = (card.task.description ?? "").split("\n").filter(line => line.startsWith("Scope:"));
  const match = lines.length === 1 && scopeLine.exec(lines[0].trimEnd());
  if (!match) throw new StartRefusal("builder:invalid_scope", "Add one card line such as Scope: plugins/example/.");
  const plugin = match[1];
  const parent = await bb.sdk.threads.get({ threadId: parentThreadId, signal: deadline }).catch(() => null);
  signal.throwIfAborted();
  if (!parent || parent.id !== parentThreadId || parent.projectId !== projectId || parent.archivedAt != null || parent.deletedAt != null) throw unverified();
  const attachments = await bb.sdk.plugins.callRpc({ pluginId: "work-board", method: "listTaskThreads", input: { taskId: card.task.id, reconcile: false }, outputSchema: parentAttachments, signal: deadline })
    .then(value => parentAttachments.parse(value)).catch(() => null);
  signal.throwIfAborted();
  const rows = attachments?.taskThreads.filter(row => row.threadId === parentThreadId);
  const verified = !!attachments && !!rows && rows.length <= 1 && attachments.taskThreads.every(row => row.taskId === card.task.id);
  let parentAuthority: "lead" | "manager";
  if (selectors.role === "lead" && !verified) throw unverified();
  if (selectors.role === "lead" && attachments?.taskThreads.some(row => row.role === "lead" && !row.historicalLead)) {
    throw new StartRefusal("card_lead_occupied", `${card.task.key}: The card already has a lead.`);
  }
  if (selectors.role !== "lead" && verified && rows?.[0]?.role === "lead" && !rows[0].historicalLead) {
    const linked = await readLinkedTracker(bb.sdk, projectId, deadline).catch((error: unknown) => { signal.throwIfAborted(); throw unverified(error); });
    if (linked !== trackerId) throw unverified();
    parentAuthority = "lead";
  } else {
    const manager = await readLinkedProjectManager(bb.sdk, projectId, deadline)
      .catch((error: unknown) => { signal.throwIfAborted(); throw unverified(error); });
    signal.throwIfAborted();
    if (manager.tracker?.id !== trackerId) throw unverified();
    if (manager.status === "assigned" && manager.manager.threadId === parentThreadId) parentAuthority = "manager";
    else if (manager.status === "unavailable" && manager.reason !== "manager_not_set") throw unverified();
    else if (!verified) throw unverified();
    else throw new StartRefusal("card_parent_role_forbidden", `${card.task.key}: Only the current card Lead or project manager may launch a child.`);
  }
  const authority = { version: 1, projectId, requestedCard: selectors.key, cardKey: card.task.key, taskId: card.task.id,
    trackerId, role: selectors.role, parentThreadId, plugin, scope: `plugins/${plugin}/`, parentAuthority };
  const record = z.object({ text: z.string(), author: z.string(), time: z.string() }).nullable();
  const decisionSchema = z.object({ latestDecision: record, latestOwnerAnswer: record,
    earlierDecisionCount: z.number().int().nonnegative(), earlierOwnerAnswerCount: z.number().int().nonnegative(),
    decisionHistoryCommand: z.string(), ownerAnswerHistoryCommand: z.string() });
  const reportSchema = z.object({ projectId: z.literal(trackerId), types: z.array(z.object({
    kind: z.string(), recipient: z.string(), when: z.string().nullable(),
  })) });
  async function optionalRpc<T>(method: string, input: Record<string, string | string[] | boolean>, schema: z.ZodType<T>): Promise<T | undefined> {
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const value = await bb.sdk.plugins.callRpc({ pluginId: "work-board", method, input, outputSchema: schema, signal: deadline });
      deadline.throwIfAborted();
      return schema.parse(value);
    } catch (error) {
      signal.throwIfAborted();
      if (typeof error === "object" && error !== null && "status" in error && error.status === 404 && "code" in error && error.code === "unknown_method") return undefined;
      throw new WorkBoardReadError();
    }
  }
  let decision: z.infer<typeof decisionSchema> | undefined;
  let reportTypes: z.infer<typeof reportSchema> | undefined;
  let neighbors: string | null | undefined;
  let dod: { items: { text: string; checked: boolean }[] } | null | undefined;
  if (includeBrief) {
    const schema = z.object({ dod: z.object({ items: z.array(z.object({ text: z.string(), checked: z.boolean() })) }).nullable() });
    try {
      const parsed = schema.parse(JSON.parse(await readRequiredWorkBoard(env, ["dod", "show", card.task.id, "--json"], signal)));
      dod = parsed.dod;
    } catch { signal.throwIfAborted(); throw new WorkBoardReadError(); }
    decision = await optionalRpc("getDecisionContext", { taskId: card.task.id }, decisionSchema);
    if (selectors.role === "lead") {
      reportTypes = await optionalRpc("listReportTypes", { projectId: trackerId }, reportSchema);
      neighbors = await readNeighbors(bb, card, signal);
    }
  }
  return { authority, card, ...(dod !== undefined ? { dod } : {}), ...(decision !== undefined ? { decision } : {}),
    ...(reportTypes !== undefined ? { reportTypes } : {}), ...(neighbors !== undefined ? { neighbors } : {}) };
}
