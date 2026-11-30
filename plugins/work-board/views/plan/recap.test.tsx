// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createPlanStore } from "../../plans/store";
import { setupPlanHost } from "./test-setup";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

const BODY = "# Plan\n\n## Recap\nYou get one table. Out of scope: the UI.\n\n## Steps\n- one\n";

async function strictHost(options: { strict?: boolean } = {}) {
  const host = setupPlanHost(harnesses);
  if (options.strict !== false) host.store.tasks.updateProject(host.project.id, { strictPlanning: "on" });
  await host.save({ baseVersion: 0, body: BODY, summary: "Plan" });
  return host;
}
const card = (host: Awaited<ReturnType<typeof strictHost>>) => renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc: host.rpc, experimental_panel: { openTab: () => true } });
const tab = (host: Awaited<ReturnType<typeof strictHost>>) => renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1/plan" }, { rpc: host.rpc });
const block = async (slot: ReturnType<typeof card>) => within(await slot.findByTestId("recap-block"));

describe("Recap block", () => {
  it("shows the recap in a highlighted block with its state and a Confirm recap button, in the Plan card and in the Plan tab", async () => {
    const host = await strictHost();
    for (const open of [card, tab]) {
      const slot = open(host);
      const recap = await block(slot);
      await recap.findByText("You get one table. Out of scope: the UI.");
      expect(recap.getByTestId("recap-state").textContent).toBe("Not confirmed");
      expect(recap.getByRole("button", { name: "Confirm recap" })).toHaveProperty("disabled", false);
      cleanup();
    }
  });

  it("sits inside the Plan card, below the reviewer line", async () => {
    const host = await strictHost();
    const slot = card(host);
    const recap = await slot.findByTestId("recap-block");
    const reviewer = await slot.findByTestId("plan-reviewer");
    expect(reviewer.parentElement!.contains(recap)).toBe(true);
    expect(reviewer.compareDocumentPosition(recap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("confirms from the card, tells the requester, and both places then show Confirmed by the owner", async () => {
    const host = await strictHost();
    createPlanStore(host.db, host.store.tasks).requestRecap(host.task.id, null);
    const slot = card(host);
    const recap = await block(slot);
    await recap.findByText("The agent is waiting for you: confirm the recap.");
    fireEvent.click(recap.getByRole("button", { name: "Confirm recap" }));
    await waitFor(() => expect(createPlanStore(host.db, host.store.tasks).head(host.task.id)!.recap!.confirmed).toBe(true));
    await slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });
    await waitFor(() => expect(recap.getByTestId("recap-state").textContent).toMatch(/^You · /));
    // Confirmed folds to one line with a badge in place of the button; a click opens it again and another closes it.
    expect(recap.getByTestId("recap-badge").textContent).toBe("Confirmed");
    expect(recap.queryByRole("button", { name: "Confirm recap" })).toBeNull();
    const body = recap.getByTestId("recap-body");
    expect(body.getAttribute("aria-hidden")).toBe("true");
    expect(body.style.gridTemplateRows).toBe("0fr");
    const line = recap.getByRole("button", { expanded: false });
    fireEvent.click(line);
    // The height animates from 0fr to 1fr, and not under reduced motion.
    expect(body.getAttribute("aria-hidden")).toBe("false");
    expect(body.style.gridTemplateRows).toBe("1fr");
    expect(body.className).toContain("transition-[grid-template-rows]");
    expect(body.className).toContain("motion-reduce:transition-none");
    expect(body.textContent).toContain("You get one table. Out of scope: the UI.");
    expect(line.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(line);
    expect(body.getAttribute("aria-hidden")).toBe("true");
    expect(recap.queryByText(/waiting for you/)).toBeNull();
    cleanup();
    const other = tab(host);
    expect((await block(other)).getByTestId("recap-state").textContent).toMatch(/^You · /);
  });

  it("says Changed since the confirmation when the recap text changes, and keeps the confirmation through another section's edit", async () => {
    const host = await strictHost();
    expect(await host.harness.callRpc("confirmPlanRecap", { taskId: host.task.id, version: 1, author: { kind: "person", threadId: null, name: "You" } })).toMatchObject({ ok: true });
    await host.save({ baseVersion: 1, body: BODY.replace("- one", "- one\n- two"), summary: "Steps" });
    const slot = card(host);
    expect((await block(slot)).getByTestId("recap-state").textContent).toMatch(/^You · /);
    await host.save({ baseVersion: 2, body: BODY.replace("one table", "two tables"), summary: "Recap" });
    await host.harness.callRpc("listTaskPlanVersions", { taskId: host.task.id });
    await slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });
    await waitFor(async () => expect((await block(slot)).getByTestId("recap-state").textContent).toBe("Changed since the confirmation"));
    expect((await block(slot)).getByRole("button", { name: "Confirm recap" })).toHaveProperty("disabled", false);
  });

  it("shows an error when the confirmation is refused", async () => {
    const host = await strictHost();
    const slot = card(host);
    const recap = await block(slot);
    // The button is live only once the recap text it confirms is on screen.
    await recap.findByText("You get one table. Out of scope: the UI.");
    await waitFor(() => expect(recap.getByRole("button", { name: "Confirm recap" })).toHaveProperty("disabled", false));
    // A newer version appears before the owner clicks: the call names the version it showed, and is refused.
    await host.save({ baseVersion: 1, body: BODY.replace("- one", "- one\n- two"), summary: "Steps" });
    fireEvent.click(recap.getByRole("button", { name: "Confirm recap" }));
    await recap.findByRole("alert");
    expect(recap.getByRole("alert").textContent).toContain("The plan changed");
  });

  it("keeps Confirm recap disabled until the body of the current version has loaded, and when its load fails", async () => {
    const host = await strictHost();
    // The Plan card reads the body separately from the head: hold that read back.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = { ...host.rpc, getTaskPlan: async (input: unknown) => { await gate; return host.rpc.getTaskPlan!(input); } };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc: slow, experimental_panel: { openTab: () => true } });
    const recap = await block(slot);
    expect(recap.getByRole("button", { name: "Confirm recap" })).toHaveProperty("disabled", true);
    expect(recap.queryByText("You get one table. Out of scope: the UI.")).toBeNull();
    release();
    await recap.findByText("You get one table. Out of scope: the UI.");
    await waitFor(() => expect(recap.getByRole("button", { name: "Confirm recap" })).toHaveProperty("disabled", false));
    cleanup();
    // A failed load leaves nothing shown and nothing to confirm.
    const broken = await strictHost();
    const failing = { ...broken.rpc, getTaskPlan: async () => { throw new Error("Could not read the plan"); } };
    const other = renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc: failing, experimental_panel: { openTab: () => true } });
    const unread = await block(other);
    await waitFor(() => expect(other.getByRole("region", { name: "Plan" }).textContent).toContain("v1"));
    expect(unread.getByRole("button", { name: "Confirm recap" })).toHaveProperty("disabled", true);
  });

  it("is absent with strict planning off and for a plan with no Recap section", async () => {
    const off = await strictHost({ strict: false });
    const slot = card(off);
    await slot.findByRole("region", { name: "Plan" });
    await waitFor(() => expect(slot.getByRole("region", { name: "Plan" }).textContent).toContain("v1"));
    expect(slot.queryByTestId("recap-block")).toBeNull();
    cleanup();
    const bare = setupPlanHost(harnesses);
    bare.store.tasks.updateProject(bare.project.id, { strictPlanning: "on" });
    await bare.save({ baseVersion: 0, body: "# Plan\n\n## Steps\n- one\n", summary: "Plan" });
    const other = card(bare);
    await waitFor(() => expect(other.getByRole("region", { name: "Plan" }).textContent).toContain("v1"));
    expect(other.queryByTestId("recap-block")).toBeNull();
  });
});
