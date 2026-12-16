import { expect, it } from "vitest";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";

it("retains page tabs and registers per-task thread tabs and chat interceptor", async () => {
  const app = await loadPluginApp(() => import("../app"));
  expect(app.tabs.filter(tab => tab.context.kind === "thread").map(tab => tab.id)).toEqual(expect.arrayContaining(["task-detail", "plan"]));
  expect(app.tabs.find(tab => tab.context.kind === "thread" && tab.id === "task")).toBeUndefined();
  expect(app.tabs.filter(tab => tab.context.kind === "nav-panel").map(tab => tab.id)).toEqual(expect.arrayContaining(["navigation", "plan"]));
  expect(app.tabs.find(tab => tab.context.kind === "nav-panel" && tab.id === "kanban")).toBeUndefined();
  expect(app.messageMetadata.find(segment => segment.id === "task-links")).toBeDefined();
});
