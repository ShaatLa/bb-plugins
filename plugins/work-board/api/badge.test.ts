import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "./index";
import { navigationBadgeCount } from "./badge";
import { badgeLabel } from "../shared/badge";

describe("navigation badge", () => {
  it("counts the tasks waiting on the owner, and nothing while switched off", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Badge", prefix: "BDG", color: "blue" });
    const owner = store.tasks.createTask({ projectId: project.id, title: "Owner with question" });
    store.tasks.createTask({ projectId: project.id, title: "Review", status: "in_review" });
    store.tasks.createTask({ projectId: project.id, title: "Plain todo" });
    bb.storage.database()
      .prepare("INSERT INTO task_questions (id, task_id, payload) VALUES (?, ?, ?)")
      .run("q1", owner.id, JSON.stringify({ selectedOptionIds: [], answerText: "" }));

    expect(navigationBadgeCount(bb)).toBe(1);
    expect(await harness.callRpc("navigationBadge", null)).toEqual({ count: 1 });
    await harness.callRpc("globalSettings.set", { values: { badgeWaitingOnOwner: false } });
    expect(await harness.callRpc("navigationBadge", null)).toEqual({ count: 0 });
    await harness.dispose();
  });

  it("names the count in the tooltip", () => {
    expect(badgeLabel(1)).toBe("1 task waiting on you");
    expect(badgeLabel(2)).toBe("2 tasks waiting on you");
  });
});
