// @vitest-environment jsdom
import type { ComponentType } from "react";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { requestPlanEdit, takePlanEditRequest, threadPlanScope } from "./open";
import { createPlanStore } from "../../plans/store";
import { writeExemption } from "../../plan-exemption/record";
import { BODY, setupPlanHost } from "./test-setup";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  takePlanEditRequest("EXA-1");
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

function openDetail(openTab: () => boolean) {
  const host = setupPlanHost(harnesses);
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc: host.rpc, experimental_panel: { openTab } });
  return { ...host, slot };
}
const card = async (slot: ReturnType<typeof openDetail>["slot"]) => within(await slot.findByRole("region", { name: "Plan" }));

describe("Plan card in the task detail", () => {
  it("shows the exemption reason until the first plan is saved", async () => {
    const host = setupPlanHost(harnesses);
    host.store.tasks.updateProject(host.project.id, { planExemptionPolicy: "manager" });
    writeExemption(host.db, host.task.id, { reason: "Small change", byThreadId: "thr_example", at: new Date().toISOString() });
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc: host.rpc, experimental_panel: { openTab: () => true } });
    const plan = within(await slot.findByRole("region", { name: "Plan" }));
    await plan.findByText("Fast Track: no separate plan");
    expect(plan.getByText("Small change")).toBeTruthy();
    expect(plan.getByRole("button", { name: "Write plan" })).toBeTruthy();
    await host.save({ baseVersion: 0, body: BODY });
    await slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });
    await plan.findByText("v1");
    expect(plan.queryByText("Fast Track: no separate plan")).toBeNull();
  });

  it("says there is no plan and where agents create one", async () => {
    const { slot } = openDetail(() => true);
    const plan = await card(slot);
    await plan.findByText("No plan yet");
    expect(plan.getByText(/bb work-board plan set/)).toBeTruthy();
    expect(plan.getByRole("button", { name: "Write plan" })).toBeTruthy();
    expect(plan.queryByRole("button", { name: /Open plan/ })).toBeNull();
  });

  it("shows the reviewer: the owner, or a link to the reviewer thread", async () => {
    const host = openDetail(() => true);
    await host.save({ baseVersion: 0, body: BODY });
    const plan = await card(host.slot);
    await waitFor(() => expect(plan.getByTestId("plan-reviewer").textContent).toBe("Reviewer: owner"));
    createPlanStore(host.db, host.store.tasks).submit(host.task.id, { kind: "agent", threadId: "thr_example", name: "agent (thr_example)" }, "thr_reviewer");
    await host.slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });
    const link = await within(await plan.findByTestId("plan-reviewer")).findByRole("button", { name: "Open thread thr_reviewer" });
    expect(link.textContent).toBe("thr_reviewer");
  });

  it("has no Plan section, and reads no plan, when planning is off for the project", async () => {
    const host = setupPlanHost(harnesses);
    await host.save({ baseVersion: 0, body: BODY });
    host.store.tasks.updateProject(host.project.id, { planning: "off" });
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc: host.rpc, experimental_panel: { openTab: () => true } });
    await slot.findByRole("region", { name: "Current state" });
    await waitFor(() => expect(slot.rpcCalls.some((call: { method: string }) => call.method === "listProjects")).toBe(true));
    expect(slot.queryByRole("region", { name: "Plan" })).toBeNull();
    expect(slot.rpcCalls.map((call: { method: string }) => call.method)).not.toContain("listTaskPlanVersions");
  });

  it("sits between the description and the current state", async () => {
    const { slot } = openDetail(() => true);
    const region = await slot.findByRole("region", { name: "Plan" });
    const current = slot.getByRole("region", { name: "Current state" });
    expect(region.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot.container.querySelector('[data-variant] [contenteditable]')!.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows version, state, author and time without the version summary", async () => {
    const host = openDetail(() => true);
    await host.save({ baseVersion: 0, body: BODY, summary: "First draft" });
    await host.save({ baseVersion: 1, body: `${BODY}\nMore.\n`, summary: "Added a closing note" });
    const plan = await card(host.slot);
    await plan.findByText("v2");
    expect(plan.getByText("Draft")).toBeTruthy();
    expect(plan.getByText(/Updated by/)).toBeTruthy();
    expect(plan.getByRole("button", { name: "Open thread thr_example" })).toBeTruthy();
    expect(plan.getByTestId("plan-reviewer").textContent).toBe("Reviewer: owner");
    expect(plan.queryByText("Added a closing note")).toBeNull();
    expect(plan.queryByText("Release plan")).toBeNull();
    expect(plan.queryByRole("button", { name: "Write plan" })).toBeNull();
  });

  it("puts the state badge in the card header next to the title, with the version on the right", async () => {
    const host = openDetail(() => true);
    await host.save({ baseVersion: 0, body: BODY });
    const plan = await card(host.slot);
    const title = await plan.findByRole("heading", { name: "Plan" });
    const badge = plan.getByText("Draft");
    const version = plan.getByText("v1");
    const updated = plan.getByText(/Updated by/);
    expect(title.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(badge.compareDocumentPosition(version) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(version.compareDocumentPosition(updated) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("refreshes when the task changes", async () => {
    const host = openDetail(() => true);
    await host.save({ baseVersion: 0, body: BODY });
    const plan = await card(host.slot);
    await plan.findByText("v1");
    await host.save({ baseVersion: 1, body: `${BODY}\nMore.\n`, summary: "Second" });
    await host.harness.callRpc("setTaskPlanState", { taskId: host.task.id, state: "approved", author: { kind: "person", threadId: null, name: "You" } });
    await host.slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });
    await plan.findByText("v2");
    expect(plan.getByText("Approved")).toBeTruthy();
  });

  it("opens the plan in the Work Board page", async () => {
    const openTab = vi.fn(() => true);
    const host = openDetail(openTab);
    await host.save({ baseVersion: 0, body: BODY });
    fireEvent.click(await (await card(host.slot)).findByRole("button", { name: "Open plan for EXA-1" }));
    expect(openTab).not.toHaveBeenCalled();
    expect(host.slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: "task/EXA-1/plan" } });
  });

  it("opens a saved plan through the registered thread task tab", async () => {
    const host = setupPlanHost(harnesses);
    await host.save({ baseVersion: 0, body: BODY });
    const openTab = vi.fn(() => true);
    const tab = app.tabs.find(candidate => candidate.id === "task-detail" && candidate.context.kind === "thread") as unknown as { component: ComponentType<{ threadId: string; environment: null; params: { taskKey: string } }> };
    const slot = renderSlot(tab, { threadId: "thr_a", environment: null, params: { taskKey: "EXA-1" } }, { rpc: host.rpc, experimental_panel: { openTab } });
    fireEvent.click(await slot.findByRole("button", { name: "Open plan for EXA-1" }));
    expect(openTab).toHaveBeenCalledWith({ tab: expect.objectContaining({ id: "plan", context: { kind: "thread" } }), params: { taskKey: "EXA-1" }, title: "Plan · EXA-1" });
  });

  it("scopes Write plan intent to the initiating thread and task", async () => {
    const host = setupPlanHost(harnesses);
    const openTab = vi.fn(() => true);
    const tab = app.tabs.find(candidate => candidate.id === "task-detail" && candidate.context.kind === "thread") as unknown as { component: ComponentType<{ threadId: string; environment: null; params: { taskKey: string } }> };
    const slot = renderSlot(tab, { threadId: "thr_a", environment: null, params: { taskKey: "EXA-1" } }, { rpc: host.rpc, experimental_panel: { openTab } });
    fireEvent.click(await slot.findByRole("button", { name: "Write plan" }));
    expect(openTab).toHaveBeenCalledWith(expect.objectContaining({ tab: expect.objectContaining({ id: "plan" }), params: { taskKey: "EXA-1" } }));
    expect(takePlanEditRequest("EXA-1", threadPlanScope("thr_b", "EXA-1"))).toBe(false);
    expect(takePlanEditRequest("EXA-1")).toBe(false);
    expect(takePlanEditRequest("EXA-1", threadPlanScope("thr_a", "EXA-1"))).toBe(true);
    expect(takePlanEditRequest("EXA-1", threadPlanScope("thr_a", "EXA-1"))).toBe(false);
  });

  it("falls back only to the uniquely mounted native controller for the originating thread", async () => {
    const host = setupPlanHost(harnesses);
    const segment = app.threadContextSegments.find(item => item.id === "thread-panel-controller")!;
    function Registration({ threadId }: { threadId: string }) {
      segment.useVisible!({ threadId, projectId: "proj_1", environment: null });
      return null;
    }
    const a = vi.fn(() => true), b = vi.fn(() => true), local = vi.fn(() => false);
    const regA = renderSlot({ component: Registration }, { threadId: "thr_a" }, { experimental_panel: { openTab: a } });
    const regB = renderSlot({ component: Registration }, { threadId: "thr_b" }, { experimental_panel: { openTab: b } });
    const tab = app.tabs.find(candidate => candidate.id === "task-detail" && candidate.context.kind === "thread") as unknown as { component: ComponentType<{ threadId: string; environment: null; params: { taskKey: string } }> };
    const slot = renderSlot(tab, { threadId: "thr_a", environment: null, params: { taskKey: "EXA-1" } }, { rpc: host.rpc, experimental_panel: { openTab: local } });
    fireEvent.click(await slot.findByRole("button", { name: "Write plan" }));
    expect(local).toHaveBeenCalledOnce(); expect(a).toHaveBeenCalledOnce(); expect(b).not.toHaveBeenCalled();
    expect(takePlanEditRequest("EXA-1", threadPlanScope("thr_a", "EXA-1"))).toBe(true);
    const duplicate = renderSlot({ component: Registration }, { threadId: "thr_a" }, { experimental_panel: { openTab: vi.fn(() => true) } });
    fireEvent.click(slot.getByRole("button", { name: "Write plan" }));
    expect(a).toHaveBeenCalledOnce();
    expect(takePlanEditRequest("EXA-1", threadPlanScope("thr_a", "EXA-1"))).toBe(false);
    duplicate.unmount(); regA.unmount(); regB.unmount();
    fireEvent.click(slot.getByRole("button", { name: "Write plan" }));
    expect(a).toHaveBeenCalledOnce(); expect(b).not.toHaveBeenCalled();
    expect(takePlanEditRequest("EXA-1", threadPlanScope("thr_a", "EXA-1"))).toBe(false);
  });

  it("copies the plan link as Markdown from the icon button without opening the plan", async () => {
    const openTab = vi.fn(() => true);
    const host = openDetail(openTab);
    await host.save({ baseVersion: 0, body: BODY });
    fireEvent.click(await (await card(host.slot)).findByRole("button", { name: "Copy link" }));
    expect(openTab).not.toHaveBeenCalled();
    await waitFor(() => expect(host.slot.inspection.experimental_clipboardWrites).toEqual([{ text: "[EXA-1 plan](/plugins/work-board/work-board/task/EXA-1/plan)" }]));
  });

  it("Write plan opens the plan and asks it to start editing", async () => {
    const openTab = vi.fn(() => true);
    const host = openDetail(openTab);
    fireEvent.click(await (await card(host.slot)).findByRole("button", { name: "Write plan" }));
    expect(openTab).not.toHaveBeenCalled();
    expect(host.slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: "task/EXA-1/plan" } });
    expect(takePlanEditRequest("EXA-1")).toBe(true);
    requestPlanEdit("EXA-1");
  });

  it("offers no Write plan for an archived task", async () => {
    const host = setupPlanHost(harnesses);
    await host.harness.callRpc("updateTask", { taskId: host.task.id, status: "done" });
    await host.harness.callRpc("archiveTask", { taskId: host.task.id, archived: true });
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc: host.rpc, experimental_panel: { openTab: () => true } });
    const plan = await card(slot);
    await plan.findByText("No plan yet");
    expect(plan.queryByRole("button", { name: "Write plan" })).toBeNull();
  });

  it("shows the counts of open, draft and addressed notes next to the meta", async () => {
    const host = openDetail(() => true);
    await host.save({ baseVersion: 0, body: BODY });
    const plan = await card(host.slot);
    await plan.findByText("v1");
    expect(plan.queryByTestId("note-counts")).toBeNull();
    const owner = { kind: "person", threadId: null, name: "You" };
    const call = (method: string, input: Record<string, unknown>) => host.harness.callRpc(method as never, { taskId: host.task.id, ...input } as never) as Promise<any>;
    for (const body of ["One.", "Two.", "Three."]) await call("createPlanNote", { kind: "general", body });
    await call("sendPlanFeedback", { author: owner });
    await call("createPlanNote", { kind: "general", body: "Four." });
    await call("replyPlanNote", { number: 1, body: "Done.", addressed: true, author: { kind: "agent", threadId: "thr_example", name: "agent (thr_example)" } });
    await host.slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });
    await waitFor(() => {
      const counts = plan.getByTestId("note-counts").textContent ?? "";
      expect(counts).toMatch(/2 open/i);
      expect(counts).toMatch(/1 draft/i);
      expect(counts).toMatch(/1 addressed/i);
    });
    expect(plan.getByText("Changes requested")).toBeTruthy();
  });
});
