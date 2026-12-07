const retryableCodes = [
  "card_parent_role_unverified", "card_policy_unverified", "work_board_manager_unverified", "builder_owner_unverified",
  "project_active_card_admission_unavailable", "project_active_card_limit", "project_active_card_launch_unresolved",
  "machine_unavailable", "parent_not_ready", "over_pace", "provider_not_ready", "slots_status_unavailable", "board_unavailable", "plan_unavailable", "quota_unavailable", "quota_exhausted", "recap_gate_unavailable", "session_roles_unavailable",
] as const;
type RetryableCode = typeof retryableCodes[number];
type RefusalCode = RetryableCode | "builder_owner_unavailable" | "card_admission_required" | "card_parent_role_forbidden" | "project_active_card_launch_not_started" | "scope_mismatch" | "card_ineligible" | "attempt_conflict" | "unsupported" | "invalid_parent" | "wrong_mode" | "invalid_builder_config" |
  "builder_unavailable" | "builder_timeout" | "builder_output_limit" | "builder_error" |
  "invalid_builder_output" | "provider_not_allowed" | "invalid_machine" |
  "invalid_placement" | "heavy_slots_unsupported" | "unknown_tier" | "model_not_current" | "tier_required" | "invalid_arguments" | "invalid_template" | "card_not_found" | "card_not_open" |
  "wrong_project" | "tier_not_allowed" | "reason_required" | "invalid_permission_mode" | "role_needs_worktree" |
  "invalid_environment" | "invalid_brief_path" | "unreadable_brief" | "role_required" | "missing_sections" | "plan_not_approved" | "plan_part_not_found" | "recap_approval_required" | "session_role_not_in_catalog" | `builder:${string}`;

export class StartRefusal extends Error {
  constructor(readonly reasonCode: RefusalCode, message: string,
    readonly retryable = retryableCodes.some(code => code === reasonCode)) {
    super(message);
  }
}

export function isCardParentRefusal(error: StartRefusal) {
  return error.reasonCode === "card_parent_role_forbidden" || error.reasonCode === "card_parent_role_unverified";
}

export const cardAdmissionRequired = () => new StartRefusal("card_admission_required",
  "This session needs a verified card admission. Ask the card's lead to start it.");

export function isCardAdmissionRefusal(error: StartRefusal) {
  return error.reasonCode === "card_admission_required" || error.reasonCode === "card_policy_unverified";
}

export function isWorkBoardBuilderRefusal(error: StartRefusal) {
  return error.reasonCode === "work_board_manager_unverified" || error.reasonCode === "builder_owner_unverified" ||
    error.reasonCode === "builder_owner_unavailable";
}
