import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { StartRefusal } from "./refusal";
import { cardKey, readCard, readLinkedProjectManager, readWorkBoard, scriptCardSelectors } from "./work-board";
import { readWorkBoardBuilderConfig } from "./work-board-owners";
import type { BuilderOwnerNotices, UnavailableOwner } from "./work-board-owner-notices";

const scopeLine = /^Scope: plugins\/([a-z0-9][a-z0-9_-]*)\/?$/;
const selectorRole = z.enum(["impl", "docs", "review", "check", "plan-review"]);

function registeredOwner(projectId: string, plugin: string) {
  const { owners } = readWorkBoardBuilderConfig(projectId);
  return Object.hasOwn(owners, plugin) ? owners[plugin] : undefined;
}

function resolveScope(description: string, projectId: string, parentThreadId: string) {
  const config = readWorkBoardBuilderConfig(projectId);
  const lines = description.split("\n").filter(line => line.startsWith("Scope:"));
  const registrations = Object.entries(config.owners).filter(([, owner]) => owner === parentThreadId);
  const selected = lines.length === 0 && registrations.length === 1 ? `Scope: plugins/${registrations[0][0]}/` : lines[0]?.trimEnd();
  const match = lines.length <= 1 && selected && scopeLine.exec(selected);
  if (!match) throw new StartRefusal("builder:invalid_scope", "Add one card line such as Scope: plugins/example/.");
  const plugin = match[1];
  const ownerThreadId = Object.hasOwn(config.owners, plugin) ? config.owners[plugin] : undefined;
  if (!ownerThreadId) throw new StartRefusal("builder:scope_not_allowed", `Register the owner for the ${plugin} plugin in the local builder configuration.`);
  return { plugin, ownerThreadId };
}

async function ownerHealth(sdk: BbPluginApi["sdk"], projectId: string, ownerThreadId: string, signal: AbortSignal): Promise<"live" | UnavailableOwner | "unknown"> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    const owner = await sdk.threads.get({ threadId: ownerThreadId, signal: deadline });
    if (owner.id !== ownerThreadId) return "unknown";
    if (owner.deletedAt != null) return "deleted";
    if (owner.archivedAt != null) return "archived";
    return owner.projectId === projectId ? "live" : "in a different project";
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error &&
      (error.code === "not_found" || error.code === "thread_not_found") ? "deleted" : "unknown";
  }
}

export async function readBuilderAuthority(
  bb: BbPluginApi,
  projectId: string,
  parentThreadId: string,
  args: string[],
  env: Parameters<typeof readWorkBoard>[0],
  signal: AbortSignal,
  notices?: BuilderOwnerNotices,
) {
  const selectors = scriptCardSelectors(args, true);
  if (!selectors || !cardKey.safeParse(selectors.key).success) {
    throw new StartRefusal("invalid_arguments", "Pass --card KEY and --role ROLE for the Work Board builder.");
  }
  if (!selectorRole.safeParse(selectors.role).success) {
    throw new StartRefusal("builder:unknown_role", "Choose impl, docs, review, check or plan-review.");
  }
  const manager = await readLinkedProjectManager(bb.sdk, projectId, signal, "builder").catch(error => {
    signal.throwIfAborted();
    throw new StartRefusal("work_board_manager_unverified",
      error instanceof Error ? error.message : "Cannot verify the current Work Board manager.");
  });
  const card = readCard(await readWorkBoard(env, ["show", selectors.key, "--with-plan", "--json"], signal), selectors.key, projectId);
  if (!card.task.id || card.project.id !== manager.trackerId) {
    throw new StartRefusal("work_board_manager_unverified", "The card does not match the verified Work Board tracker.");
  }
  const { plugin, ownerThreadId } = resolveScope(card.task.description ?? "", projectId, parentThreadId);
  const health = await ownerHealth(bb.sdk, projectId, ownerThreadId, signal);
  signal.throwIfAborted();
  if (registeredOwner(projectId, plugin) !== ownerThreadId) {
    throw new StartRefusal("builder_owner_unverified", `${plugin}: The registered plugin owner changed. Retry the launch.`);
  }
  if (health === "unknown") throw new StartRefusal("builder_owner_unverified", `${plugin}: Cannot verify the registered plugin owner. Retry when the BB host is reachable.`);
  if (health !== "live") {
    try { notices?.note(projectId, plugin, ownerThreadId, health); }
    catch { bb.log.warn("Could not record the Spawn Gate builder owner notice"); }
    if (parentThreadId !== manager.target.id) {
      throw new StartRefusal("builder_owner_unavailable", `${plugin}: The registered plugin owner is ${health}. Ask the current Work Board manager to launch or rotate the owner.`);
    }
  } else if (parentThreadId !== ownerThreadId && parentThreadId !== manager.target.id) {
    throw new StartRefusal("builder:scope_not_allowed", `${plugin}: Have the live plugin owner or current Work Board manager launch this card.`);
  }
  const authority = {
    version: 1, projectId, requestedCard: selectors.key, cardKey: card.task.key, taskId: card.task.id,
    trackerId: manager.trackerId, role: selectors.role, parentThreadId, plugin, scope: `plugins/${plugin}/`,
    managerThreadId: manager.target.id, ownerThreadId, ownerState: health,
  };
  return { authority, card };
}
