import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { StartRefusal } from "./refusal";
import { cardKey, parentAttachments, projectManager, readCard, readLinkedTracker, readWorkBoard, scriptCardSelectors } from "./work-board";

const scopeLine = /^Scope: plugins\/([a-z0-9][a-z0-9_-]*)\/?$/;
const selectorRole = z.enum(["impl", "docs", "review", "check", "plan-review"]);

export async function readBuilderAuthority(
  bb: BbPluginApi, projectId: string, parentThreadId: string, args: string[],
  env: Parameters<typeof readWorkBoard>[0], signal: AbortSignal,
) {
  const selectors = scriptCardSelectors(args, true);
  if (!selectors || !cardKey.safeParse(selectors.key).success) throw new StartRefusal("invalid_arguments", "Pass --card KEY and --role ROLE for the Work Board builder.");
  if (!selectorRole.safeParse(selectors.role).success) throw new StartRefusal("builder:unknown_role", "Choose impl, docs, review, check or plan-review.");
  const unverified = () => new StartRefusal("card_parent_role_unverified", `${selectors.key}: Cannot verify the card parent's authority. Retry when Work Board is available.`);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const trackerId = await readLinkedTracker(bb.sdk, projectId, deadline).catch(() => { signal.throwIfAborted(); throw unverified(); });
  const card = await readWorkBoard(env, ["show", selectors.key, "--with-plan", "--json"], signal)
    .then(output => readCard(output, selectors.key, projectId));
  if (!card.task.id || card.project.id !== trackerId) throw unverified();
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
  if (verified && rows?.[0]?.role === "lead" && !rows[0].historicalLead) parentAuthority = "lead";
  else {
    const manager = await bb.sdk.plugins.callRpc({ pluginId: "work-board", method: "config.get", input: { projectId: trackerId, key: "manager" }, outputSchema: projectManager, signal: deadline })
      .then(value => projectManager.parse(value)).catch(() => null);
    signal.throwIfAborted();
    if (!manager || manager.projectId !== trackerId) throw unverified();
    if (manager.values.manager === parentThreadId) parentAuthority = "manager";
    else if (!verified) throw unverified();
    else throw new StartRefusal("card_parent_role_forbidden", `${card.task.key}: Only the current card Lead or project manager may launch a child.`);
  }
  const authority = { version: 1, projectId, requestedCard: selectors.key, cardKey: card.task.key, taskId: card.task.id,
    trackerId, role: selectors.role, parentThreadId, plugin, scope: `plugins/${plugin}/`, parentAuthority };
  return { authority, card };
}
