import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { createRecapNoteStore, sendReceiptKey } from "./recap-notes";
import type { PlanAuthor, RecapNote } from "../shared/contract";
import { orderRecapNotes } from "../shared/recap-notes";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.dispose()));
});

const agent: PlanAuthor = { kind: "agent", threadId: "thr_plan", name: "agent (thr_plan)" };
const owner: PlanAuthor = { kind: "person", threadId: null, name: "Owner" };
const RECAP = "You get one table.\n\nOut of scope: the UI.\n\nAssumption: the data is small.";

function setup() {
  const host = createFakePluginHost({
    pluginId: "work-board",
    sdk: { threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }), send: async () => undefined } },
  });
  hosts.push(host);
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  store.tasks.updateProject(project.id, { planning: "optional", strictPlanning: "on" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Planned work" });
  const db = host.bb.storage.database();
  const call = <T = Record<string, any>>(method: string, input: Record<string, unknown>) => host.harness.callRpc(method as never, input as never) as Promise<T & { ok?: boolean; error?: { code: string; message: string } }>;
  const setRecap = (body: string | null = RECAP) => call("setPlanRecap", { taskId: task.id, body, author: agent });
  const start = async () => {
    await call("saveTaskPlan", { taskId: task.id, summary: "Edit", author: agent, op: "replace", baseVersion: 0, body: "# Plan\n\nSteps." });
    await setRecap();
  };
  const note = async (input: Record<string, unknown> = {}) =>
    (await call<{ note: RecapNote }>("createRecapNote", { taskId: task.id, kind: "comment", exact: "one table", prefix: "You get ", suffix: ".\n\nOut", revision: 1, body: "Why one?", ...input })).note;
  const list = () => call<{ notes: RecapNote[]; token: string; revision: number }>("listRecapNotes", { taskId: task.id });
  const states = async () => (await list()).notes.map((entry) => `R${entry.number}:${entry.state}`);
  const notes = createRecapNoteStore(db, store.tasks);
  const systemComments = () => store.tasks.listComments(task.id).filter((entry) => entry.kind === "system").map((entry) => entry.body);
  /** What the owner's «Нужны правки» does with the notes, inside one transaction. */
  const send = (revision: number, token: string, ids: string[], comment: string | null = null) =>
    db.transaction(() => {
      const key = sendReceiptKey({ pair: [revision, null], token, ids, comment });
      const replay = notes.findReceipt(task.id, key);
      if (replay) return { replay, sent: null as RecapNote[] | null };
      const sent = notes.commitSend(task.id, { revision, token, ids });
      notes.saveReceipt(task.id, key, JSON.stringify({ ids }));
      return { replay: null, sent };
    })();
  return { ...host, store, task, call, start, note, list, states, notes, send, systemComments, setRecap, db };
}

describe("recap notes", () => {
  it("numbers per card, apart from plan notes, and records the revision", async () => {
    const { start, note, call, task } = setup();
    expect(await call("createRecapNote", { taskId: task.id, kind: "comment", exact: "x", revision: 1, body: "x" })).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    await start();
    const plan = await call("createPlanNote", { taskId: task.id, kind: "general", body: "Plan note." });
    expect(plan.ok).toBe(true);
    const first = await note();
    const remove = await note({ kind: "remove", exact: "the UI", prefix: "Out of scope: ", suffix: ".", body: "" });
    expect([first.number, remove.number]).toEqual([1, 2]);
    expect(first).toMatchObject({ state: "draft", madeOnRevision: 1, authorName: "You", kind: "comment", exact: "one table", sentInRevision: null, reply: null });
    expect(remove).toMatchObject({ kind: "remove", body: "" });
  });

  it("refuses unusable notes", async () => {
    const { start, call, task, store, setRecap } = setup();
    await start();
    const refused = (input: Record<string, unknown>) => call("createRecapNote", { taskId: task.id, revision: 1, ...input });
    expect(await refused({ kind: "comment", exact: "one table", body: "  " })).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await refused({ kind: "remove", exact: "  ", body: "" })).toMatchObject({ ok: false });
    await expect(refused({ kind: "general", exact: "one table", body: "x" })).rejects.toThrow(/validation/);
    expect(await refused({ kind: "comment", exact: "one table", body: `leak ghp_${"a".repeat(36)}` })).toMatchObject({ ok: false, error: { code: "secret_detected" } });
    expect(await refused({ kind: "comment", exact: `ghp_${"a".repeat(36)}`, body: "x" })).toMatchObject({ ok: false, error: { code: "secret_detected" } });
    expect(await refused({ kind: "comment", exact: "one table", suffix: `ghp_${"a".repeat(36)}`, body: "x" })).toMatchObject({ ok: false, error: { code: "secret_detected" } });
    // A revision that is no longer current, or a cleared Recap, is stale.
    expect(await refused({ kind: "comment", exact: "one table", body: "x", revision: 2 })).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    await setRecap("Changed text.");
    expect(await refused({ kind: "comment", exact: "one table", body: "x" })).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    await setRecap(null);
    expect(await refused({ kind: "comment", exact: "one table", body: "x", revision: 3 })).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    await setRecap();
    expect(await refused({ kind: "comment", exact: "one table", body: "x", revision: 4 })).toMatchObject({ ok: true });
    store.tasks.updateTask(task.id, { status: "done" });
    store.tasks.setTaskArchived(task.id, true);
    expect(await refused({ kind: "comment", exact: "one table", body: "x", revision: 4 })).toMatchObject({ ok: false, error: { code: "plan_archived" } });
  });

  it("places a new note on the whole Overview: stores its own quote and context, refuses a missing or ambiguous quote, keeps a lost one listed", async () => {
    const { start, call, task, setRecap, list, notes } = setup();
    await start();
    await setRecap("Alpha beta.\n\nSecond block says beta.\n\nThird.");
    const make = (input: Record<string, unknown>) => call("createRecapNote", { taskId: task.id, kind: "comment", revision: 2, body: "x", ...input });
    expect(await make({ exact: "beta" })).toMatchObject({ ok: false, error: { code: "plan_invalid", message: expect.stringMatching(/more than once/) } });
    expect(await make({ exact: "beta", prefix: "elsewhere ", suffix: " today" })).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await make({ exact: "gamma" })).toMatchObject({ ok: false, error: { code: "plan_invalid", message: expect.stringMatching(/not in the current Overview/) } });
    // The client's context is only used to tell occurrences apart; what is kept is the Recap's own.
    const made = await make({ exact: "beta", prefix: "Alpha ", suffix: "." });
    expect(made).toMatchObject({ ok: true, note: { exact: "beta", prefix: "Alpha ", suffix: expect.stringMatching(/^\.\s*Second block/) } });
    const unique = await make({ exact: "Third", prefix: "unrelated words that are not there", suffix: "" });
    expect(unique).toMatchObject({ ok: true, note: { prefix: expect.stringContaining("beta") } });
    // The Recap is rewritten so the quote repeats: the stored note stays, listed and counted, and reads as unplaced.
    await setRecap("Beta here. Beta there.");
    const after = await list();
    expect(after.notes.map((note) => note.exact)).toEqual(["beta", "Third"]);
    expect(orderRecapNotes(after.notes, "Beta here. Beta there.").map(({ placement }) => placement)).toEqual(["unanchored", "unanchored"]);
    expect(notes.list(task.id).notes).toHaveLength(2);
  });

  it("refuses notes where strict planning is off", async () => {
    const { start, call, task, store } = setup();
    await start();
    store.tasks.updateProject(task.projectId, { strictPlanning: "off" });
    expect(await call("createRecapNote", { taskId: task.id, kind: "comment", exact: "one table", revision: 1, body: "x" })).toMatchObject({ ok: false, error: { code: "plan_state" } });
  });

  it("edits and deletes drafts only; walks draft → sent → addressed → resolved and back to draft", async () => {
    const { start, note, call, states, list, send, systemComments } = setup();
    await start();
    const a = await note();
    const b = await note({ kind: "remove", exact: "the UI", prefix: "", suffix: "", body: "" });
    expect(await call("updateRecapNote", { noteId: a.id, body: "  " })).toMatchObject({ ok: false });
    expect(await call("updateRecapNote", { noteId: b.id, body: "" })).toMatchObject({ ok: true });
    expect((await call<{ note: RecapNote }>("updateRecapNote", { noteId: a.id, body: "Better." })).note.body).toBe("Better.");
    const { token } = await list();
    send(1, token, [a.id, b.id]);
    expect(await states()).toEqual(["R1:sent", "R2:sent"]);
    expect(await call("updateRecapNote", { noteId: a.id, body: "Late." })).toMatchObject({ ok: false, error: { code: "plan_state" } });
    expect(await call("deleteRecapNote", { noteId: a.id })).toMatchObject({ ok: false, error: { code: "plan_state" } });
    expect(await call("setRecapNoteState", { noteId: a.id, state: "draft" })).toMatchObject({ ok: false, error: { code: "plan_state", message: expect.stringContaining("waiting") } });
    await call("setPlanRecap", { taskId: a.taskId, body: "Revised text.", author: agent });
    const answered = await call<{ note: RecapNote }>("replyRecapNote", { taskId: a.taskId, number: 1, body: "Done.", addressed: true, author: agent });
    expect(answered.note).toMatchObject({ state: "addressed", reply: "Done.", replyBy: agent.name, addressedInRevision: 2, sentInRevision: 1, madeOnRevision: 1 });
    expect((await call<{ note: RecapNote }>("replyRecapNote", { taskId: a.taskId, number: 2, body: "Looking.", addressed: false, author: agent })).note).toMatchObject({ state: "sent", addressedInRevision: null });
    expect(await call("setRecapNoteState", { noteId: a.id, state: "resolved" })).toMatchObject({ ok: true, note: { state: "resolved" } });
    const reopened = await call<{ note: RecapNote }>("setRecapNoteState", { noteId: a.id, state: "draft" });
    expect(reopened.note).toMatchObject({ state: "draft", number: 1, exact: "one table", madeOnRevision: 1, sentInRevision: null, sentAt: null, addressedInRevision: null, reply: "Done." });
    expect(systemComments().some((text) => text.includes("R1 reopened as a draft (it was sent on r1)"))).toBe(true);
    // A draft that was never sent cannot be resolved.
    expect(await call("setRecapNoteState", { noteId: a.id, state: "resolved" })).toMatchObject({ ok: false, error: { code: "plan_state" } });
    expect(await call("deleteRecapNote", { noteId: a.id })).toMatchObject({ ok: true });
  });

  it("lets only a session reply, and only to sent or answered notes", async () => {
    const { start, note, call, list, send, task } = setup();
    await start();
    const a = await note();
    const reply = (input: Record<string, unknown> = {}) => call("replyRecapNote", { taskId: task.id, number: 1, body: "Answer.", addressed: true, author: agent, ...input });
    expect(await reply()).toMatchObject({ ok: false, error: { code: "plan_state", message: expect.stringContaining("not been sent") } });
    send(1, (await list()).token, [a.id]);
    expect(await reply({ author: owner })).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await reply({ body: " " })).toMatchObject({ ok: false });
    expect(await reply({ body: `x ghp_${"a".repeat(36)}` })).toMatchObject({ ok: false, error: { code: "secret_detected" } });
    expect(await reply({ number: 9 })).toMatchObject({ ok: false, error: { message: expect.stringContaining("R1") } });
    expect(await reply()).toMatchObject({ ok: true });
    await call("setRecapNoteState", { noteId: a.id, state: "resolved" });
    expect(await reply()).toMatchObject({ ok: false, error: { code: "plan_state", message: expect.stringContaining("resolved") } });
  });

  it("blocks Approve while a draft exists, on every revision, and again after a reopen", async () => {
    const { start, note, call, task, list, send } = setup();
    await start();
    const ack = (revision: number) => call("acknowledgePlanRecap", { taskId: task.id, revision, author: owner });
    const a = await note();
    expect(await ack(1)).toMatchObject({ ok: false, error: { code: "plan_state", message: expect.stringContaining("1 Overview note draft") } });
    // A draft made on an earlier revision, now Unanchored, still blocks.
    await call("setPlanRecap", { taskId: task.id, body: "Something else entirely.", author: agent });
    expect(await ack(2)).toMatchObject({ ok: false, error: { code: "plan_state" } });
    send(2, (await list()).token, [a.id]);
    expect(await ack(2)).toMatchObject({ ok: true });
    // A repeat after a new draft is refused too.
    await call("setRecapNoteState", { noteId: a.id, state: "resolved" });
    const again = await call<{ note: RecapNote }>("setRecapNoteState", { noteId: a.id, state: "draft" });
    expect(again.note.state).toBe("draft");
    expect(await ack(2)).toMatchObject({ ok: false, error: { code: "plan_state" } });
    await call("deleteRecapNote", { noteId: a.id });
    expect(await ack(2)).toMatchObject({ ok: true });
  });

  it("sends exactly the live drafts, in the given order, and refuses a mismatch with every draft kept", async () => {
    const { start, note, list, send, states, call } = setup();
    await start();
    const a = await note();
    const b = await note({ exact: "the UI", prefix: "", suffix: "", body: "UI?" });
    const c = await note({ exact: "data is small", prefix: "", suffix: "", body: "Small?" });
    const { token } = await list();
    const kept = ["R1:draft", "R2:draft", "R3:draft"];
    expect(() => send(1, token, [a.id, b.id])).toThrow(/Refresh/);
    expect(() => send(1, token, [a.id, b.id, b.id])).toThrow(/Refresh/);
    expect(() => send(1, token, [a.id, b.id, "missing"])).toThrow(/Refresh/);
    expect(() => send(1, "stale", [a.id, b.id, c.id])).toThrow(/Refresh/);
    expect(await states()).toEqual(kept);
    // An edit from another view changes the token.
    await call("updateRecapNote", { noteId: c.id, body: "Edited elsewhere." });
    expect(() => send(1, token, [a.id, b.id, c.id])).toThrow(/Refresh/);
    const fresh = (await list()).token;
    const { sent } = send(1, fresh, [c.id, a.id, b.id]);
    expect(sent!.map((entry) => `R${entry.number}:${entry.body}`)).toEqual(["R3:Edited elsewhere.", "R1:Why one?", "R2:UI?"]);
    expect(sent!.every((entry) => entry.state === "sent" && entry.sentInRevision === 1)).toBe(true);
    expect(await states()).toEqual(["R1:sent", "R2:sent", "R3:sent"]);
    // Partly sent input is a mismatch, not a second send.
    expect(() => send(1, fresh, [a.id, b.id])).toThrow(/Refresh/);
    // The revision sent on must be the current one.
    const late = await note({ exact: "data is small", prefix: "", suffix: "", body: "Another." });
    const lateToken = (await list()).token;
    await call("setPlanRecap", { taskId: late.taskId, body: "New text.", author: agent });
    expect(() => send(1, lateToken, [late.id])).toThrow(/Read it again/);
  });

  it("answers an identical send from its receipt before looking at the live drafts", async () => {
    const { start, note, list, send, notes, task, states } = setup();
    await start();
    const a = await note();
    const { token } = await list();
    expect(send(1, token, [a.id], "Also: shorten it.").sent).toHaveLength(1);
    const key = sendReceiptKey({ pair: [1, null], token, ids: [a.id], comment: "Also: shorten it." });
    expect(notes.findReceipt(task.id, key)).toEqual({ outcome: JSON.stringify({ ids: [a.id] }), delivery: "pending" });
    notes.setReceiptDelivery(task.id, key, "failed");
    const again = send(1, token, [a.id], "  Also: shorten it.  ");
    expect(again.sent).toBeNull();
    expect(again.replay).toMatchObject({ delivery: "failed" });
    expect(await states()).toEqual(["R1:sent"]);
    // Notes alone (no comment) are keyed apart from the same notes with a comment.
    const b = await note({ exact: "the UI", prefix: "", suffix: "", body: "UI?" });
    const next = (await list()).token;
    expect(send(1, next, [b.id]).sent).toHaveLength(1);
    expect(send(1, next, [b.id]).sent).toBeNull();
  });

  it("keeps receipts out of export and drops them with replaced notes", async () => {
    const { start, note, list, send, notes, task } = setup();
    await start();
    const a = await note();
    const { token } = await list();
    send(1, token, [a.id]);
    const key = sendReceiptKey({ pair: [1, null], token, ids: [a.id], comment: "" });
    expect(notes.findReceipt(task.id, key)).not.toBeNull();
    const captured = notes.capture(task.id);
    expect(JSON.stringify(captured)).not.toContain("receipt");
    notes.restore(task.id, captured, 1);
    expect(notes.findReceipt(task.id, key)).toBeNull();
  });

  it("validates records on restore", async () => {
    const { start, note, notes, task, list, send } = setup();
    await start();
    const a = await note();
    send(1, (await list()).token, [a.id]);
    const [good] = notes.capture(task.id);
    const bad = (patch: Record<string, unknown>) => () => notes.restore(task.id, [{ ...good!, ...patch }], 1);
    expect(bad({ madeOnRevision: 2 })).toThrow(/Import conflict/);
    expect(bad({ state: "draft" })).toThrow(/draft/);
    expect(bad({ state: "addressed", addressedInRevision: 1 })).toThrow(/Import conflict/);
    expect(bad({ sentInRevision: null })).toThrow(/Import conflict/);
    expect(bad({ exact: " " })).toThrow(/quote/);
    expect(bad({ kind: "comment", body: "" })).toThrow(/needs text/);
    expect(() => notes.restore(task.id, [good!, { ...good!, id: "other" }], 1)).toThrow(/appears twice/);
    expect(() => notes.restore(task.id, [good!], 1)).not.toThrow();
    // A failed restore leaves the notes as they were.
    expect(notes.capture(task.id)).toHaveLength(1);
  });
});
