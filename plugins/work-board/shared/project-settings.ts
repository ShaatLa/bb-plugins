import { z } from "zod";

export const sessionRoleInstructionsSchema = z.string()
  .refine((value) => new TextEncoder().encode(value).length <= 1000, "Use at most 1,000 UTF-8 bytes")
  .transform((value) => value.trim() || null)
  .nullable();

export const autoArchiveAfterDaysSchema = z.enum(["off", "3", "7", "14", "30"]);
export const staleIdleThresholdSchema = z.enum(["off", "30", "45", "60", "120"]);
export const statusNotificationsSchema = z.enum(["off", "all", "done"]);
/**
 * How plans apply to a project; off is the default for new projects. `optional` is plans and review without any
 * refusal; `required` also keeps a card out of In progress until its plan is approved. Only the owner changes it.
 */
export const planningSchema = z.enum(["off", "optional", "required"]);
/** Who may record a plan exemption on a card: nobody (default), the project's manager, or the manager or the card's active lead. Only the owner changes it. */
export const planExemptionPolicySchema = z.enum(["off", "manager", "lead_or_manager"]);
export const PLAN_EXEMPTION_POLICY_OWNER_ONLY = "the plan exemption policy is changed by the owner in the project settings";
export const planningOn = (project: { planning?: string | null }) => project.planning === "optional" || project.planning === "required";
export const planningRequired = (project: { planning?: string | null }) => project.planning === "required";
export const planningOffMessage = (prefix: string) => `planning is off for project ${prefix}; the owner can enable it in the project settings`;
export const READINESS_OWNER_ONLY = "check readiness is changed by the owner in the project settings";
/** The statuses an agent may move a card to Done from (project setting "Done after review"); empty means any status. */
export const doneFromStatusesSchema = z.array(z.string().trim().min(1)).max(50).refine((ids) => new Set(ids).size === ids.length, { message: "status ids must be unique" });
export const DONE_REVIEW_OWNER_ONLY = "done after review is changed by the owner in the project settings";
export const READINESS_HINT = "This project checks readiness before owner checks: smoke-test what you send";
/** Whether an executor, designer or QA start waits for the owner's Approve on the current Recap (strict planning only); only the owner turns it on or off. */
export const RECAP_APPROVAL_OWNER_ONLY = "requiring the owner's Approve on the Overview is changed by the owner in the project settings";
export const STRICT_PLANNING_OWNER_ONLY = "strict planning is turned off by the owner in the project settings";
export const PLANNING_OWNER_ONLY = "planning is changed by the owner in the project settings";
/** Automation switches of the closed-card thread handling; both default to on. */
export const ownerLanguageSchema = z.enum(["en", "ru"]);
export type OwnerLanguage = z.infer<typeof ownerLanguageSchema>;
export const maxPlanIterationsSchema = z.number().int().min(1).max(100).nullable();
export const archiveSettingSchema = z.enum(["on", "off"]);
export const boardPreferencesSchema = z.object({
  defaultScreen: z.enum(["last-project-board", "last-project-list", "all", "active"]),
}).strict();

export type BoardPreferences = z.infer<typeof boardPreferencesSchema>;
export const DEFAULT_BOARD_PREFERENCES = boardPreferencesSchema.parse({ defaultScreen: "last-project-board" });
export const BOARD_PREFERENCES_KEY = "board:preferences";

export function idleThreshold(project: { staleIdleMinutes?: string }): number | null {
  return project.staleIdleMinutes === "off" ? null : Number(project.staleIdleMinutes ?? "45");
}
