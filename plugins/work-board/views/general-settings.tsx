import { useEffect, useState } from "react";
import { useSettings } from "@get-bb/plugin-sdk/app";
import { useTasksRpc } from "../shell/data.js";
import { BADGE_CRITERIA, BADGE_CRITERION_LABELS } from "../shared/badge.js";
import {
  BADGE_FIELDS, GLOBAL_SETTING_DEFAULTS, OPEN_THREADS_IN, OPEN_THREADS_IN_LABELS, START_SCREENS,
  type GlobalSettingKey, type GlobalSettingsPatch,
} from "../shared/global-settings.js";
import { SelectRow, SettingsCard, SwitchRow, useSaveStatus } from "./settings-card.js";
import { StorageSettings } from "./storage-settings.js";

const START_SCREEN_LABELS: Record<(typeof START_SCREENS)[number], string> = {
  "last-project-board": "Last project: board",
  "last-project-list": "Last project: list",
  all: "All tasks",
  active: "Active tasks",
};

/** Native field values as the host reports them, with this page's acknowledged writes on top until the host catches up. */
function useGlobalSettings() {
  const rpc = useTasksRpc();
  const { values } = useSettings();
  const [acknowledged, setAcknowledged] = useState<GlobalSettingsPatch>({});
  useEffect(() => setAcknowledged({}), [values]);
  const value = <K extends GlobalSettingKey>(key: K) => (acknowledged[key] ?? values?.[key] ?? GLOBAL_SETTING_DEFAULTS[key]) as NonNullable<GlobalSettingsPatch[K]>;
  // `expected`: the stored values the change was built on; the server refuses the write when they changed meanwhile.
  const write = async (patch: GlobalSettingsPatch, expected?: GlobalSettingsPatch) => {
    const result = await rpc.call("globalSettings.set", { values: patch, ...(expected ? { expected } : {}) });
    setAcknowledged((current) => ({ ...current, ...result.values }));
  };
  // Writes wait for the host's values: a default shown meanwhile would overwrite a stored value.
  return { value, write, loaded: values !== undefined };
}


/** The global settings; they apply to every project and are shown whether or not a project exists. */
export function GeneralSettings() {
  const { value, write, loaded } = useGlobalSettings();
  const links = useSaveStatus();
  const badges = useSaveStatus();
  return (
    <div className="space-y-4">
      <SettingsCard title="Start and links" description="Where Work Board opens and where thread links lead." save={links.status}>
        <SelectRow label="Start screen" value={value("startScreen")} disabled={links.busy || !loaded}
          options={START_SCREENS.map((screen) => [screen, START_SCREEN_LABELS[screen]] as const)}
          onChange={(startScreen) => void links.track(() => write({ startScreen }), undefined, "startScreen")} hint="The screen Work Board shows when it opens." />
        <SelectRow label="Open thread links in" value={value("openThreadsIn")} disabled={links.busy || !loaded}
          options={OPEN_THREADS_IN.map((target) => [target, OPEN_THREADS_IN_LABELS[target]] as const)}
          onChange={(openThreadsIn) => void links.track(() => write({ openThreadsIn }), undefined, "openThreadsIn")} hint="Agent Hub falls back to bb chat when it is not installed." />
      </SettingsCard>
      <SettingsCard title="Navigation badges" save={badges.status}
        description="Which tasks the navigation badge counts."
        details="Tasks matching a switch that is on are counted in the Work Board navigation badge; a task matching several counts once.">
        {BADGE_CRITERIA.map((criterion) => (
          <SwitchRow key={criterion} label={BADGE_CRITERION_LABELS[criterion]} checked={value(BADGE_FIELDS[criterion])} disabled={badges.busy || !loaded}
            onChange={(on) => void badges.track(() => write({ [BADGE_FIELDS[criterion]]: on }), undefined, BADGE_FIELDS[criterion])} />
        ))}
      </SettingsCard>
      <StorageSettings />
    </div>
  );
}
