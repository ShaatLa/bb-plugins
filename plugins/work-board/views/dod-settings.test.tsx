// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TasksRefreshProvider } from "../shell/refresh";
import { DodSection } from "./settings";
import type { Project } from "../shared/contract";

afterEach(cleanup);
const project = { id: "project_example", name: "Example", prefix: "EXA", nextTaskNumber: 1, color: "blue", folderId: null, linkedBbProjectId: null, createdAt: "2026-01-01T00:00:00.000Z" } as Project;
for (const mode of ["readonly", "session"] as const) it(`does not write the DoD setting in ${mode} mode`, async () => {
  const writes = vi.fn();
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DodSection project={project} onSaved={() => {}} surfaceMode={mode} /></TasksRefreshProvider> }, {}, { rpc: { "config.get": () => ({ projectId: project.id, values: { dodEnabled: "off" } }), updateProject: writes } });
  expect(await slot.findByText("Require Definition of done: Off")).toBeTruthy();
  expect(slot.queryByRole("switch", { name: "Require Definition of done" })).toBeNull();
  expect(writes).not.toHaveBeenCalled();
});
