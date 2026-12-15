import { expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { projectConfigHandlers } from "./index";

it.each([["notifyReadyReports", "ready"], ["notifyQuestionReports", "question"], ["notifyBlockerReports", "blocker"]] as const)("reads only the %s report override", (key, kind) => {
  const get = vi.fn(() => undefined);
  const prepare = vi.fn((sql: string) => {
    expect(sql).toBe("SELECT kind FROM report_notification_overrides WHERE project_id=? AND kind=?");
    return { get };
  });
  const bb = { storage: { database: () => ({ prepare }) } } as unknown as BbPluginApi;
  const store = { tasks: { getProject: () => ({ id: "project_example" }) } } as unknown as TasksApiStore;
  expect(projectConfigHandlers(bb, store)["config.get"]({ projectId: "project_example", key })).toEqual({ projectId: "project_example", values: { [key]: "on" } });
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith("project_example", kind);
});
