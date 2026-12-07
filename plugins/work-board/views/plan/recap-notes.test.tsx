// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RecapNote } from "../../shared/contract";
import { createPlanStore } from "../../plans/store";
import { createRecapNoteStore } from "../../plans/recap-notes";
import { orderRecapNotes } from "../../shared/recap-notes";
import { textNodesOf } from "./anchors";
import { AGENT, setupPlanHost } from "./test-setup";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

const RECAP = "You get one table.\n\nOut of scope: the UI.\n\nAssumption: the data is small.";

async function strictHost() {
  const host = setupPlanHost(harnesses);
  host.store.tasks.updateProject(host.project.id, { strictPlanning: "on" });
  await host.save({ baseVersion: 0, body: "# Plan\n\n## Steps\n- one\n", summary: "Plan" });
  const plans = createPlanStore(host.db, host.store.tasks);
  plans.setRecap(host.task.id, RECAP, AGENT);
  const notes = createRecapNoteStore(host.db, host.store.tasks);
  return { ...host, plans, notes };
}
type Host = Awaited<ReturnType<typeof strictHost>>;
const card = (host: Host) => renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1" }, { rpc: host.rpc, experimental_panel: { openTab: () => true } });
const tab = (host: Host) => renderSlot(app.navPanels[0]!, { subPath: "task/EXA-1/plan" }, { rpc: host.rpc });
const refresh = (slot: ReturnType<typeof card>, host: Host) => slot.behavior.emitRealtime("tasks:changed", { taskId: host.task.id, projectId: host.project.id });
const recapOf = async (slot: ReturnType<typeof card>) => within(await slot.findByTestId("recap-block"));

/** Selects `text` inside the rendered Recap, as a pointer drag would. */
function select(slot: { container: HTMLElement }, text: string, testId = "recap-block") {
  const root = within(slot.container).getByTestId(testId);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const at = node.data.indexOf(text);
    if (at === -1) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + text.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => void document.dispatchEvent(new Event("selectionchange")));
    return;
  }
  throw new Error(`"${text}" is not in the Overview`);
}
/** A note whose passage is no longer on the Recap (the store refuses to create one): written as a note that was made earlier would be. */
function seedLost(host: Host, note: { exact: string; prefix?: string; suffix?: string; revision: number; body: string }) {
  const number = stored(host).reduce((max, entry) => Math.max(max, entry.number), 0) + 1;
  const now = new Date().toISOString();
  host.db
    .prepare("INSERT INTO task_recap_notes (id, task_id, number, kind, exact, prefix, suffix, made_on_revision, body, state, author_name, created_at, updated_at) VALUES (?, ?, ?, 'comment', ?, ?, ?, ?, ?, 'draft', 'You', ?, ?)")
    .run(`01HZZZZZZZZZZZZZZZZZZZZZ${String(number).padStart(2, "0")}`, host.task.id, number, note.exact, note.prefix ?? "", note.suffix ?? "", note.revision, note.body, now, now);
}
const stored = (host: Host) => host.notes.list(host.task.id).notes as RecapNote[];

describe("notes on the Overview", () => {
  for (const [name, open] of [["Plan card", card], ["Plan tab", tab]] as const) {
    it(`leaves a comment on a selection in the ${name} and hides Approve until the draft is gone`, async () => {
      const host = await strictHost();
      const slot = open(host);
      const recap = await recapOf(slot);
      await recap.findByText(/one table/);
      expect(slot.queryByRole("toolbar", { name: "Note on selection" })).toBeNull();
      select(slot, "one table");
      const toolbar = await slot.findByRole("toolbar", { name: "Note on selection" });
      fireEvent.click(within(toolbar).getByRole("button", { name: "Comment" }));
      const dialog = await slot.findByRole("dialog", { name: "Add note" });
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Note" }), { target: { value: "Why only one?" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Add note" }));
      const item = await waitFor(() => recap.getByText("Why only one?").closest("li")!);
      expect(within(item).queryByText("R1")).toBeNull();
      expect(within(item).queryByText("Draft")).toBeNull();
      expect(within(item).queryByText("You")).toBeNull();
      expect(recap.getByRole("heading", { name: "Notes · 1 draft" })).toBeTruthy();
      expect(within(item).getByText("“one table”")).toBeTruthy();
      expect(within(item).queryByText("Unanchored")).toBeNull();
      expect(stored(host)[0]).toMatchObject({ kind: "comment", exact: "one table", madeOnRevision: 1, state: "draft", body: "Why only one?" });
      // Approving is refused while a draft is unsent, in the UI and (see the store tests) in the RPC.
      expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
      expect(recap.getByRole("button", { name: "Changes needed · 1 note" })).toHaveProperty("disabled", false);
      expect(recap.getByText(/1 draft note not sent yet/).textContent).toMatch(/send it with Changes needed or delete it before approving/);
      fireEvent.click(within(item).getByRole("button", { name: "Delete note on “one table”" }));
      await waitFor(() => expect((recap.getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(false));
      expect(recap.queryByText(/draft note not sent yet/)).toBeNull();
    });
  }

  it("makes a Remove note with an optional reason", async () => {
    const host = await strictHost();
    const slot = card(host);
    await (await recapOf(slot)).findByText(/one table/);
    select(slot, "the UI");
    fireEvent.click(within(await slot.findByRole("toolbar", { name: "Note on selection" })).getByRole("button", { name: "Remove" }));
    const reasonLabel = "Reason for note on “the UI” (optional)";
    const reason = await slot.findByRole("textbox", { name: reasonLabel });
    expect(stored(host)[0]).toMatchObject({ kind: "remove", exact: "the UI", body: "" });
    fireEvent.click(within(reason.closest("li")!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(slot.queryByRole("textbox", { name: reasonLabel })).toBeNull());
  });

  it("marks a note whose quote left the Overview, or is ambiguous, Unanchored and keeps its revision", async () => {
    const host = await strictHost();
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "one table", prefix: "You get ", suffix: ".", revision: 1, body: "Present", authorName: "You" });
    seedLost(host, { exact: "gone words", revision: 1, body: "Gone" });
    const slot = card(host);
    const recap = await recapOf(slot);
    const items = async () => (await waitFor(() => { const all = recap.getAllByRole("listitem"); expect(all).toHaveLength(2); return all; })).map((item) => within(item));
    let [present, gone] = await items();
    await waitFor(() => expect(gone!.getByText("Unanchored")).toBeTruthy());
    expect(present!.queryByText("Unanchored")).toBeNull();
    // A revised Recap with the quote twice and a different surrounding: still unplaced, never guessed.
    host.plans.setRecap(host.task.id, "A one table here. Another one table there.", AGENT);
    await refresh(slot, host);
    await waitFor(() => expect(within(recap.getAllByRole("listitem")[0]!).getByText("Unanchored")).toBeTruthy());
    [present, gone] = await items();
    expect(present!.getByText("Unanchored")).toBeTruthy();
    expect(await recap.findByRole("button", { name: "Changes needed · 2 notes" })).toHaveProperty("disabled", false);
    expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(stored(host)[0]).toMatchObject({ madeOnRevision: 1, exact: "one table" });
  });

  it("keeps the toolbar away from a folded, acknowledged Overview until it is opened, and from an archived card", async () => {
    const host = await strictHost();
    host.plans.acknowledgeRecap(host.task.id, 1, { kind: "person", threadId: null, name: "You" });
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("recap-badge");
    select(slot, "one table");
    expect(slot.queryByRole("toolbar", { name: "Note on selection" })).toBeNull();
    fireEvent.click(recap.getByRole("button", { expanded: false }));
    select(slot, "one table");
    expect(await slot.findByRole("toolbar", { name: "Note on selection" })).toBeTruthy();
    cleanup();
    host.store.tasks.updateTask(host.task.id, { status: "done" });
    host.store.tasks.setTaskArchived(host.task.id, true);
    const archived = card(host);
    const block = await recapOf(archived);
    fireEvent.click(block.getByRole("button", { expanded: false }));
    select(archived, "one table");
    expect(archived.queryByRole("toolbar", { name: "Note on selection" })).toBeNull();
    expect(block.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(block.queryByRole("button", { name: "Changes needed" })).toBeNull();
  });

  it("shows sent and addressed notes with the session's reply and lets the owner reopen one as a draft", async () => {
    const host = await strictHost();
    const note = host.notes.create({ taskId: host.task.id, kind: "comment", exact: "one table", prefix: "You get ", suffix: ".", revision: 1, body: "Why one?", authorName: "You" });
    host.db.transaction(() => host.notes.commitSend(host.task.id, { revision: 1, token: host.notes.list(host.task.id).token, ids: [note.id] }))();
    host.notes.reply({ taskId: host.task.id, number: 1, body: "Shortened it.", addressed: true, author: AGENT });
    const slot = card(host);
    const recap = await recapOf(slot);
    const item = await waitFor(() => recap.getByText("Shortened it.").closest("li")!);
    expect(within(item).getByText("Addressed")).toBeTruthy();
    expect(within(item).getByText(/addressed in r1/)).toBeTruthy();
    fireEvent.click(within(item).getByRole("button", { name: "Reopen note on “one table”" }));
    await recap.findByRole("heading", { name: "Notes · 1 draft" });
    expect(stored(host)[0]).toMatchObject({ state: "draft", number: 1, madeOnRevision: 1, sentInRevision: null });
    expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(recap.getByRole("button", { name: "Changes needed · 1 note" })).toHaveProperty("disabled", false);
  });
  it("sends the drafts with Changes needed in the order shown, with or without a comment, and a repeat sends nothing more", async () => {
    const host = await strictHost();
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "the data is small", prefix: "Assumption: ", suffix: ".", revision: 1, body: "Small how?", authorName: "You" });
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "one table", prefix: "You get ", suffix: ".", revision: 1, body: "Why one?", authorName: "You" });
    const calls: Array<{ input: Record<string, unknown>; result: { sent?: { numbers: number[]; replayed: boolean; delivery: string } | null } }> = [];
    const rpc = host.rpc as unknown as Record<string, (input: Record<string, unknown>) => Promise<{ sent?: { numbers: number[]; replayed: boolean; delivery: string } | null }>>;
    const original = rpc.requestPlanRecapChanges!;
    rpc.requestPlanRecapChanges = async (input) => {
      const result = await original(input);
      calls.push({ input, result });
      return result;
    };
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByText("Small how?");
    expect(recap.getByRole("button", { name: "Changes needed · 2 notes" })).toBeTruthy();
    fireEvent.click(recap.getByRole("button", { name: "Changes needed · 2 notes" }));
    // Notes alone are enough: no comment is needed, and the box says what goes with the request.
    expect((await recap.findByTestId("recap-drafts-send")).textContent).toMatch(/2 draft notes.*sent/i);
    const send = recap.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(stored(host).map((note) => note.state)).toEqual(["sent", "sent"]));
    // R2 ("one table") comes first in the Recap, then R1: the request and response carry them in the order shown.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toMatchObject({ comment: "", notes: { ids: [stored(host)[1]!.id, stored(host)[0]!.id] } });
    expect(calls[0]!.result.sent).toMatchObject({ numbers: [2, 1], replayed: false });
    expect(stored(host)[0]).toMatchObject({ sentInRevision: 1 });
    await refresh(slot, host);
    await waitFor(() => expect(recap.queryByText(/draft notes? not sent yet/)).toBeNull());
    const folded = await recap.findByRole("button", { name: /^Overview.*Changes needed/ });
    expect(folded.getAttribute("aria-expanded")).toBe("false");
    expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
    fireEvent.click(folded);
    expect((await recap.findAllByText("Sent")).length).toBeGreaterThan(0);
    expect(recap.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
    // No drafts left: the next Changes needed is a plain comment and needs one.
    fireEvent.click(await recap.findByRole("button", { name: "Changes needed" }));
    expect(recap.queryByTestId("recap-drafts-send")).toBeNull();
    expect((recap.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(recap.getByRole("textbox", { name: "What has to change in the Overview" }), { target: { value: "And cut the UI." } });
    fireEvent.click(recap.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(host.plans.head(host.task.id)?.recap?.changesRequested?.comment).toBe("And cut the UI."));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.input.notes).toBeUndefined();
    expect(calls[1]!.result.sent).toBeNull();
  });

  it.each(["note reply", "agent card comment"])("reopens with Approve after a later %s", async (answer) => {
    const host = await strictHost();
    const note = host.notes.create({ taskId: host.task.id, kind: "comment", exact: "one table", prefix: "You get ", suffix: ".", revision: 1, body: "Why one?", authorName: "You" });
    host.db.transaction(() => host.notes.commitSend(host.task.id, { revision: 1, token: host.notes.list(host.task.id).token, ids: [note.id] }))();
    host.plans.requestRecapChanges(host.task.id, 1, "Please clarify.", { kind: "person", threadId: null, name: "You" });
    host.db.prepare("UPDATE task_plans SET recap_changes_at=? WHERE task_id=?").run("2026-01-02T00:00:00.000Z", host.task.id);
    const old = host.store.tasks.createComment({ taskId: host.task.id, kind: "agent", threadId: AGENT.threadId, authorName: AGENT.name, body: "An earlier update." });
    host.db.prepare("UPDATE comments SET created_at=? WHERE id=?").run("2026-01-01T00:00:00.000Z", old.id);
    host.store.tasks.createComment({ taskId: host.task.id, kind: "user", authorName: "You", body: "An owner comment after the request." });
    const slot = card(host);
    const recap = await recapOf(slot);
    const folded = await recap.findByRole("button", { name: /^Overview.*Changes needed/ });
    expect(folded.getAttribute("aria-expanded")).toBe("false");
    if (answer === "note reply") {
      host.notes.reply({ taskId: host.task.id, number: 1, body: "The table is enough.", addressed: false, author: AGENT });
      await refresh(slot, host);
    } else {
      host.store.tasks.createComment({ taskId: host.task.id, kind: "agent", threadId: AGENT.threadId, authorName: AGENT.name, body: "I answered the question." });
      await slot.behavior.emitRealtime("comments:changed", { taskId: host.task.id });
    }
    expect(await recap.findByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
    expect(folded.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(folded);
    await refresh(slot, host);
    expect(folded.getAttribute("aria-expanded")).toBe("false");
    expect(recap.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("shows a refused send as a message and keeps the drafts", async () => {
    const host = await strictHost();
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "one table", prefix: "You get ", suffix: ".", revision: 1, body: "Why one?", authorName: "You" });
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByText("Why one?");
    fireEvent.click(recap.getByRole("button", { name: "Changes needed · 1 note" }));
    // Another window edits the draft after this page loaded it: the token no longer matches.
    host.db.prepare("UPDATE task_recap_notes SET body = 'Edited elsewhere.', updated_at = '2030-01-01T00:00:00.000Z'").run();
    fireEvent.click(recap.getByRole("button", { name: "Send" }));
    expect((await recap.findByRole("alert")).textContent).toMatch(/changed since you loaded them/);
    expect(stored(host)[0]).toMatchObject({ state: "draft", body: "Edited elsewhere." });
  });
  describe("a send that was saved but not delivered", () => {
    /** One draft, Changes needed opened; `deliver` can change what the page is told about the queue after the real save. */
    async function sendOne(deliver?: (result: { sent?: { delivery: string } | null }) => void) {
      const host = await strictHost();
      host.notes.create({ taskId: host.task.id, kind: "comment", exact: "one table", prefix: "You get ", suffix: ".", revision: 1, body: "Why one?", authorName: "You" });
      let delivery: string | null = null;
      const rpc = host.rpc as unknown as Record<string, (input: unknown) => Promise<{ sent?: { delivery: string } | null }>>;
      const original = rpc.requestPlanRecapChanges!;
      rpc.requestPlanRecapChanges = async (input) => {
        const result = await original(input);
        delivery = result.sent?.delivery ?? null;
        deliver?.(result);
        return result;
      };
      const slot = card(host);
      const recap = await recapOf(slot);
      await recap.findByText("Why one?");
      fireEvent.click(recap.getByRole("button", { name: "Changes needed · 1 note" }));
      fireEvent.click(recap.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(stored(host)[0]).toMatchObject({ state: "sent", sentInRevision: 1 }));
      return { host, slot, recap, delivery };
    }

    it("says the changes are saved but no session was told, and keeps the notes sent without a retry", async () => {
      const { host, recap, delivery } = await sendOne();
      // The host has no lead, planner or manager session to tell.
      const status = await waitFor(() => recap.getByText(/^Changes saved, but no lead, planner or manager session is available to tell\./));
      expect(status.getAttribute("role")).toBe("status");
      expect(status.textContent).toContain("bb work-board plan recap-notes");
      expect(delivery).toBe("no_thread");
      expect(stored(host)[0]).toMatchObject({ state: "sent" });
      expect(recap.queryByRole("button", { name: /retry|resend|reopen/i })).toBeNull();
      expect(recap.queryByTestId("recap-drafts-send")).toBeNull();
    });

    for (const [delivery, expected] of [
      ["failed", /^Changes saved, but telling the session failed or was not confirmed\./],
      ["pending", /^Changes saved\. Delivery to the session is unconfirmed\.$/],
    ] as const) {
      it(`reports a ${delivery} delivery as saved but unconfirmed, never as sent`, async () => {
        const { host, recap } = await sendOne((result) => { if (result.sent) result.sent.delivery = delivery; });
        const status = await waitFor(() => recap.getByText(expected));
        expect(status.textContent).not.toMatch(/\bwas sent\b|sent to/);
        expect(stored(host)[0]).toMatchObject({ state: "sent" });
        expect(recap.queryByRole("alert")).toBeNull();
      });
    }

    it("says nothing extra when the session was told", async () => {
      const { recap } = await sendOne((result) => { if (result.sent) result.sent.delivery = "sent"; });
      await waitFor(() => expect(recap.queryByTestId("recap-drafts-send")).toBeNull());
      expect(recap.queryByText(/Changes saved/)).toBeNull();
      expect(recap.queryByText(/unconfirmed|not confirmed/)).toBeNull();
    });
  });
});

describe("notes on the Overview diff", () => {
  const OWNER = { kind: "person" as const, threadId: null, name: "You" };
  const FIRST = "You get one table.\n\nOut of scope: the UI.\n\nAssumption: the data is small.\n\nLater: more tables.\n\nRisk: none known.";
  const SECOND = FIRST.replace("one table", "two tables");

  /** A Recap the owner read (r1) and the lead rewrote once (r2): the first paragraph changed, four blocks unchanged. */
  async function changed() {
    const host = await strictHost();
    host.plans.setRecap(host.task.id, FIRST, AGENT);
    host.plans.acknowledgeRecap(host.task.id, 2, OWNER);
    host.plans.setRecap(host.task.id, SECOND, AGENT);
    return host;
  }
  const rangeFrom = (slot: { container: HTMLElement }, from: string, to: string) => {
    const root = slot.container.querySelector('[data-testid="recap-block"]')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let start: Text | null = null, end: Text | null = null;
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (!start && node.data.includes(from)) start = node;
      if (node.data.includes(to)) end = node;
    }
    const range = document.createRange();
    range.setStart(start!, start!.data.indexOf(from));
    range.setEnd(end!, end!.data.indexOf(to) + to.length);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    act(() => void document.dispatchEvent(new Event("selectionchange")));
  };

  it("selects only the current text: added and unchanged text can carry a note, removed text and a range reaching into it cannot", async () => {
    const host = await changed();
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("recap-diff");
    select(slot, "You get one table.");
    expect(slot.queryByRole("toolbar", { name: "Note on selection" })).toBeNull();
    rangeFrom(slot, "one table", "two tables");
    expect(slot.queryByRole("toolbar", { name: "Note on selection" })).toBeNull();
    select(slot, "two tables");
    fireEvent.click(within(await slot.findByRole("toolbar", { name: "Note on selection" })).getByRole("button", { name: "Comment" }));
    const dialog = await slot.findByRole("dialog", { name: "Add note" });
    expect(within(dialog).getByText("“two tables”")).toBeTruthy();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Note" }), { target: { value: "Why two?" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add note" }));
    await waitFor(() => expect(stored(host)).toHaveLength(1));
    expect(stored(host)[0]).toMatchObject({ exact: "two tables", madeOnRevision: 3, state: "draft" });
    // The controls and labels of the diff are not text either.
    select(slot, "Added:");
    expect(slot.queryByRole("toolbar", { name: "Note on selection" })).toBeNull();
    // An unchanged passage is selectable once its part is open.
    fireEvent.click(recap.getByRole("button", { name: /Show \d+ unchanged blocks/ }));
    select(slot, "none known");
    expect(await slot.findByRole("toolbar", { name: "Note on selection" })).toBeTruthy();
  });

  it("opens the unchanged part that holds a note's passage, and places the note there instead of calling it Unanchored", async () => {
    const host = await changed();
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "none known", prefix: "Risk: ", suffix: ".", revision: 3, body: "Really?", authorName: "You" });
    seedLost(host, { exact: "one table", prefix: "You get ", suffix: ".", revision: 3, body: "Removed text" });
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("recap-diff");
    // Present only in the removed text, the second note is not on the current text.
    await waitFor(() => expect(recap.queryByRole("button", { name: /Show \d+ unchanged blocks/ })).toBeNull());
    await recap.findByText(/Risk: none known/);
    const items = await waitFor(() => { const all = recap.getAllByRole("listitem"); expect(all).toHaveLength(2); return all.map((item) => within(item)); });
    expect(items[0]!.queryByText("Unanchored")).toBeNull();
    expect(items[0]!.getByText("Really?")).toBeTruthy();
    expect(items[1]!.getByText("Unanchored")).toBeTruthy();
    // The part stays open while the note is: it cannot be hidden.
    expect(recap.getAllByRole<HTMLButtonElement>("button", { name: "Hide unchanged text" }).filter((button) => button.disabled)).toHaveLength(1);
    // Resolving the note lets the part fold again.
    const resolvedId = stored(host)[0]!.id;
    host.db.prepare("UPDATE task_recap_notes SET state = 'resolved', sent_in_revision = 3, sent_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(resolvedId);
    await refresh(slot, host);
    await recap.findByRole("button", { name: /Show \d+ unchanged blocks/ });
  });

  it("judges placement on the whole Overview: a passage repeated in a collapsed unchanged part is Unanchored in the panel and for the server alike", async () => {
    const host = await strictHost();
    const first = "You get one table; see the glossary.\n\nOut of scope: the UI.\n\nAssumption: the data is small.\n\nLater: more tables.\n\nRisk: none known; see the glossary.";
    host.plans.setRecap(host.task.id, first, AGENT);
    host.plans.acknowledgeRecap(host.task.id, 2, OWNER);
    const second = first.replace("one table", "two tables");
    host.plans.setRecap(host.task.id, second, AGENT);
    // Neither note's context equals the surroundings of one of the two occurrences, except the second one's, which is the hidden one.
    seedLost(host, { exact: "see the glossary", prefix: "elsewhere ", suffix: " today", revision: 3, body: "Which one?" });
    seedLost(host, { exact: "see the glossary", prefix: "Risk: none known; ", suffix: ".", revision: 3, body: "The last one" });
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("recap-diff");
    const items = await waitFor(() => { const all = recap.getAllByRole("listitem"); expect(all).toHaveLength(2); return all.map((item) => within(item)); });
    // The visible text holds the phrase once, the whole Recap twice: the page does not decide on what it shows.
    const ordered = orderRecapNotes(stored(host), second);
    expect(ordered.map(({ note, placement }) => `R${note.number}:${placement}`)).toEqual(["R2:anchored", "R1:unanchored"]);
    expect(items[0]!.getByText("The last one")).toBeTruthy();
    expect(items[0]!.queryByText("Unanchored")).toBeNull();
    expect(items[1]!.getByText("Which one?")).toBeTruthy();
    expect(items[1]!.getByText("Unanchored")).toBeTruthy();
    // The anchored note's passage lives in the unchanged part, which is open for it; the ambiguous note paints nowhere.
    await recap.findByText(/Risk: none known; see the glossary/);
    expect(recap.getAllByRole<HTMLButtonElement>("button", { name: "Hide unchanged text" }).filter((button) => button.disabled)).toHaveLength(1);
  });

  it("refuses a selection that repeats a collapsed passage without its own context, before calling the store", async () => {
    const host = await strictHost();
    const first = "Alpha one.\n\nKeep a.\n\nKeep b.\n\nKeep c.";
    host.plans.setRecap(host.task.id, first, AGENT);
    host.plans.acknowledgeRecap(host.task.id, 2, OWNER);
    host.plans.setRecap(host.task.id, `${first}\n\nAlpha one.`, AGENT);
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("recap-diff");
    // On screen the passage is alone and its context is empty; in the whole Recap it is there twice, and nothing tells which one is meant.
    expect(recap.getByRole("button", { name: /Show \d+ unchanged blocks/ })).toBeTruthy();
    select(slot, "Alpha one", "recap-added");
    fireEvent.click(within(await slot.findByRole("toolbar", { name: "Note on selection" })).getByRole("button", { name: "Remove" }));
    expect((await slot.findByRole("alert")).textContent).toMatch(/more than once/);
    expect(stored(host)).toHaveLength(0);
  });

  it("stores a new note with the quote and context of the whole Overview, not of the page", async () => {
    const host = await strictHost();
    const first = "You get one table; see the glossary.\n\nOut of scope: the UI.\n\nAssumption: the data is small.\n\nLater: more tables.\n\nRisk: none known; see the glossary.";
    host.plans.setRecap(host.task.id, first, AGENT);
    host.plans.acknowledgeRecap(host.task.id, 2, OWNER);
    host.plans.setRecap(host.task.id, first.replace("one table", "two tables"), AGENT);
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("recap-diff");
    // Twice in the Recap, once on screen: the context of its own sentence tells it apart, and that context is what is kept.
    select(slot, "see the glossary", "recap-mixed");
    fireEvent.click(within(await slot.findByRole("toolbar", { name: "Note on selection" })).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(stored(host)).toHaveLength(1));
    expect(stored(host)[0]).toMatchObject({ exact: "see the glossary", prefix: "You get two tables; ", suffix: expect.stringMatching(/^\.\s*Out of scope: the UI/) });
    expect(orderRecapNotes(stored(host), first.replace("one table", "two tables"))[0]!.placement).toBe("anchored");
  });
});

describe("notes on a word-diffed Overview block", () => {
  const OWNER = { kind: "person" as const, threadId: null, name: "You" };
  const REST = "\n\nOut of scope: the UI.\n\nAssumption: the data is small.\n\nLater: more tables.\n\nRisk: none known.";
  const FIRST = `Nightly jobs rebuild the search index once the queue is empty.${REST}`;
  const SECOND = FIRST.replace("empty", "drained");
  const painted = new Map<string, Range[]>();
  const normal = () => [...painted].find(([name]) => name.startsWith("wb-recap-note-") && !name.startsWith("wb-recap-note-active-"))?.[1].map((range) => range.toString());

  async function changed(first = FIRST, second = SECOND) {
    painted.clear();
    vi.stubGlobal("Highlight", class { ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges; } });
    vi.stubGlobal("CSS", { highlights: { set: (name: string, value: { ranges: Range[] }) => painted.set(name, value.ranges), delete: (name: string) => painted.delete(name) } });
    const host = await strictHost();
    host.plans.setRecap(host.task.id, first, AGENT);
    host.plans.acknowledgeRecap(host.task.id, 2, OWNER);
    host.plans.setRecap(host.task.id, second, AGENT);
    return host;
  }
  const rangeFrom = (slot: { container: HTMLElement }, from: [string, number], to: [string, number]) => {
    const root = slot.container.querySelector('[data-testid="recap-block"]')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) nodes.push(node);
    const start = nodes.find((node) => node.data.includes(from[0]))!, end = nodes.find((node) => node.data.includes(to[0]))!;
    const range = document.createRange();
    range.setStart(start, start.data.indexOf(from[0]) + from[1]);
    range.setEnd(end, end.data.indexOf(to[0]) + to[1]);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    act(() => void document.dispatchEvent(new Event("selectionchange")));
  };
  const toolbar = (slot: ReturnType<typeof card>) => slot.queryByRole("toolbar", { name: "Note on selection" });

  it("quotes the current text across a deleted word, and refuses a selection that starts or ends inside it", async () => {
    const host = await changed();
    const slot = card(host);
    const recap = await recapOf(slot);
    const mixed = await recap.findByTestId("recap-mixed");
    expect(mixed.querySelector("del")!.textContent).toBe("Removed: empty");
    // Inside the deleted word, at either end.
    select(slot, "empty");
    expect(toolbar(slot)).toBeNull();
    rangeFrom(slot, ["once the queue is ", 0], ["empty", 3]);
    expect(toolbar(slot)).toBeNull();
    rangeFrom(slot, ["empty", 1], ["drained", 3]);
    expect(toolbar(slot)).toBeNull();
    // The old block's label and a rest of the page are not text either.
    rangeFrom(slot, ["once the queue is ", 0], ["Out of scope", 0]);
    expect(toolbar(slot)).toBeNull();
    // Current text on both ends, the deleted word between them.
    rangeFrom(slot, ["once the queue is ", 0], ["drained", 7]);
    fireEvent.click(within(await slot.findByRole("toolbar", { name: "Note on selection" })).getByRole("button", { name: "Comment" }));
    const dialog = await slot.findByRole("dialog", { name: "Add note" });
    expect(within(dialog).getByText("“once the queue is drained”")).toBeTruthy();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Note" }), { target: { value: "Why drained?" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add note" }));
    await waitFor(() => expect(stored(host)).toHaveLength(1));
    expect(stored(host)[0]).toMatchObject({ exact: "once the queue is drained", madeOnRevision: 3, state: "draft" });
    expect(orderRecapNotes(stored(host), SECOND)[0]!.placement).toBe("anchored");
  });

  it("quotes the current text with single spaces across a deleted word and its surrounding whitespace", async () => {
    const current = `Nightly jobs rebuild the search index once the queue is empty.${REST}`;
    const host = await changed(current.replace("the search", "the old search"), current);
    const slot = card(host);
    const recap = await recapOf(slot);
    const mixed = await recap.findByTestId("recap-mixed");
    expect(mixed.querySelector("del")!.textContent).toMatch(/old/);
    expect(textNodesOf(mixed).map((node) => node.data).join("")).toBe("Nightly jobs rebuild the search index once the queue is empty.");
    rangeFrom(slot, ["rebuild the", 8], ["search index", 12]);
    fireEvent.click(within(await slot.findByRole("toolbar", { name: "Note on selection" })).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(stored(host)).toHaveLength(1));
    expect(stored(host)[0]).toMatchObject({ exact: "the search index", kind: "remove" });
  });

  it("highlights an existing note on the current words only, around the deleted one, and again on the full text", async () => {
    const host = await changed();
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "once the queue is drained", prefix: "index ", suffix: ".", revision: 3, body: "Why?", authorName: "You" });
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("recap-mixed");
    await waitFor(() => expect(normal()).toEqual(["once the queue is ", "drained"]));
    fireEvent.click(await recap.findByRole("button", { name: "Show full text" }));
    await waitFor(() => expect(normal()).toEqual(["once the queue is drained"]));
    fireEvent.click(await recap.findByRole("button", { name: "Show comparison" }));
    await waitFor(() => expect(normal()).toEqual(["once the queue is ", "drained"]));
  });
});

describe("notes after Markdown that renders differently from its source", () => {
  const MARKDOWN = "See <https://example.com/page> and AT&amp;T and the [docs][1] today.\n\nThe final sentence here.\n\n[1]: https://example.com/ref";
  const painted = new Map<string, Range[]>();
  const stubHighlights = () => {
    painted.clear();
    vi.stubGlobal("Highlight", class { ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges; } });
    vi.stubGlobal("CSS", { highlights: { set: (name: string, value: { ranges: Range[] }) => painted.set(name, value.ranges), delete: (name: string) => painted.delete(name) } });
  };
  const normal = () => [...painted].find(([name]) => name.startsWith("wb-recap-note-") && !name.startsWith("wb-recap-note-active-"))?.[1];
  const active = () => [...painted].find(([name]) => name.startsWith("wb-recap-note-active-"))?.[1];

  async function withMarkdown() {
    const host = await strictHost();
    host.plans.setRecap(host.task.id, MARKDOWN, AGENT);
    return host;
  }

  it("still highlights and jumps to a note that follows an autolink, an entity and a reference link", async () => {
    stubHighlights();
    const host = await withMarkdown();
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "final sentence here", prefix: "The ", suffix: ".", revision: 2, body: "Which one?", authorName: "You" });
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("bb-markdown");
    await waitFor(() => expect(normal()?.map((range) => range.toString())).toEqual(["final sentence here"]));
    expect(recap.queryByTestId("recap-unpainted")).toBeNull();
    expect(recap.queryByText("Unanchored")).toBeNull();
    fireEvent.click(await recap.findByRole("button", { name: "Show quoted passage: final sentence here" }));
    await waitFor(() => expect(active()?.map((range) => range.toString())).toEqual(["final sentence here"]));
  });

  it("explains a note it cannot show a highlight for, without hiding the other highlights, and keeps it placed", async () => {
    stubHighlights();
    const host = await withMarkdown();
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "final sentence here", prefix: "The ", suffix: ".", revision: 2, body: "Fine.", authorName: "You" });
    // The autolink is no text in the text notes are placed on, but it is on the page: a passage across it has no range there.
    host.notes.create({ taskId: host.task.id, kind: "comment", exact: "See  and AT&amp;T", prefix: "", suffix: "", revision: 2, body: "Across.", authorName: "You" });
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("bb-markdown");
    await waitFor(() => expect(normal()?.map((range) => range.toString())).toEqual(["final sentence here"]));
    expect((await recap.findByTestId("recap-unpainted")).textContent).toMatch(/^One note cannot be highlighted on this page/);
    const entity = recap.getByText("Across.").closest("li")!;
    expect(within(entity).queryByText("Unanchored")).toBeNull();
  });

  it("says a selection is not in the text notes are placed on, apart from the refusal for an ambiguous one", async () => {
    const host = await withMarkdown();
    const slot = card(host);
    const recap = await recapOf(slot);
    await recap.findByTestId("bb-markdown");
    select(slot, "https://example.com/page");
    fireEvent.click(within(await slot.findByRole("toolbar", { name: "Note on selection" })).getByRole("button", { name: "Remove" }));
    expect((await slot.findByRole("alert")).textContent).toMatch(/not in the text notes are placed on/);
    expect(stored(host)).toHaveLength(0);
  });
});
