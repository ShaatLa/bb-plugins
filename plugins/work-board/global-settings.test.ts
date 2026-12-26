import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "./api";
import { getBoardPreferences, getGlobalSettings, registerGlobalSettings } from "./global-settings";

const setup = () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  registerTasksApi(bb, createStore(bb));
  const set = (values: Record<string, unknown>) => harness.callRpc("globalSettings.set", { values }) as Promise<{ values: Record<string, unknown> }>;
  return { bb, harness, set };
};

it("changes the badge switch without touching the other fields, and validates selects against their options", async () => {
  const { bb, harness, set } = setup();
  try {
    expect((await getGlobalSettings(bb)).badgeWaitingOnOwner).toBe(true);
    expect(await set({ badgeWaitingOnOwner: false })).toEqual({ values: { badgeWaitingOnOwner: false } });
    expect((await getGlobalSettings(bb)).badgeWaitingOnOwner).toBe(false);
    await expect(set({ startScreen: "nowhere" })).rejects.toThrow(/startScreen/);
    await expect(set({ badgeWaitingOnOwner: "yes" })).rejects.toThrow();
    await expect(set({ badgeOpen: true })).rejects.toThrow();
    await set({ startScreen: "all", openThreadsIn: "agent-hub" });
    expect(await getBoardPreferences(bb)).toEqual({ defaultScreen: "all" });
  } finally { await harness.dispose(); }
});

it.each([
  { upgraded: true, expected: false },
  { upgraded: false, expected: true },
])("moves a pre-native badge store once (upgraded: $upgraded)", async ({ upgraded, expected }) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await bb.storage.kv.set("navigation-badge:criteria", ["open"]);
    await bb.storage.kv.set("navigation-badge:waiting-on-owner-upgraded", upgraded);
    await registerGlobalSettings(bb, () => {});
    expect((await getGlobalSettings(bb)).badgeWaitingOnOwner).toBe(expected);
  } finally { await harness.dispose(); }
});
