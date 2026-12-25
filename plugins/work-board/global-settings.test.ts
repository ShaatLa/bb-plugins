import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "./api";
import { getBadgeCriteria, getBoardPreferences, registerGlobalSettings, setBadgeCriteria } from "./global-settings";

const setup = () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  registerTasksApi(bb, createStore(bb));
  const set = (values: Record<string, unknown>) => harness.callRpc("globalSettings.set", { values }) as Promise<{ values: Record<string, unknown> }>;
  return { bb, harness, set };
};

it("changes one badge key without touching the other badge fields, and validates selects against their options", async () => {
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

it.each([
  { on: "only the removed item", stored: { badgeNeedsAnswer: true }, expected: ["waiting_on_owner"] },
  { on: "no item", stored: { badgeNeedsAnswer: false }, expected: ["waiting_on_owner"] },
  { on: "the removed item and another", stored: { badgeNeedsAnswer: true, badgeInReview: true }, expected: ["in_review"] },
])("after the unanswered-questions badge item is removed, a profile with $on on counts $expected", async ({ stored, expected }) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  // The former version's fields, with "open" and "waiting on you" switched off.
  const former = bb.settings.define(Object.fromEntries(["badgeOpen", "badgeWaitingOnOwner", "badgeInReview", "badgeNeedsAnswer"]
    .map((key) => [key, { type: "boolean" as const, label: key, default: false }])));
  await former.experimental_set({ badgeOpen: false, badgeWaitingOnOwner: false, ...stored });
  const load = (next: typeof bb) => registerGlobalSettings(next, () => {});
  const updated = await harness.lifecycle.reload(load);
  try {
    expect(Object.keys(updated.harness.registrations.settingsDescriptors ?? {})).not.toContain("badgeNeedsAnswer");
    expect(await getBadgeCriteria(updated.bb)).toEqual(expected);
    // Once only: a later "everything off" stays off.
    await setBadgeCriteria(updated.bb, []);
    const again = await updated.harness.lifecycle.reload(load);
    expect(await getBadgeCriteria(again.bb)).toEqual([]);
    await again.harness.dispose();
  } finally { await updated.harness.dispose(); }
});

it("counts 'waiting on you' for a pre-native store that had only the removed badge item", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await bb.storage.kv.set("navigation-badge:criteria", ["needs_answer"]);
    await bb.storage.kv.set("navigation-badge:waiting-on-owner-upgraded", true);
    await registerGlobalSettings(bb, () => {});
    expect(await getBadgeCriteria(bb)).toEqual(["waiting_on_owner"]);
  } finally { await harness.dispose(); }
});
