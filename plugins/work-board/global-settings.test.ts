import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "./api";
import { getBadgeCriteria, getBoardPreferences } from "./global-settings";

const setup = () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  registerTasksApi(bb, createStore(bb));
  const set = (values: Record<string, unknown>) => harness.callRpc("globalSettings.set", { values }) as Promise<{ values: Record<string, unknown> }>;
  return { bb, harness, set };
};

it("changes one badge key without touching the other five, and validates selects against their options", async () => {
  const { bb, harness, set } = setup();
  try {
    expect(await getBadgeCriteria(bb)).toEqual(["open", "waiting_on_owner"]);
    expect(await set({ badgeInReview: true })).toEqual({ values: { badgeInReview: true } });
    expect(await getBadgeCriteria(bb)).toEqual(["open", "waiting_on_owner", "in_review"]);
    await set({ badgeOpen: false });
    expect(await getBadgeCriteria(bb)).toEqual(["waiting_on_owner", "in_review"]);
    await expect(set({ startScreen: "nowhere" })).rejects.toThrow(/startScreen/);
    await expect(set({ badgeOpen: "yes" })).rejects.toThrow();
    await set({ startScreen: "all", openThreadsIn: "agent-hub" });
    expect(await getBoardPreferences(bb)).toEqual({ defaultScreen: "all" });
  } finally { await harness.dispose(); }
});
