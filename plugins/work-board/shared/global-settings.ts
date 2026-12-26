import { z } from "zod";
import { DEFAULT_BOARD_PREFERENCES, boardPreferencesSchema } from "./project-settings";

// The native global fields Work Board owns, shared by the server descriptors and the settings page.
export const START_SCREENS = boardPreferencesSchema.shape.defaultScreen.options;
export const OPEN_THREADS_IN = ["bb", "agent-hub"] as const;
export const OPEN_THREADS_IN_LABELS: Record<(typeof OPEN_THREADS_IN)[number], string> = { bb: "bb chat", "agent-hub": "Agent Hub" };

export const GLOBAL_SETTING_LABELS = {
  startScreen: "Start screen",
  openThreadsIn: "Open thread links in",
  badgeWaitingOnOwner: "Navigation badge counts: Tasks waiting on you",
};
export type GlobalSettingKey = keyof typeof GLOBAL_SETTING_LABELS;

export const GLOBAL_SETTING_DEFAULTS: Record<GlobalSettingKey, string | boolean> = {
  startScreen: DEFAULT_BOARD_PREFERENCES.defaultScreen,
  openThreadsIn: "bb",
  badgeWaitingOnOwner: true,
};

/** A patch of the native fields; each key is validated by its descriptor on the server. */
export const globalSettingsPatchSchema = z.object({
  startScreen: z.string(),
  openThreadsIn: z.string(),
  badgeWaitingOnOwner: z.boolean(),
}).partial().strict();
export type GlobalSettingsPatch = z.infer<typeof globalSettingsPatchSchema>;
/** The refusal of a write whose `expected` values no longer match the stored ones. */
export const STALE_GLOBAL_SETTING = "Settings changed elsewhere; reload them before writing";
