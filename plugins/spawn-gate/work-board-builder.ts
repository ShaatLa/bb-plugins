import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { StartRefusal } from "./refusal";
import { cardKey, parentAttachments, readCard, readLinkedProjectManager, readLinkedTracker, readRequiredWorkBoard, readWorkBoard, requireOpenCard, scriptCardSelectors, WorkBoardReadError } from "./work-board";

const scopeLine = /^Scope: plugins\/([a-z0-9][a-z0-9_-]*)\/?$/;
export const selectorRole = z.enum(["lead", "impl", "docs", "review", "check", "plan-review", "discovery", "planner", "critic"]);

export async function readBuilderAuthority(
  bb: BbPluginApi, projectId: string, parentThreadId: string, args: string[],
  env: Parameters<typeof readWorkBoard>[0], signal: AbortSignal, includeBrief = true,
) {
  const selectors = scriptCardSelectors(args, true);
  if (!selectors || !cardKey.safeParse(selectors.key).success) throw new StartRefusal("invalid_arguments", "Pass --card KEY and --role ROLE for the Work Board builder.");
  if (!selectorRole.safeParse(selectors.role).success) throw new StartRefusal("builder:unknown_role", "Choose lead, impl, docs, review, check, plan-review, discovery, planner or critic.");
  const unverified = (cause?: unknown) => new StartRefusal("card_parent_role_unverified",
    `${selectors.key}: Cannot verify the card parent's authority. Retry when Work Board is available.${cause instanceof Error ? ` ${cause.message}` : ""}`, true);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const card = await readWorkBoard(env, ["show", selectors.key, "--with-plan", "--json"], signal)
    .then(output => readCard(output, selectors.key, projectId));
  if (!card.task.id || !card.project.id) throw unverified();
  const trackerId = card.project.id;
  if (selectors.role === "lead") requireOpenCard(card);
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
  let dod: { items: { text: string; checked: boolean }[] } | null | undefined;
  if (includeBrief) {
    const schema = z.object({ dod: z.object({ items: z.array(z.object({ text: z.string(), checked: z.boolean() })) }).nullable() });
    try {
      const parsed = schema.parse(JSON.parse(await readRequiredWorkBoard(env, ["dod", "show", card.task.id, "--json"], signal)));
      dod = parsed.dod;
    } catch { signal.throwIfAborted(); throw new WorkBoardReadError(); }
  }
  return { authority, card, ...(dod !== undefined ? { dod } : {}) };
}
