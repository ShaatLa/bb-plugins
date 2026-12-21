import { assertNoSecretsInValue } from "./secret-guard";
import { StaffingRefusal, type StaffingBinding, type StaffingHooks, type ProfileTuple } from "./staffing";
import type { StaffingBindingV2 } from "./staffing-v2-wire";
import type { Profiles } from "./profiles";
import { splitTarget, type ModelTiers } from "./tiers";

export function staffingSelection(binding: StaffingBinding, profiles: Profiles) {
  assertNoSecretsInValue(binding.builderInputs, "staffed builder inputs");
  assertNoSecretsInValue(binding.aboveDefaultReason, "above-default reason");
  const { revision, profiles: entries } = profiles.snapshot(binding.projectId);
  const choice = binding.kind === "automatic" ? { kind: "profile" as const, profileKey: binding.profileKey } : binding.selection;
  if (choice.kind === "explicit") {
    const { providerId, modelId, effort } = choice;
    return { revision, primary: { providerId, modelId, effort }, equivalents: [] as ProfileTuple[] };
  }
  const profile = entries.find(row => row.key === choice.profileKey)?.value;
  if (!profile) throw new StaffingRefusal("profile_unavailable", "The agreed staffing profile is no longer available.");
  return { revision, primary: profile.primary as ProfileTuple, equivalents: profile.equivalents as ProfileTuple[] };
}

export function staffingTier(tuple: ProfileTuple, tiers: ModelTiers): string | undefined {
  const keys = Object.entries(tiers).filter(([, target]) => {
    const pair = splitTarget(target);
    return pair.providerId === tuple.providerId && pair.model === tuple.modelId;
  }).map(([key]) => key);
  return keys.length === 1 ? keys[0] : undefined;
}

export function staffingArgs(binding: StaffingBinding | StaffingBindingV2, cardKey: string, tier: string, effort: string) {
  const inputs = binding.builderInputs;
  const args = ["--card", cardKey, "--role", binding.role, "--tier", tier, "--effort", effort, `--task=${inputs.task}`];
  if (inputs.boundary) args.push(`--boundary=${inputs.boundary}`);
  if (inputs.consumers) args.push(`--consumers=${inputs.consumers}`);
  if (inputs.planPart) args.push(`--plan-part=${inputs.planPart.selector}`);
  if (binding.aboveDefaultReason) args.push(`--reason=${binding.aboveDefaultReason}`);
  if (inputs.environment?.kind === "existing") args.push("--environment", inputs.environment.environmentId);
  if (inputs.environment?.kind === "worktree") {
    args.push("--new-environment", "worktree");
    if (inputs.environment.baseBranch) args.push(`--base-branch=${inputs.environment.baseBranch}`);
  }
  return args;
}

type Selection = ReturnType<typeof staffingSelection>;

export type StaffedLaunch = { hooks: StaffingHooks } & (
  { binding: StaffingBinding; selected: Selection; protocol?: 1 } |
  { binding: StaffingBindingV2; selected: Selection; protocol: 2; tier: string; expectedHostId?: string; sourceCommit?: string; selectionNote?: string; beforeReserve?: () => Promise<void> }
);
