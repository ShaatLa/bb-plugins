// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createPlanStore } from "../../plans/store";
import { AGENT, setupPlanHost } from "./test-setup";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

const BODY = "# Plan\n\n## Steps\n- one\n";
const RECAP = "You get one table. Out of scope: the UI.";

/** A strict project whose plan has a Recap, set the way the lead sets it. */
async function strictHost(options: { strict?: boolean; recap?: string | null } = {}) {
  const host = setupPlanHost(harnesses);
  if (options.strict !== false) host.store.tasks.updateProject(host.project.id, { strictPlanning: "on" });
  await host.save({ baseVersion: 0, body: BODY, summary: "Plan" });
  const plans = createPlanStore(host.db, host.store.tasks);
  if (options.recap !== null) plans.setRecap(host.task.id, options.recap ?? RECAP, AGENT);
  return { ...host, plans };
}
type Host = Awaited<ReturnType<typeof strictHost>>;
const card = (host: Host, rpc: Host["rpc"] = host.rpc) => renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc, experimental_panel: { openTab: () => true } });
const tab = (host: Host) => renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1/plan" }, { rpc: host.rpc });
const block = async (slot: ReturnType<typeof card>) => within(await slot.findByTestId("recap-block"));
const refresh = (slot: ReturnType<typeof card>, host: Host) => slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });

describe("Recap block", () => {
  it("shows the Recap in a highlighted block with its state and an Acknowledge button, in the Plan card and in the Plan tab", async () => {
    const host = await strictHost();
    for (const open of [card, tab]) {
      const slot = open(host);
      const recap = await block(slot);
      await recap.findByText(RECAP);
      expect(recap.getByTestId("recap-state").textContent).toBe("Not read yet");
      expect(recap.getByRole("button", { name: "Acknowledge" })).toHaveProperty("disabled", false);
      expect(recap.queryByTestId("recap-badge")).toBeNull();
      expect(recap.queryByText(/For your information/)).toBeNull();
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

  it("acknowledges from the card, then both places show it read and folded behind an Acknowledged badge", async () => {
    const host = await strictHost();
    const slot = card(host);
    const recap = await block(slot);
    fireEvent.click(recap.getByRole("button", { name: "Acknowledge" }));
    await waitFor(() => expect(host.plans.head(host.task.id)!.recap!.acknowledged).toBe(true));
    await refresh(slot, host);
    await waitFor(() => expect(recap.getByTestId("recap-state").textContent).toMatch(/^Read by You · /));
    // An acknowledged Recap folds to one line with a badge in place of the button; a click opens it again and another closes it.
    expect(recap.getByTestId("recap-badge").textContent).toBe("Acknowledged");
    expect(recap.queryByRole("button", { name: "Acknowledge" })).toBeNull();
    const body = recap.getByTestId("recap-body");
    expect(body.getAttribute("aria-hidden")).toBe("true");
    expect(body.hasAttribute("inert")).toBe(true);
    expect(body.style.gridTemplateRows).toBe("0fr");
    const line = recap.getByRole("button", { expanded: false });
    fireEvent.click(line);
    // The height animates from 0fr to 1fr, and not under reduced motion.
    expect(body.getAttribute("aria-hidden")).toBe("false");
    expect(body.hasAttribute("inert")).toBe(false);
    expect(body.style.gridTemplateRows).toBe("1fr");
    expect(body.className).toContain("transition-[grid-template-rows]");
    expect(body.className).toContain("motion-reduce:transition-none");
    expect(body.textContent).toContain(RECAP);
    expect(line.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(line);
    expect(body.getAttribute("aria-hidden")).toBe("true");
    cleanup();
    const other = tab(host);
    expect((await block(other)).getByTestId("recap-state").textContent).toMatch(/^Read by You · /);
    expect((await block(other)).getByTestId("recap-badge").textContent).toBe("Acknowledged");
  });

  it("says Changed since you read it when the Recap is set again, and stays open with the button", async () => {
    const host = await strictHost();
    expect(host.plans.acknowledgeRecap(host.task.id, 1, { kind: "person", threadId: null, name: "You" })).toMatchObject({ changed: true });
    const slot = card(host);
    expect((await block(slot)).getByTestId("recap-badge").textContent).toBe("Acknowledged");
    // A plan edit alone changes nothing about the acknowledgement.
    await host.save({ baseVersion: 1, body: `${BODY}- two\n`, summary: "Steps" });
    await refresh(slot, host);
    await waitFor(async () => expect((await block(slot)).getByTestId("recap-state").textContent).toMatch(/^Read by You · /));
    host.plans.setRecap(host.task.id, "You get two tables.", AGENT);
    await refresh(slot, host);
    await waitFor(async () => expect((await block(slot)).getByTestId("recap-state").textContent).toBe("Changed since you read it"));
    const recap = await block(slot);
    await recap.findByText("You get two tables.");
    expect(recap.queryByTestId("recap-badge")).toBeNull();
    expect(recap.getByRole("button", { name: "Acknowledge" })).toHaveProperty("disabled", false);
  });

  it.each([["card", card], ["tab", tab]] as const)("reloads the head in the %s when the acknowledgement is refused because the Recap changed after it was loaded, and the retry succeeds", async (_name, open) => {
    const host = await strictHost();
    const slot = open(host);
    const recap = await block(slot);
    await recap.findByText(RECAP);
    // A new revision appears before the owner clicks: the call names the revision it showed, and is refused.
    host.plans.setRecap(host.task.id, "You get two tables.", AGENT);
    fireEvent.click(recap.getByRole("button", { name: "Acknowledge" }));
    // The stale click reloads the head: the new revision and its text show, with a short note, and no error stays.
    await recap.findByText("You get two tables.");
    await recap.findByText("The Recap changed; showing revision r2");
    expect(recap.queryByRole("alert")).toBeNull();
    expect(recap.queryByText(RECAP)).toBeNull();
    expect(host.plans.head(host.task.id)!.recap!.acknowledged).toBe(false);
    // The retry names r2 and succeeds.
    fireEvent.click(recap.getByRole("button", { name: "Acknowledge" }));
    await waitFor(() => expect(host.plans.head(host.task.id)!.recap).toMatchObject({ acknowledged: true, revision: 2 }));
    await refresh(slot, host);
    await waitFor(() => expect(recap.getByTestId("recap-badge").textContent).toBe("Acknowledged"));
  });

  it("offers no block, and so no Acknowledge button, until the head with the Recap text has loaded", async () => {
    const host = await strictHost();
    // The Plan card reads the head and the Recap together: hold that read back.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = { ...host.rpc, listTaskPlanVersions: async (input: unknown) => { await gate; return host.rpc.listTaskPlanVersions!(input); } };
    const slot = card(host, slow);
    await slot.findByRole("region", { name: "Plan" });
    expect(slot.queryByTestId("recap-block")).toBeNull();
    expect(slot.queryByRole("button", { name: "Acknowledge" })).toBeNull();
    release();
    const recap = await block(slot);
    await recap.findByText(RECAP);
    expect(recap.getByRole("button", { name: "Acknowledge" })).toHaveProperty("disabled", false);
  });

  it("is absent with strict planning off, for a plan with no Recap and after the Recap was cleared", async () => {
    const off = await strictHost({ strict: false });
    const slot = card(off);
    await slot.findByRole("region", { name: "Plan" });
    await waitFor(() => expect(slot.getByRole("region", { name: "Plan" }).textContent).toContain("v1"));
    expect(slot.queryByTestId("recap-block")).toBeNull();
    cleanup();
    const bare = await strictHost({ recap: null });
    const other = card(bare);
    await waitFor(() => expect(other.getByRole("region", { name: "Plan" }).textContent).toContain("v1"));
    expect(other.queryByTestId("recap-block")).toBeNull();
    bare.plans.setRecap(bare.task.id, RECAP, AGENT);
    await refresh(other, bare);
    await other.findByTestId("recap-block");
    bare.plans.setRecap(bare.task.id, null, AGENT);
    await refresh(other, bare);
    await waitFor(() => expect(other.queryByTestId("recap-block")).toBeNull());
  });
});
