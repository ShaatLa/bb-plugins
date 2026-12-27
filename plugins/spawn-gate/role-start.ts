// Starts of the roles a project's launch template permits a plugin to run without a card.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { mergedRole, parseTemplate, roleName } from "./card";
import type { LaunchActivity } from "./launch-activity";
import { ProcessSourceError, type ResolveProcessSource } from "./process-source";
import { StartRefusal } from "./refusal";
import type { RolePartResult } from "./rules-source";
import { readProcessInstructions } from "./start";
import { launchTier, rootHost, tierCandidates, tierStartInput } from "./tier-start";
import { tierName, type ModelTiers } from "./tiers";

const { projectId, title, brief, reasoningLevel, permissionMode } = tierStartInput.shape;
const place = { hostId: z.string().min(1), folder: z.string().nullable() };
export const roleStartInput = z.object({
  projectId, role: roleName, tier: tierName, title, brief, reasoningLevel, permissionMode,
  expected: z.object(place).strict().optional(),
}).strict();
export const roleListInput = z.object({ projectId }).strict();
export const roleListOutput = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("success"), roles: z.array(z.object({ role: z.string(), ...place }).strict()) }).strict(),
  z.object({ outcome: z.literal("refused"), reasonCode: z.string(), message: z.string(), retryable: z.boolean() }).strict(),
]);

type Caller = { kind: string; pluginId?: string };
type Deps = {
  policy: (projectId: string) => { enabled: boolean; method: string; templateFile: string; modelTiers: ModelTiers };
  resolveSource: ResolveProcessSource;
  rootProblem: (projectId: string) => string | null;
  rolePart: (projectId: string, role: string) => RolePartResult | null;
  /** Issues the one-use admission of a parentless role session. */
  admit: (projectId: string, role: string, brief: string) => { prompt: string; revoke: () => void };
  record: (projectId: string, reason: string) => void;
  activity?: LaunchActivity;
};
type Role = ReturnType<typeof mergedRole>;

export function createRoleStart(bb: BbPluginApi, deps: Deps) {
  const knownProject = async (id: string, signal: AbortSignal) => (await bb.sdk.projects.list({ signal })).some(project => project.id === id);

  /** The calling plugin and the template as Card mode reads it, at the verified rules-source commit. */
  const permit = async (id: string, caller: Caller, known: boolean, signal: AbortSignal, role?: string) => {
    if (caller.kind !== "plugin" || !caller.pluginId) throw new StartRefusal("plugin_caller_required", "Only a plugin can call this method.");
    if (!known) throw new StartRefusal("unknown_project", "The project must exist.");
    const rules = deps.policy(id);
    if (!rules.enabled || rules.method !== "card") throw new StartRefusal("wrong_mode", "Starts without a card require Card mode with Spawn Gate enforcement on.");
    if (role === "manager") throw new StartRefusal("manager_role", "The manager role cannot start this way.");
    let source: Awaited<ReturnType<ResolveProcessSource>>;
    try { source = await deps.resolveSource(id, { signal, sync: true }); }
    catch (error) {
      if (!(error instanceof ProcessSourceError)) throw error;
      throw new StartRefusal("card_policy_unverified", error.message);
    }
    if (!source || !rules.templateFile) throw new StartRefusal("invalid_builder_config", "Card mode reads templateFile from the rules source clone. Turn on a rules source for this project and set templateFile.");
    if (!Object.keys(rules.modelTiers).length) throw new StartRefusal("invalid_builder_config", "Card mode needs model tiers.");
    const text = await readProcessInstructions(source, rules.templateFile, signal, "templateFile").catch((error: Error) => {
      signal.throwIfAborted();
      throw new StartRefusal("invalid_template", `${rules.templateFile}: ${error.message}`);
    });
    return { pluginId: caller.pluginId, modelTiers: rules.modelTiers, template: parseTemplate(text, rules.templateFile).rules };
  };

  /** Where a role's session runs; `folder` is null when it has no fixed folder. */
  const placeOf = async (id: string, role: Role, signal: AbortSignal) => {
    const { project, hostId } = await rootHost(bb, id, signal);
    const unavailable = new StartRefusal("placement_unavailable", "Cannot determine the project's root execution host.", true);
    if (!hostId) throw unavailable;
    if (role.worktree) return { hostId, folder: null, workspace: { type: "managed-worktree" as const, baseBranch: { kind: "default" as const } } };
    if (!role.cardlessFolder && project.kind === "personal") return { hostId, folder: null, workspace: { type: "personal" as const } };
    const path = role.cardlessFolder ?? project.sources.find(source => source.hostId === hostId)?.path;
    if (!path) throw unavailable;
    return { hostId, folder: path, workspace: { type: "unmanaged" as const, path } };
  };

  const launch = async (input: z.infer<typeof roleStartInput>, caller: Caller, known: boolean, signal: AbortSignal, spawning: () => void) => {
    const { projectId: id, role, tier } = input;
    const { pluginId, modelTiers, template } = await permit(id, caller, known, signal, role);
    const rules = mergedRole(template, role);
    if (!rules.cardlessPlugins) throw new StartRefusal("role_not_cardless", `The launch template does not permit a ${role} to start without a card.`);
    if (!rules.cardlessPlugins.includes(pluginId)) throw new StartRefusal("caller_not_allowed", `The launch template does not permit plugin ${pluginId} to start a ${role}.`);
    const candidates = tierCandidates(modelTiers, tier);
    if (!candidates) throw new StartRefusal("unknown_tier", `Unknown tier ${tier}.`);
    if (rules.tiers && !rules.tiers.includes(tier) && !rules.tiers.includes(`${tier}:${input.reasoningLevel}`)) {
      throw new StartRefusal("tier_not_allowed", `A ${role} may start only: ${rules.tiers.map(item => item.replace(":", " ")).join(", ")}.`);
    }
    if (rules.aboveTiers?.includes(tier)) throw new StartRefusal("reason_required", `${tier} is above the default tier for a ${role}, and this method takes no reason.`);
    const { hostId, folder, workspace } = await placeOf(id, rules, signal);
    if (input.expected && (input.expected.hostId !== hostId || input.expected.folder !== folder)) {
      throw new StartRefusal("workspace_changed", "The session would start on another host or folder. Call roles.list.v1 again.", true);
    }
    const rootProblem = deps.rootProblem(id);
    if (rootProblem !== null) throw new StartRefusal("project_rules_unavailable", `The session would not get the project rules: ${rootProblem}.`);
    const part = deps.rolePart(id, role);
    if (!part?.ok) throw new StartRefusal("role_file_unavailable", `The session would not get its role file: ${part ? part.reason : `turn role files on and set roleFiles.${role}`}.`);
    const providers = template.providers ?? {};
    const provider = (providerId: string) => Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
    return launchTier(bb, {
      projectId: id, tier, hostId, workspace, title: input.title, reasoningLevel: input.reasoningLevel, candidates,
      excluded: ({ providerId }) => {
        const limits = provider(providerId);
        if (limits?.roles && !limits.roles.includes(role)) return "provider not allowed for this role";
        if (limits?.permissionMode && input.permissionMode && input.permissionMode !== limits.permissionMode) return "permission mode not allowed";
        return undefined;
      },
      permissionMode: providerId => input.permissionMode ?? provider(providerId)?.permissionMode,
      prompt: () => {
        spawning();
        const admission = deps.admit(id, role, input.brief);
        return { text: admission.prompt, failed: admission.revoke };
      },
    }, signal, deps.activity);
  };

  return {
    async start(input: z.infer<typeof roleStartInput>, caller: Caller, signal: AbortSignal) {
      const flight = deps.activity?.request(input.projectId);
      flight?.run();
      let known = false, failure = "request_error";
      try {
        known = await knownProject(input.projectId, signal);
        const result = await launch(input, caller, known, signal, () => { failure = "spawn_error"; });
        deps.record(input.projectId, result.outcome === "success" ? "success" : result.reasonCode);
        return result;
      } catch (error) {
        if (error instanceof StartRefusal) {
          if (known) deps.record(input.projectId, error.reasonCode);
          return { outcome: "refused" as const, tier: input.tier, reasonCode: error.reasonCode, message: error.message, retryable: error.retryable, skipped: [] };
        }
        if (known) deps.record(input.projectId, signal.aborted ? "cancelled" : failure);
        throw error;
      } finally { flight?.done(); }
    },
    async list({ projectId: id }: z.infer<typeof roleListInput>, caller: Caller, signal: AbortSignal) {
      try {
        const { pluginId, template } = await permit(id, caller, await knownProject(id, signal), signal);
        const roles: { role: string; hostId: string; folder: string | null }[] = [];
        for (const role of Object.keys(template.roles ?? {})) {
          const rules = mergedRole(template, role);
          if (role === "manager" || !rules.cardlessPlugins?.includes(pluginId)) continue;
          const { hostId, folder } = await placeOf(id, rules, signal);
          roles.push({ role, hostId, folder });
        }
        return { outcome: "success" as const, roles };
      } catch (error) {
        if (!(error instanceof StartRefusal)) throw error;
        return { outcome: "refused" as const, reasonCode: error.reasonCode, message: error.message, retryable: error.retryable };
      }
    },
  };
}
