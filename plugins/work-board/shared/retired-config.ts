// Read compatibility for scripts written before these settings were removed.
export const RETIRED_PROJECT_CONFIG_KEYS = ["reportDeliveryMode", "checkReceipt", "checkReadiness", "doneRequiresReview", "doneFromStatuses", "staleIdleMinutes", "statusNotifications", "overview", "requireRecapApproval", "notifyManagerOnPlanScopeChange"] as const;

export function isRetiredProjectConfigKey(key: string | undefined): boolean {
  return key !== undefined && (RETIRED_PROJECT_CONFIG_KEYS as readonly string[]).includes(key);
}
