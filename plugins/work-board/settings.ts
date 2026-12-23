import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  autoArchiveAfterDaysSchema,
  boardPreferencesSchema,
  BOARD_PREFERENCES_KEY,
} from "./shared/project-settings";

export async function migrateSettings(bb: BbPluginApi) {
  if (!(await bb.storage.kv.get("status-notifications:project-migrated"))) {
    const saved = await bb.storage.kv.get(BOARD_PREFERENCES_KEY);
    if (saved) {
      // Saved preferences once carried the removed global notification mode, which the strict schema refuses.
      const { statusNotifications: _old, ...preferences } = z.object({}).passthrough().parse(saved) as Record<string, unknown>;
      await bb.storage.kv.set(BOARD_PREFERENCES_KEY, boardPreferencesSchema.parse(preferences));
    }
    await bb.storage.kv.set("status-notifications:project-migrated", true);
  }
  if (await bb.storage.kv.get("project-settings:migrated")) return;
  // shortcut: legacy controls stay visible for the migration load; reload once to remove them.
  const legacy = bb.settings.define({
    autoArchiveAfterDays: { type: "select", label: "Legacy auto-archive interval (migrated)", options: autoArchiveAfterDaysSchema.options, default: "off" },
    defaultScreen: { type: "select", label: "Legacy default screen (migrated)", options: boardPreferencesSchema.shape.defaultScreen.options, default: "last-project-board" },
  });
  const values = await legacy.get();
  const days = autoArchiveAfterDaysSchema.parse(values.autoArchiveAfterDays ?? "off");
  // Null marks pre-project settings; retries never replace an explicit project choice.
  bb.storage.database().prepare<[string]>("UPDATE projects SET auto_archive_after_days = COALESCE(auto_archive_after_days, ?)").run(days);
  if (!(await bb.storage.kv.get(BOARD_PREFERENCES_KEY))) {
    await bb.storage.kv.set(BOARD_PREFERENCES_KEY, boardPreferencesSchema.parse({
      defaultScreen: values.defaultScreen ?? "last-project-board",
    }));
  }
  await bb.storage.kv.set("project-settings:migrated", true);
}
