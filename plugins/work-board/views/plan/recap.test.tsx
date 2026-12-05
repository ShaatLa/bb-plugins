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
const tab = (host: Host, rpc: Host["rpc"] = host.rpc) => renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1/plan" }, { rpc });
const block = async (slot: ReturnType<typeof card>) => within(await slot.findByTestId("recap-block"));
const refresh = (slot: ReturnType<typeof card>, host: Host) => slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });

describe("Overview block", () => {
  it("shows the Overview in a highlighted block with its state and an Approve button, in the Plan card and in the Plan tab", async () => {
    const host = await strictHost();
    for (const open of [card, tab]) {
      const slot = open(host);
      const recap = await block(slot);
      await recap.findByText(RECAP);
      expect(recap.getByRole("heading", { name: "Overview" })).toBeTruthy();
      expect(recap.getByTestId("recap-state").textContent).toBe("Not read yet");
      expect(await recap.findByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
      expect(await recap.findByRole("button", { name: "Changes needed" })).toHaveProperty("disabled", false);
      expect(recap.queryByTestId("recap-badge")).toBeNull();
      expect(recap.queryByText(/For your information/)).toBeNull();
      cleanup();
    }
  });

  it("hides Approve on both surfaces until the plan and Overview are ready", async () => {
    const host = await strictHost();
    host.store.tasks.updateProject(host.project.id, { requireRecapApproval: "on" });
    for (const open of [card, tab]) {
      host.db.prepare("UPDATE task_plans SET state='draft', approved_version=NULL, recap_refresh_required=1 WHERE task_id=?").run(host.task.id);
      const slot = open(host);
      const recap = await block(slot);
      expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
      expect(recap.getByText("Approve is available after the critic approves the current plan.")).toBeTruthy();
      expect(await recap.findByRole("button", { name: "Changes needed" })).toHaveProperty("disabled", false);

      host.db.prepare("UPDATE task_plans SET state='approved', approved_version=1 WHERE task_id=?").run(host.task.id);
      await refresh(slot, host);
      await recap.findByText("Approve is available after the lead refreshes the Overview for the scope change.");
      expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();

      const refreshed = open === card ? "Refreshed for the card." : "Refreshed for the tab.";
      host.plans.setRecap(host.task.id, refreshed, AGENT);
      await refresh(slot, host);
      await recap.findByText(refreshed);
      await waitFor(() => expect(recap.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
      cleanup();
    }
  });

  it("offers Changes needed alone when a reopened revision is already approved", async () => {
    const host = await strictHost();
    host.store.tasks.updateProject(host.project.id, { requireRecapApproval: "on" });
    host.db.prepare("UPDATE task_plans SET state='approved', approved_version=1 WHERE task_id=?").run(host.task.id);
    host.plans.acknowledgeRecap(host.task.id, 1, { kind: "person", threadId: null, name: "You" });
    const recap = await block(card(host));
    fireEvent.click(await recap.findByRole("button", { expanded: false }));
    expect(await recap.findByRole("button", { name: "Changes needed" })).toHaveProperty("disabled", false);
    expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("sits inside the Plan card, below the reviewer line", async () => {
    const host = await strictHost();
    const slot = card(host);
    const recap = await slot.findByTestId("recap-block");
    const reviewer = await slot.findByTestId("plan-reviewer");
    expect(reviewer.parentElement!.contains(recap)).toBe(true);
    expect(reviewer.compareDocumentPosition(recap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("acknowledges from the card, then both places show it read and folded behind a Read badge", async () => {
    const host = await strictHost();
    const slot = card(host);
    const recap = await block(slot);
    fireEvent.click(await recap.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(host.plans.head(host.task.id)!.recap!.acknowledged).toBe(true));
    await refresh(slot, host);
    await waitFor(() => expect(recap.getByTestId("recap-state").textContent).toMatch(/^Read by You · /));
    // An acknowledged Recap folds to one line with a badge in place of the button; a click opens it again and another closes it.
    expect(recap.getByTestId("recap-badge").textContent).toBe("Read");
    expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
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
    expect((await block(other)).getByTestId("recap-badge").textContent).toBe("Read");
  });

  it("shows that the updated Overview is awaiting review, and stays open with the button", async () => {
    const host = await strictHost();
    expect(host.plans.acknowledgeRecap(host.task.id, 1, { kind: "person", threadId: null, name: "You" })).toMatchObject({ changed: true });
    const slot = card(host);
    expect((await block(slot)).getByTestId("recap-badge").textContent).toBe("Read");
    // A plan edit alone changes nothing about the acknowledgement.
    await host.save({ baseVersion: 1, body: `${BODY}- two\n`, summary: "Steps" });
    await refresh(slot, host);
    await waitFor(async () => expect((await block(slot)).getByTestId("recap-state").textContent).toMatch(/^Read by You · /));
    host.plans.setRecap(host.task.id, "You get two tables.", AGENT);
    await refresh(slot, host);
    await waitFor(async () => expect((await block(slot)).getByTestId("recap-state").textContent).toBe("Updated after review"));
    const recap = await block(slot);
    await recap.findByText("You get two tables.");
    expect(recap.queryByTestId("recap-badge")).toBeNull();
    expect(await recap.findByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
  });

  it.each([["card", card], ["tab", tab]] as const)("reloads the head in the %s when the acknowledgement is refused because the Overview changed after it was loaded, and the retry succeeds", async (_name, open) => {
    const host = await strictHost();
    const slot = open(host);
    const recap = await block(slot);
    await recap.findByText(RECAP);
    const approve = await recap.findByRole("button", { name: "Approve" });
    // A new revision appears before the owner clicks: the call names the revision it showed, and is refused.
    host.plans.setRecap(host.task.id, "You get two tables.", AGENT);
    fireEvent.click(approve);
    // The stale click reloads the head: the new revision and its text show, with a short note, and no error stays.
    await recap.findByText("You get two tables.");
    await recap.findByText("The Overview changed; showing revision r2");
    expect(recap.queryByRole("alert")).toBeNull();
    expect(recap.queryByText(RECAP)).toBeNull();
    expect(host.plans.head(host.task.id)!.recap!.acknowledged).toBe(false);
    // The retry names r2 and succeeds.
    fireEvent.click(await recap.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(host.plans.head(host.task.id)!.recap).toMatchObject({ acknowledged: true, revision: 2 }));
    await refresh(slot, host);
    await waitFor(() => expect(recap.getByTestId("recap-badge").textContent).toBe("Read"));
  });

  it("folds after Changes needed and offers Approve again on the next revision", async () => {
    const host = await strictHost();
    const slot = card(host);
    const recap = await block(slot);
    fireEvent.click(await recap.findByRole("button", { name: "Changes needed" }));
    // Nothing can be sent without a comment.
    const send = recap.getByRole("button", { name: "Send" });
    expect(send).toHaveProperty("disabled", true);
    fireEvent.change(recap.getByRole("textbox", { name: "What has to change in the Overview" }), { target: { value: "  " } });
    expect(recap.getByRole("button", { name: "Send" })).toHaveProperty("disabled", true);
    expect(host.plans.head(host.task.id)!.recap!.changesRequested).toBeNull();
    fireEvent.change(recap.getByRole("textbox", { name: "What has to change in the Overview" }), { target: { value: "Name what is out of scope." } });
    fireEvent.click(recap.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(host.plans.head(host.task.id)!.recap!.changesRequested).toMatchObject({ revision: 1, comment: "Name what is out of scope." }));
    await refresh(slot, host);
    await waitFor(() => expect(recap.getByTestId("recap-state").textContent).toMatch(/^Changes needed/));
    expect(recap.getByTestId("recap-body").getAttribute("aria-hidden")).toBe("true");
    expect(recap.getByTestId("recap-changes").textContent).toContain("Name what is out of scope.");
    expect(host.db.prepare("SELECT body FROM comments WHERE task_id=? AND kind='user'").all(host.task.id)).toEqual([{ body: "Overview r1: changes needed\n\nName what is out of scope." }]);
    expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
    host.plans.setRecap(host.task.id, "New Overview response.", AGENT);
    await refresh(slot, host);
    await recap.findByText("New Overview response.");
    expect(recap.getByTestId("recap-body").getAttribute("aria-hidden")).toBe("false");
    expect(await recap.findByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
  });

  it("offers no block, and so no Approve button, until the head with the Overview text has loaded", async () => {
    const host = await strictHost();
    // The Plan card reads the head and the Recap together: hold that read back.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = { ...host.rpc, listTaskPlanVersions: async (input: unknown) => { await gate; return host.rpc.listTaskPlanVersions!(input); } };
    const slot = card(host, slow);
    await slot.findByRole("region", { name: "Plan" });
    expect(slot.queryByTestId("recap-block")).toBeNull();
    expect(slot.queryByRole("button", { name: "Approve" })).toBeNull();
    release();
    const recap = await block(slot);
    await recap.findByText(RECAP);
    expect(await recap.findByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
  });

  it("is absent with strict planning off, for a plan with no Overview and after the Overview was cleared", async () => {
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

describe("Overview diff", () => {
  const OWNER = { kind: "person" as const, threadId: null, name: "You" };
  const FIRST = "# Overview\n\nYou get one table.\n\nOut of scope: the UI.\n\n- a\n- b\n- c\n- d";
  const SECOND = "# Overview\n\nYou get two tables.\n\nOut of scope: the UI.\n\n- a\n- b\n- c\n- d";

  /** A Recap the owner read (r1), then rewritten twice. */
  async function changed() {
    const host = await strictHost({ recap: FIRST });
    host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
    host.plans.setRecap(host.task.id, "# Overview\n\nYou get three tables.\n\nOut of scope: the UI.\n\n- a\n- b\n- c\n- d", AGENT);
    host.plans.setRecap(host.task.id, SECOND, AGENT);
    return host;
  }

  it.each([["card", card], ["tab", tab]] as const)("shows one marked diff against the read revision in the %s, with labels not only color", async (_name, open) => {
    const host = await changed();
    const recap = await block(open(host));
    await recap.findByTestId("recap-diff");
    expect(recap.getByTestId("recap-diff-label").textContent).toBe("Compared with r1");
    const removed = recap.getByTestId("recap-removed");
    const added = recap.getByTestId("recap-added");
    expect(removed.tagName).toBe("DEL");
    expect(added.tagName).toBe("INS");
    expect(removed.textContent).toContain("Removed:");
    expect(removed.textContent).toContain("You get one table.");
    expect(added.textContent).toContain("Added:");
    expect(added.textContent).toContain("You get two tables.");
    // The r2 text in between is not shown: one diff against r1.
    expect(recap.queryByText(/three tables/)).toBeNull();
    // Unchanged stretches fold behind a button and open on demand.
    const folded = recap.getByRole("button", { name: /Show \d+ unchanged blocks/ });
    expect(folded.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(folded);
    expect(folded.textContent).toBe("Hide unchanged text");
    expect(folded.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(folded);
    expect(recap.getByRole("button", { name: /Show \d+ unchanged blocks/ }).getAttribute("aria-expanded")).toBe("false");
  });

  it.each([["the Plan card", card, 1], ["the Plan tab", tab, 2]] as const)(
    "folds short unchanged text by default on %s and keeps focus when toggled",
    async (_name, open, blocks) => {
      const context = blocks === 1 ? "Context one." : "Context one.\n\nContext two.";
      const host = await strictHost({ recap: `Old text.\n\n${context}` });
      host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
      host.plans.setRecap(host.task.id, `New text.\n\n${context}`, AGENT);
      const recap = await block(open(host));
      const label = blocks === 1 ? "Show 1 unchanged block" : "Show 2 unchanged blocks";
      const toggle = await recap.findByRole("button", { name: label });
      const contextText = recap.getByText(/Context one\./);
      expect(contextText.closest('[inert][aria-hidden="true"][data-wb-no-anchor]')).toBeTruthy();
      expect(recap.queryByTestId("recap-same")).toBeNull();
      toggle.focus();
      fireEvent.click(toggle);
      const passage = recap.getByTestId("recap-same");
      expect(passage.contains(contextText)).toBe(true);
      expect(passage.previousElementSibling).toBe(toggle);
      expect(contextText.closest('[inert], [aria-hidden="true"], [data-wb-no-anchor]')).toBeNull();
      expect(recap.getByRole("button", { name: "Hide unchanged text" })).toBe(toggle);
      expect(document.activeElement).toBe(toggle);
      fireEvent.click(toggle);
      expect(recap.queryByTestId("recap-same")).toBeNull();
      expect(contextText.closest('[inert][aria-hidden="true"][data-wb-no-anchor]')).toBeTruthy();
      expect(recap.getByRole("button", { name: label })).toBe(toggle);
      expect(document.activeElement).toBe(toggle);
    },
  );

  it("pairs five reworded paragraphs old then new", async () => {
    const old = ["The team ships the report every Monday morning after review.", "Our server stores each upload in the shared archive for thirty days.", "Nightly jobs rebuild the search index once the queue is empty.", "Support answers the most common questions within one business day.", "Owners approve every budget change before the quarter starts."];
    const current = ["Every Monday the report goes out once the team finishes review.", "Each upload stays for thirty days in the archive our server shares.", "Once the queue is empty the search index gets rebuilt by nightly jobs.", "Within one business day support replies to the questions people ask most.", "Before the quarter starts every budget change needs approval from owners."];
    const host = await strictHost({ recap: old.join("\n\n") });
    host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
    host.plans.setRecap(host.task.id, current.join("\n\n"), AGENT);
    const recap = await block(card(host));
    await recap.findByTestId("recap-diff");
    const shown = [...recap.getByTestId("recap-diff").children].map((element) => `${element.tagName}:${element.textContent}`);
    expect(shown).toHaveLength(10);
    shown.forEach((text, i) => {
      expect(text.startsWith(i % 2 ? "INS:" : "DEL:")).toBe(true);
      expect(text).toContain((i % 2 ? current : old)[i >> 1]!);
    });
    expect(recap.queryByTestId("recap-mixed")).toBeNull();
  });

  it("shows a light edit as one block with struck and underlined words", async () => {
    const text = "Nightly jobs rebuild the search index once the queue is empty.";
    const host = await strictHost({ recap: text });
    host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
    host.plans.setRecap(host.task.id, text.replace("empty", "drained"), AGENT);
    const recap = await block(card(host));
    const light = await recap.findByTestId("recap-mixed");
    expect(light.querySelector("del")!.textContent).toBe("Removed: empty");
    expect(light.querySelector("ins")!.textContent).toBe("Added: drained");
    expect(light.textContent).toBe("Nightly jobs rebuild the search index once the queue is Removed: emptyAdded: drained.");
    expect(light.querySelector("del")!.className).toContain("line-through");
    expect(light.querySelector("ins")!.className).toContain("underline");
  });

  it("renders a light edit of a heading or list item with its own element", async () => {
    const host = await strictHost({ recap: "# Overview\n\n- Check the release notes today\n\n## Release notes for week one" });
    host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
    host.plans.setRecap(host.task.id, "# Overview\n\n- Check the release notes tomorrow\n\n## Release notes for week two", AGENT);
    const recap = await block(card(host));
    const mixed = await recap.findAllByTestId("recap-mixed");
    expect(mixed.map((element) => element.firstElementChild!.tagName)).toEqual(["UL", "H2"]);
    expect(mixed[0]!.querySelector("li ins")!.textContent).toBe("Added: tomorrow");
  });

  it("numbers rewritten items of a Markdown list written with 1. each by their place in the list", async () => {
    const item = (word: string) => `1. Check the release notes ${word} before the meeting starts`;
    const host = await strictHost({ recap: ["one", "two", "three"].map(item).join("\n") });
    host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
    host.plans.setRecap(host.task.id, ["uno", "dos", "tres"].map(item).join("\n"), AGENT);
    const recap = await block(card(host));
    const lists = (await recap.findAllByTestId("recap-mixed")).map((element) => element.querySelector("ol")!);
    expect(lists.map((list) => list.start)).toEqual([1, 2, 3]);
    expect(lists.map((list) => list.querySelector("li ins")!.textContent)).toEqual(["Added: uno", "Added: dos", "Added: tres"]);
  });

  it("keeps the list number of a fragment revealed from a fold, and of an added or heavily rewritten item", async () => {
    const item = (word: string) => `1. Check the release notes ${word} before the meeting starts`;
    const host = await strictHost({ recap: [item("one"), item("two"), item("three")].join("\n") });
    host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
    host.plans.setRecap(host.task.id, [item("one"), item("twice"), item("three")].join("\n"), AGENT);
    const slot = card(host);
    const recap = await block(slot);
    await recap.findByTestId("recap-mixed");
    const toggles = recap.getAllByRole("button", { name: /Show 1 unchanged block/ });
    toggles.forEach((toggle) => fireEvent.click(toggle));
    // The test Markdown is a stub that shows the source it is given: each fragment is handed the number of its own place in the list.
    const shown = () => recap.getAllByTestId("bb-markdown").map((element) => /^\d+/.exec(element.textContent!)![0]);
    expect(shown()).toEqual(["1", "3"]);
    expect([...recap.getByTestId("recap-diff").querySelectorAll("ol")].map((list) => list.start)).toEqual([2]);
    // The same for an old/new pair and an added item.
    host.plans.setRecap(host.task.id, [item("one"), "1. Quick brown foxes jump over lazy dogs", item("three"), item("four")].join("\n"), AGENT);
    await refresh(slot, host);
    await waitFor(() => expect(recap.queryByTestId("recap-mixed")).toBeNull());
    recap.getAllByRole("button", { name: /Show \d+ unchanged blocks?/ }).forEach((toggle) => fireEvent.click(toggle));
    expect(shown()).toEqual(["1", "2", "2", "3", "4"]);
  });

  it("toggles to the full current text without changing what Approve sends", async () => {
    const host = await changed();
    const slot = card(host);
    const recap = await block(slot);
    fireEvent.click(await recap.findByRole("button", { name: "Show full text" }));
    expect(recap.queryByTestId("recap-diff")).toBeNull();
    expect(recap.getByTestId("recap-diff-label").textContent).toBe("Full text of r3");
    await recap.findByText(/You get two tables\./);
    expect(recap.queryByText(/You get one table\./)).toBeNull();
    const approve = await recap.findByRole("button", { name: "Approve" });
    // The pair the owner acts on is the one he was shown: r3 against r1.
    host.plans.setRecap(host.task.id, "A fourth text.", AGENT);
    fireEvent.click(approve);
    await recap.findByText("The Overview changed; showing revision r4");
    expect(host.plans.head(host.task.id)!.recap).toMatchObject({ acknowledged: false, baselineRevision: 1 });
    // The next view is a diff of r4 against the same r1, and approving it captures r4.
    await recap.findByTestId("recap-diff-label");
    fireEvent.click(await recap.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(host.plans.head(host.task.id)!.recap).toMatchObject({ acknowledged: true, baselineRevision: 4, baselineBody: "A fourth text." }));
  });

  it("shows plain text when the Overview was never read or its read text is not held", async () => {
    const host = await strictHost({ recap: FIRST });
    let recap = await block(card(host));
    await recap.findByText(/You get one table\./);
    expect(recap.queryByTestId("recap-diff")).toBeNull();
    cleanup();
    host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
    host.plans.setRecap(host.task.id, SECOND, AGENT);
    host.db.prepare("UPDATE task_plans SET recap_ack_body = NULL WHERE task_id = ?").run(host.task.id);
    recap = await block(card(host));
    await recap.findByText(/You get two tables\./);
    expect(recap.queryByTestId("recap-diff")).toBeNull();
    expect(recap.queryByRole("button", { name: "Show full text" })).toBeNull();
    // Acknowledging with the explicit null pair is accepted and keeps r2 as the next baseline.
    fireEvent.click(await recap.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(host.plans.head(host.task.id)!.recap).toMatchObject({ acknowledged: true, baselineRevision: 2 }));
  });

  it("explains an old pair when the current revision is unchanged but another view moved the baseline, and labels a change with no block difference", async () => {
    const host = await changed();
    const slot = card(host);
    const recap = await block(slot);
    await recap.findByTestId("recap-diff");
    const approve = await recap.findByRole("button", { name: "Approve" });
    // Another view reads r3; this one still shows r3 against r1 and clicks.
    host.plans.acknowledgeRecap(host.task.id, 3, OWNER, 1);
    fireEvent.click(approve);
    await recap.findByText("The revision you read changed (r1 before, r3 now); showing revision r3");
    expect(host.plans.head(host.task.id)!.recap).toMatchObject({ acknowledged: true, baselineRevision: 3 });
    // The explanation survives a later refresh at the same revision r3.
    await refresh(slot, host);
    await waitFor(() => expect(recap.getByTestId("recap-badge").textContent).toBe("Read"));
    expect(recap.getByText("The revision you read changed (r1 before, r3 now); showing revision r3")).toBeTruthy();
    cleanup();
    // The same text again, and a change of spacing only, are labelled instead of looking unchanged.
    const same = await strictHost({ recap: "# Overview\n\nOne." });
    same.plans.acknowledgeRecap(same.task.id, 1, OWNER);
    same.plans.setRecap(same.task.id, null, AGENT);
    same.plans.setRecap(same.task.id, "# Overview\n\nOne.", AGENT);
    expect((await block(card(same))).getByTestId("recap-diff-label").textContent).toBe("Same text as r1, which you read");
    cleanup();
    same.plans.setRecap(same.task.id, "# Overview\n\n\nOne.  ", AGENT);
    expect((await block(card(same))).getByTestId("recap-diff-label").textContent).toBe("Only spacing or line breaks changed since r1");
  });

  it("folds the unchanged stretches again when the displayed revision changes", async () => {
    const host = await changed();
    const slot = card(host);
    const recap = await block(slot);
    const folded = await recap.findByRole("button", { name: /Show \d+ unchanged blocks/ });
    fireEvent.click(folded);
    expect(folded.getAttribute("aria-expanded")).toBe("true");
    host.plans.setRecap(host.task.id, SECOND.replace("two", "four"), AGENT);
    await refresh(slot, host);
    await recap.findByText(/four tables/);
    expect(recap.queryByRole("button", { name: "Hide unchanged text" })).toBeNull();
    expect(recap.getAllByRole("button", { name: /Show \d+ unchanged blocks?/ })).toHaveLength(2);
  });

  /** Records what the Approve button sends, and passes it on. */
  const spied = (host: Host) => {
    const sent: Array<Record<string, unknown>> = [];
    const rpc = { ...host.rpc, acknowledgePlanRecap: (input: unknown) => { sent.push(input as Record<string, unknown>); return host.rpc.acknowledgePlanRecap!(input); } };
    return { sent, rpc };
  };
  const approvals = (host: Host) => host.db.prepare<[string], { body: string }>("SELECT body FROM comments WHERE task_id=? AND body LIKE 'Overview r% approved by %'").all(host.task.id);
  /** The gate is on and the critic approved the plan; the owner read r1 before the Recap was rewritten to r3. */
  async function gated() {
    const host = await changed();
    host.store.tasks.updateProject(host.project.id, { requireRecapApproval: "on" });
    host.plans.setState(host.task.id, "approved", OWNER);
    return host;
  }

  it.each([["card", card], ["tab", tab]] as const)("sends the displayed pair from the %s Approve, and an old pair is refused once another view moved the baseline", async (_name, open) => {
    const host = await gated();
    const { sent, rpc } = spied(host);
    const slot = open(host, rpc);
    const recap = await block(slot);
    await recap.findByTestId("recap-diff");
    const approve = await recap.findByRole("button", { name: "Approve" });
    // Another view approves r3 against r1 first; this one still shows the pair {3, r1}.
    host.plans.acknowledgeRecap(host.task.id, 3, OWNER, 1);
    fireEvent.click(approve);
    await recap.findByText("The revision you read changed (r1 before, r3 now); showing revision r3");
    expect(sent).toEqual([{ taskId: host.task.id, revision: 3, baselineRevision: 1, author: expect.objectContaining({ kind: "person" }) }]);
    // Refused: it recorded no second approval, and the explanation stays after the refresh.
    expect(approvals(host)).toHaveLength(1);
    expect(host.plans.head(host.task.id)!.recap).toMatchObject({ approved: true, baselineRevision: 3 });
    await refresh(slot, host);
    await waitFor(() => expect(recap.getByTestId("recap-badge").textContent).toBe("Approved"));
    expect(recap.getByText("The revision you read changed (r1 before, r3 now); showing revision r3")).toBeTruthy();
  });

  it.each([["card", card], ["tab", tab]] as const)("approves a read Overview from the %s with its own pair {r, r}, once however often it is sent", async (_name, open) => {
    const host = await strictHost({ recap: FIRST });
    host.plans.acknowledgeRecap(host.task.id, 1, OWNER);
    host.store.tasks.updateProject(host.project.id, { requireRecapApproval: "on" });
    host.plans.setState(host.task.id, "approved", OWNER);
    const { sent, rpc } = spied(host);
    const recap = await block(open(host, rpc));
    // Read but not yet approved: nothing changed since it was read, so no diff, and Approve sends the current pair.
    expect(recap.queryByTestId("recap-diff")).toBeNull();
    fireEvent.click(await recap.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(host.plans.head(host.task.id)!.recap).toMatchObject({ approved: true }));
    expect(sent).toEqual([{ taskId: host.task.id, revision: 1, baselineRevision: 1, author: expect.objectContaining({ kind: "person" }) }]);
    // The same pair again changes nothing and writes no second approval.
    expect(await host.rpc.acknowledgePlanRecap!(sent[0])).toMatchObject({ ok: true });
    expect(approvals(host)).toHaveLength(1);
  });
});
