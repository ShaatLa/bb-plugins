import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerDelegation } from "../delegate";
import type { PlanAuthor, RecapNote } from "../shared/contract";
import { orderRecapNotes, RECAP_NOTICE_BODY_MAX } from "../shared/recap-notes";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.dispose()));
});

const agent: PlanAuthor = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" };
const owner: PlanAuthor = { kind: "person", threadId: null, name: "Owner" };
const GATE = { kind: "plugin", pluginId: "spawn-gate" } as const;
const RECAP = "You get one table.\n\nOut of scope: the UI.\n\nAssumption: the data is small.";

function setup(options: { failSend?: boolean } = {}) {
  const sends: { threadId: string; text: string }[] = [];
  const attempted: typeof sends = [];
  const state = { failSend: options.failSend ?? false, rejectThread: "" };
  const host = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "idle" }),
        send: async (input: any) => {
          const entry = { threadId: input.threadId, text: (input.input as { text: string }[]).map((part) => part.text).join("\n") };
          attempted.push(entry);
          if (state.rejectThread === input.threadId) throw Object.assign(new Error("Rejected by the host"), { status: 403 });
          if (state.failSend) throw new Error("send failed");
          sends.push(entry);
          return {};
        },
      },
    },
  });
  hosts.push(host);
  host.harness.sdk.stub("threads.queuedMessages.list", async () => []);
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  registerDelegation(host.bb, store);
  const db = host.bb.storage.database();
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  store.tasks.updateProject(project.id, { planning: "required", strictPlanning: "on", requireRecapApproval: "off" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Work", status: "todo" });
  const call = (method: string, input: Record<string, unknown>, caller?: { kind: "plugin"; pluginId: string }) =>
    host.harness.callRpc(method as never, input as never, caller ? ({ experimental_caller: caller } as never) : undefined) as Promise<any>;
  const comments = () => store.tasks.listComments(task.id).map((comment) => ({ kind: comment.kind, body: comment.body }));
  /** The Overview state the owner and the lead read through getTaskPlan. */
  const plan = async (taskId = task.id) => {
    const { plan: head } = (await call("getTaskPlan", { taskId })) as { plan: { recap: { changesRequested: { revision: number; comment: string } | null; baselineRevision: number | null; baselineBody: string | null; gateApprovedRevision: number | null; refreshRequired: boolean } } };
    const recap = head.recap;
    return { changesRevision: recap.changesRequested?.revision ?? null, changesComment: recap.changesRequested?.comment ?? null, ackRevision: recap.baselineRevision, ackBody: recap.baselineBody, gateApprovedRevision: recap.gateApprovedRevision, refreshRequired: recap.refreshRequired };
  };
  const listed = async () => (await call("listRecapNotes", { taskId: task.id })) as { notes: RecapNote[]; token: string; revision: number };
  const note = async (exact: string, input: Record<string, unknown> = {}) =>
    (await call("createRecapNote", { taskId: task.id, kind: "comment", exact, prefix: "", suffix: "", revision: 1, body: `About ${exact}`, authorName: "You", ...input })) as { ok: boolean; note: RecapNote };
  /** The drafts as the owner's page offers them: the token and the ids in Recap order. */
  const offered = async () => {
    const { notes, token } = await listed();
    const drafts = notes.filter((entry) => entry.state === "draft");
    return { token, ids: orderRecapNotes(drafts, RECAP).map(({ note: entry }) => entry.id) };
  };
  const send = async (input: { comment?: string; notes?: { token: string; ids: string[] } | null; baselineRevision?: number | null; revision?: number } = {}) =>
    call("requestPlanRecapChanges", {
      taskId: task.id,
      revision: input.revision ?? 1,
      comment: input.comment ?? "",
      ...(input.baselineRevision === undefined ? {} : { baselineRevision: input.baselineRevision }),
      ...(input.notes === null ? {} : { notes: input.notes ?? (await offered()) }),
      author: owner,
    });
  const attachLead = () => call("taskThreadsAttach", { taskId: task.id, threadId: "thr_lead", role: "lead" }, GATE);
  const attachPlanner = () => call("taskThreadsAttach", { taskId: task.id, threadId: "thr_planner", role: "planner" }, GATE);
  const ready = async () => {
    await call("saveTaskPlan", { taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n\nSteps.", summary: "Plan", author: agent });
    await call("setPlanRecap", { taskId: task.id, body: RECAP, author: agent });
  };
  const states = async () => (await listed()).notes.map((entry) => `R${entry.number}:${entry.state}`);
  return { ...host, db, task, call, comments, plan, listed, note, offered, send, attachLead, attachPlanner, ready, states, sends, attempted, state };
}

describe("the owner's notes go with Changes needed", () => {
  it("sends the drafts and a comment in one decision: Overview order, one card comment, one notice, an objection and a receipt", async () => {
    const f = setup();
    await f.ready();
    await f.attachLead();
    await f.attachPlanner();
    // Made late-to-early on purpose: the notice follows the text of the Recap, not the numbers.
    await f.note("the data is small", { prefix: "Assumption: ", suffix: "." });
    await f.note("one table", { prefix: "You get ", suffix: "." });
    await f.note("the UI", { kind: "remove", body: "", prefix: "Out of scope: ", suffix: "." });
    expect(await f.states()).toEqual(["R1:draft", "R2:draft", "R3:draft"]);
    const result = await f.send({ comment: "Please cut the extras.", baselineRevision: null });
    expect(result).toMatchObject({ ok: true, sent: { numbers: [2, 3, 1], replayed: false, delivery: "sent" } });
    expect(await f.states()).toEqual(["R1:sent", "R2:sent", "R3:sent"]);
    expect((await f.plan())).toMatchObject({ changesRevision: 1, changesComment: "Please cut the extras." });
    const onCard = f.comments().filter((entry) => entry.kind === "user" && /changes needed/.test(entry.body));
    expect(onCard.map((entry) => entry.body)).toEqual(["Overview r1: changes needed\n\nPlease cut the extras.\n\n3 Overview notes sent on r1: R2, R3, R1"]);
    expect(f.sends).toHaveLength(1);
    const text = f.sends[0]!.text;
    expect(f.sends[0]!.threadId).toBe("thr_planner");
    expect(text).toContain("His comment:\n\nPlease cut the extras.");
    expect(text.indexOf("R2 · Comment")).toBeLessThan(text.indexOf("R3 · Remove"));
    expect(text.indexOf("R3 · Remove")).toBeLessThan(text.indexOf("R1 · Comment"));
    expect(text).toContain("> one table");
    expect(text).toContain("bb work-board plan recap-notes EXA-1");
    expect(text).toContain("bb work-board plan recap-reply EXA-1 R1");
  });

  it("passes the complete batch unchanged to the lead after a definite planner rejection", async () => {
    const f = setup();
    await f.ready();
    await f.attachLead();
    await f.attachPlanner();
    await f.note("one table");
    await f.note("the UI");
    f.state.rejectThread = "thr_planner";
    const options = { comment: "Review both points.", notes: await f.offered() };
    expect(await f.send(options)).toMatchObject({ ok: true, sent: { numbers: [1, 2], replayed: false, delivery: "sent" } });
    expect(f.attempted.map(({ threadId }) => threadId)).toEqual(["thr_planner", "thr_lead"]);
    expect(f.attempted[0]!.text).toBe(f.attempted[1]!.text);
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0]!.text).toContain("Review both points.");
    expect(f.sends[0]!.text).toContain("> one table");
    expect(f.sends[0]!.text).toContain("> the UI");
    expect(await f.send(options)).toMatchObject({ ok: true, sent: { replayed: true, delivery: "sent" } });
    expect(f.attempted).toHaveLength(2);
  });

  it("sends notes alone without a comment, and states the drafts it sent in the objection", async () => {
    const f = setup();
    await f.ready();
    await f.attachLead();
    await f.note("one table", { prefix: "You get ", suffix: "." });
    expect(await f.send({ comment: "  " })).toMatchObject({ ok: true, sent: { numbers: [1], delivery: "sent" } });
    expect((await f.plan()).changesComment).toBe("1 Overview note sent on r1: R1");
    expect(f.sends[0]!.text).not.toContain("His comment:");
    expect(f.sends[0]!.text).toContain("R1 · Comment");
    // An empty request is still refused: no comment and no notes.
    expect(await f.send({ comment: "", notes: { token: (await f.listed()).token, ids: [] } })).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
  });

  it("keeps a comment-only request as it was, leaving drafts unsent", async () => {
    const f = setup();
    await f.ready();
    await f.attachLead();
    await f.note("one table", { prefix: "You get ", suffix: "." });
    expect(await f.send({ comment: "Just this.", notes: null })).toMatchObject({ ok: true, sent: null });
    expect(await f.states()).toEqual(["R1:draft"]);
    expect(f.sends[0]!.text).toContain("His comment:\n\nJust this.");
    expect(f.sends[0]!.text).not.toContain("Overview notes on");
    // The same comment again changes nothing.
    expect(await f.send({ comment: "Just this.", notes: null })).toMatchObject({ ok: true });
    expect(f.sends).toHaveLength(1);
  });

  it("answers an identical repeat from its receipt, before the live drafts are looked at, with and without a comment", async () => {
    const f = setup();
    await f.ready();
    await f.attachLead();
    await f.note("one table", { prefix: "You get ", suffix: "." });
    const notes = await f.offered();
    const first = await f.send({ comment: "Cut it.", notes, baselineRevision: null });
    expect(first).toMatchObject({ ok: true, sent: { replayed: false } });
    const comments = f.comments().length;
    // The drafts are gone now (they are sent), so only the receipt can say this is the same request.
    expect(await f.send({ comment: " Cut it. ", notes, baselineRevision: null })).toMatchObject({ ok: true, sent: { numbers: [1], replayed: true, delivery: "sent" } });
    expect(f.sends).toHaveLength(1);
    expect(f.comments()).toHaveLength(comments);
    // Without a comment: its own request, first a new note, then the repeat.
    await f.note("the UI", { prefix: "Out of scope: ", suffix: "." });
    const second = await f.offered();
    expect(await f.send({ comment: "", notes: second, baselineRevision: null })).toMatchObject({ ok: true, sent: { numbers: [2], replayed: false } });
    expect(await f.send({ comment: "", notes: second, baselineRevision: null })).toMatchObject({ ok: true, sent: { numbers: [2], replayed: true } });
    expect(f.sends).toHaveLength(2);
  });

  it("refuses a stale revision or pair, a changed token and a partial set, and changes nothing", async () => {
    const f = setup();
    await f.ready();
    await f.attachLead();
    await f.note("one table", { prefix: "You get ", suffix: "." });
    await f.note("the UI", { prefix: "Out of scope: ", suffix: "." });
    const { token, ids } = await f.offered();
    const before = f.comments().length;
    expect(await f.send({ comment: "x", notes: { token, ids }, revision: 2 })).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    expect(await f.send({ comment: "x", notes: { token, ids }, baselineRevision: 1 })).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    expect(await f.send({ comment: "x", notes: { token: "0".repeat(64), ids } })).toMatchObject({ ok: false, error: { code: "plan_conflict" } });
    expect(await f.send({ comment: "x", notes: { token, ids: [ids[0]!] } })).toMatchObject({ ok: false, error: { code: "plan_conflict" } });
    expect(await f.send({ comment: "x", notes: { token, ids: [...ids, ids[0]!] } })).toMatchObject({ ok: false, error: { code: "plan_conflict" } });
    expect(await f.send({ comment: "x", notes: { token, ids: [ids[0]!, "01HZZZZZZZZZZZZZZZZZZZZZZZ".slice(0, 26)] } })).toMatchObject({ ok: false, error: { code: "plan_conflict" } });
    // A comment with a secret is refused with its drafts intact, and so is one that is too long.
    expect(await f.send({ comment: `key sk-proj-${"a".repeat(30)}`, notes: { token, ids } })).toMatchObject({ ok: false, error: { code: "secret_detected" } });
    expect(await f.send({ comment: "y".repeat(2001), notes: { token, ids } })).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await f.states()).toEqual(["R1:draft", "R2:draft"]);
    expect(f.comments()).toHaveLength(before);
    expect((await f.plan()).changesRevision).toBeNull();
    expect(f.sends).toHaveLength(0);
    // Edited after the page loaded: the token no longer matches.
    const edited = (await f.listed()).notes[0]!;
    await f.call("updateRecapNote", { noteId: edited.id, body: "Changed my mind." });
    expect(await f.send({ comment: "x", notes: { token, ids } })).toMatchObject({ ok: false, error: { code: "plan_conflict" } });
    expect(await f.send({ comment: "x" })).toMatchObject({ ok: true, sent: { replayed: false } });
  });

  it("keeps the send and says so when the session cannot be told, and a repeat sends nothing more", async () => {
    const f = setup();
    await f.ready();
    await f.note("one table", { prefix: "You get ", suffix: "." });
    // Nobody to tell.
    const none = await f.send({ comment: "Cut it." });
    expect(none).toMatchObject({ ok: true, sent: { delivery: "no_thread" } });
    expect(f.comments().some((entry) => /no lead, planner or manager session is available/.test(entry.body))).toBe(true);
    expect(await f.states()).toEqual(["R1:sent"]);
    await f.attachLead();
    f.state.failSend = true;
    await f.note("the UI", { prefix: "Out of scope: ", suffix: "." });
    const failing = await f.offered();
    expect(await f.send({ comment: "More.", notes: failing })).toMatchObject({ ok: true, sent: { numbers: [2], delivery: "failed" } });
    expect(f.comments().some((entry) => /telling the session failed|was not confirmed/.test(entry.body))).toBe(true);
    expect(await f.states()).toEqual(["R1:sent", "R2:sent"]);
    f.state.failSend = false;
    expect(await f.send({ comment: "More.", notes: failing })).toMatchObject({ ok: true, sent: { replayed: true, delivery: "failed" } });
    expect(f.sends).toHaveLength(0);
  });

  it("builds the notice's command from the card key and bounds a long note without touching its text", async () => {
    const f = setup();
    await f.ready();
    await f.attachLead();
    const long = `API KEY ${"b".repeat(RECAP_NOTICE_BODY_MAX + 200)} tail`;
    await f.note("one table", { prefix: "You get ", suffix: ".", body: long });
    await f.send({ comment: "" });
    const text = f.sends[0]!.text;
    expect(text).toContain("API KEY bbb");
    expect(text).not.toContain(" tail");
    expect(text).toContain("(cut; the full text: bb work-board plan recap-notes EXA-1)");
    // The full text is in the CLI, not cut.
    expect((await f.listed()).notes[0]!.body).toBe(long);
  });

  it("blocks Approve while a draft exists and lets it through once the notes are sent", async () => {
    const f = setup();
    await f.ready();
    await f.note("one table", { prefix: "You get ", suffix: "." });
    await f.call("setTaskPlanState", { taskId: f.task.id, state: "approved", author: owner });
    expect(await f.call("acknowledgePlanRecap", { taskId: f.task.id, revision: 1, author: owner })).toMatchObject({ ok: false, error: { code: "plan_state", message: expect.stringMatching(/Overview note draft/) } });
    await f.send({ comment: "" });
    expect(await f.call("acknowledgePlanRecap", { taskId: f.task.id, revision: 1, author: owner })).toMatchObject({ ok: true });
  });
});
