import { expect, it, onTestFinished, vi } from "vitest";
import { taskState } from "./board";
import { fixture, identity, message, project } from "./fixture";
import { Intake, statusEmojis } from "./intake";
import { SlackError } from "./slack";
import { Store } from "./store";

const root = "10.000010";
const working = { channel: "CONE", timestamp: root, name: "workingonit" };
const done = { ...working, name: "white_check_mark" };

it("marks a new discussion before the queue runs and clears it after a silent decision", async () => {
  const f = fixture();
  f.store.onDiscussion = (link, id) => { void f.intake.reactWaitingRow(link, id); };
  f.store.ingest(f.link, message("A question"), identity);
  expect(f.call).toHaveBeenCalledWith("reactions.add", { channel: "CONE", timestamp: "11.000001", name: "loading" });
  expect(f.store.one("SELECT 1 FROM jobs")).toBeUndefined();
  await f.drain();
  const job = f.store.one<{ id: string }>("SELECT id FROM jobs")!;
  f.store.run("UPDATE jobs SET state='skipped' WHERE id=?", job.id);
  f.store.waitingReactions.clear(); // A restart must also remove an already settled mark.
  await f.intake.reactWaiting();
  expect(f.call).toHaveBeenCalledWith("reactions.remove", { channel: "CONE", timestamp: "11.000001", name: "loading" });
});

it("announces a failure for a discussion without a mention", async () => {
  const f = fixture();
  f.store.ingest(f.link, message("A question"), identity);
  await f.drain();
  const job = f.store.one<{ id: string }>("SELECT id FROM jobs")!;
  f.store.fail(job.id);
  await f.drain();
  expect(f.call).toHaveBeenCalledWith("chat.postMessage", expect.objectContaining({ text: "Сейчас не могу ответить. Попробуй ещё раз чуть позже." }));
});

async function linked() {
  const f = fixture();
  f.store.ingest(f.link, { ...message("Fix the export"), thread_ts: root }, identity);
  await f.selectTask();
  await f.drain();
  f.call.mockClear();
  const sync = async (status: string) => {
    f.task.status = status;
    await f.intake.react(await f.intake.complete());
  };
  return { ...f, sync };
}

it("marks the parent of a request once per role change, including cancellation and reopening", async () => {
  const f = await linked();
  const statuses = ["incoming", "building", "shipped", "abandoned"].map((id) => ({ id, name: "Renamed" }));
  const workflowPolicy = { inProgressStatus: "building", doneStatus: "shipped", canceledStatus: "abandoned" };
  f.harness.sdk.stub("plugins.callRpc", async ({ method }) =>
    method === "listProjects" ? { projects: [{ ...project, statuses, workflowPolicy }] } : { tasks: [f.task] },
  );
  for (const status of ["incoming", "building", "building", "abandoned", "building", "shipped", "shipped"])
    await f.sync(status);
  expect(f.call.mock.calls).toEqual([
    ["reactions.add", working],
    ["reactions.remove", working],
    ["reactions.add", working],
    ["reactions.remove", working],
    ["reactions.add", done],
  ]);
  await f.drain();
  f.call.mockClear();
  await f.sync("building");
  await f.sync("shipped");
  expect(f.call.mock.calls).toEqual([
    ["reactions.remove", done],
    ["reactions.add", working],
    ["reactions.remove", working],
    ["reactions.add", done],
  ]);
});

const roles = {
  planningStatus: "shaping",
  inProgressStatus: "building",
  reviewStatus: "checking",
  doneStatus: "shipped",
  canceledStatus: "abandoned",
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const withEmoji = (base: string, emojis: readonly string[]) =>
  expect.stringMatching(new RegExp(`^${escapeRegExp(base)} (${emojis.map(escapeRegExp).join("|")})$`));
const taken = withEmoji("Задача EXA-1 взята в работу.", statusEmojis.working);
const completed = withEmoji("Задача EXA-1 выполнена.", statusEmojis.done);
const canceled = withEmoji("Задача EXA-1 отменена.", statusEmojis.canceled);

async function withRoles() {
  const f = await linked();
  f.harness.sdk.stub("plugins.callRpc", async ({ method }) =>
    method === "listProjects" ? { projects: [{ ...project, workflowPolicy: roles }] } : { tasks: [f.task] },
  );
  const posted = () =>
    f.call.mock.calls.filter(([m]) => m === "chat.postMessage").map(([, args]) => String(args?.text));
  /** The messages the thread gets for these moves. */
  const move = async (...statuses: string[]) => {
    f.call.mockClear();
    for (const status of statuses) {
      await f.sync(status);
      await f.drain();
    }
    return posted();
  };
  return { ...f, posted, move };
}

it.each(["shaping", "building"])("tells the thread once that the task was taken in %s", async (status) => {
  const f = await withRoles();
  expect(await f.move(status, status)).toEqual([taken]);
  expect(f.call.mock.calls).toContainEqual(["reactions.add", working]);
});

it.each([[[]], [["building"]], [["shaping", "checking"]]])(
  "tells the thread once about a cancellation after %j and drops the mark",
  async (before) => {
    const f = await withRoles();
    await f.move(...before);
    expect(await f.move("abandoned", "abandoned")).toEqual([canceled]);
    expect(f.call.mock.calls.filter(([m]) => m === "reactions.add")).toEqual([]);
    if (before.at(-1) === "building") expect(f.call).toHaveBeenCalledWith("reactions.remove", working);
  },
);

it("repeats no state, also after a restart, and reports a task taken again", async () => {
  const f = await withRoles();
  expect(await f.move("shaping", "building", "checking", "shaping", "incoming", "building")).toEqual([taken]);
  f.call.mockClear();
  const restarted = new Intake(new Store(f.bb), f.intake.board, f.api, identity);
  await restarted.complete();
  await restarted.drain(f.error);
  expect(f.posted()).toEqual([]);
  expect(await f.move("shipped")).toEqual([completed]);
  expect(f.call).toHaveBeenCalledWith("reactions.add", done);
  expect(await f.move("checking", "shipped")).toEqual([]);
  expect(await f.move("building", "shipped")).toEqual([taken, completed]);
  expect(await f.move("abandoned", "incoming", "abandoned")).toEqual([canceled]);
  expect(await f.move("shaping", "abandoned")).toEqual([taken, canceled]);
});

it("sends every change queued before a delayed delivery", async () => {
  const f = await withRoles();
  for (const status of ["building", "shipped", "building"]) await f.sync(status);
  expect(await f.move("building")).toEqual([taken, completed, taken]);
});

// A card linked before 0.7.0 has no stored state; `done` says whether its completion was told.
it.each([
  { done: 0, moves: ["building", "checking", "building"], posts: [] },
  { done: 0, moves: ["checking", "building"], posts: [] },
  { done: 0, moves: ["incoming", "building"], posts: [taken] },
  { done: 0, moves: ["abandoned"], posts: [] },
  { done: 0, moves: ["shipped"], posts: [completed] },
  { done: 1, moves: ["shipped", "checking", "shipped"], posts: [] },
  { done: 1, moves: ["building"], posts: [] },
  { done: 1, moves: ["checking", "shipped"], posts: [] },
  { done: 1, moves: ["checking", "building", "shipped"], posts: [taken, completed] },
  { done: 1, moves: ["incoming", "shipped"], posts: [] },
  { done: 1, moves: ["shipped", "building"], posts: [taken] },
])("sends nothing about the past of a task linked before the update: $done $moves", async ({ done, moves, posts }) => {
  const f = await withRoles();
  f.store.run("UPDATE cards SET state=NULL,done=?", done);
  expect(await f.move(...moves)).toEqual(posts);
});

it("resolves Work Board defaults, null roles and unlisted statuses", () => {
  const base = { ...project, workflowPolicy: undefined };
  expect(taskState(base, "done")).toBe("done");
  expect(taskState(base, "in_progress")).toBe("working");
  expect(taskState({ ...base, workflowPolicy: { inProgressStatus: null } }, "in_progress")).toBe("working");
  expect(taskState({ ...base, statuses: [{ id: "other" }] }, "in_progress")).toBeUndefined();
  expect(taskState({ ...base, workflowPolicy: { doneStatus: null } }, "done")).toBeUndefined();
});

it("leaves an answered question without a task unmarked", async () => {
  const f = fixture();
  const job = await f.question();
  await f.tool(job.id);
  await f.tool(job.id, "In the menu");
  await f.drain();
  f.call.mockClear();
  await f.intake.react(await f.intake.complete());
  expect(f.call).not.toHaveBeenCalled();
});

it("recovers after a restart or a lost response without repeating a notice", async () => {
  const f = await linked();
  await f.sync("delivered");
  await f.drain();
  f.store.reactions.clear();
  f.call.mockClear();
  f.call.mockRejectedValueOnce(new SlackError("no_reaction")).mockRejectedValueOnce(new SlackError("already_reacted"));
  await f.sync("delivered");
  await f.sync("delivered");
  await f.drain();
  expect(f.call.mock.calls).toEqual([["reactions.remove", working], ["reactions.add", done]]);
  await f.sync("incoming");
  expect(f.call).toHaveBeenLastCalledWith("reactions.remove", done);
});

it.each(["missing_scope", "internal_error"])("delivers completion despite %s and retries only the reaction", async (code) => {
  const f = await linked();
  f.call.mockRejectedValueOnce(new SlackError(code));
  await f.sync("delivered");
  await f.drain();
  expect(f.call).toHaveBeenLastCalledWith("chat.postMessage", expect.objectContaining({ thread_ts: root }));
  await f.sync("delivered");
  await f.drain();
  expect(f.call).toHaveBeenLastCalledWith("reactions.add", done);
  expect(f.call.mock.calls.filter(([m]) => m === "chat.postMessage")).toHaveLength(1);
  expect(f.error).not.toHaveBeenCalled();
});

it("still checks a completed thread when the custom emoji is missing", async () => {
  const f = await linked();
  f.call.mockRejectedValueOnce(new SlackError("invalid_name")).mockRejectedValueOnce(new SlackError("invalid_name"));
  await f.sync("in_progress");
  await f.sync("in_progress");
  expect(f.call).toHaveBeenCalledOnce();
  await f.sync("delivered");
  expect(f.call).toHaveBeenLastCalledWith("reactions.add", done);
  await f.drain();
  expect(f.call).toHaveBeenLastCalledWith("chat.postMessage", expect.objectContaining({ thread_ts: root }));
});

it("defers a slow backlog of reactions while all completion notices are ready to send", async () => {
  const f = await linked();
  f.store.run("INSERT INTO cards(id,link,root) VALUES('second',?,'11.1'),('third',?,'11.2')", f.link.id, f.link.id);
  f.harness.sdk.stub("plugins.callRpc", async ({ method }) =>
    method === "listProjects"
      ? { projects: [project] }
      : { tasks: [f.task, { ...f.task, id: "second", key: "EXA-2" }, { ...f.task, id: "third", key: "EXA-3" }] },
  );
  const now = vi.spyOn(Date, "now").mockReturnValue(100000);
  onTestFinished(() => { now.mockRestore(); });
  f.call.mockImplementation(async () => {
    now.mockReturnValue(Date.now() + 15000);
    throw new Error("timeout");
  });
  await f.sync("delivered");
  expect(f.store.all("SELECT * FROM outbox WHERE kind LIKE 'done-%'")).toHaveLength(3);
  expect(f.call).toHaveBeenCalledTimes(2);
  f.call.mockClear().mockResolvedValue({ ok: true });
  await f.sync("delivered");
  expect(f.call.mock.calls.filter(([m]) => m === "reactions.add").map(([, args]) => args?.timestamp).sort())
    .toEqual([root, "11.1", "11.2"]);
});

it("honors Retry-After without delaying chat or retrying a stale add", async () => {
  const f = await linked();
  f.call.mockRestore();
  const fetch = vi.fn(async (_url: URL) => Response.json({ ok: true }));
  fetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
  vi.stubGlobal("fetch", fetch);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const before = Date.now();
  await f.sync("delivered");
  expect(f.api.reactionRetryAt).toBeGreaterThanOrEqual(before + 120000);
  await f.drain();
  await f.sync("in_progress");
  expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(["/api/reactions.add", "/api/chat.postMessage"]);
  f.api.reactionRetryAt = 0;
  await f.sync("in_progress");
  expect(fetch.mock.calls.map(([url]) => url.pathname).slice(-2)).toEqual(["/api/reactions.remove", "/api/reactions.add"]);
});

it("does not add the replacement after an unlink during removal", async () => {
  const f = await linked();
  await f.sync("in_progress");
  f.call.mockImplementationOnce(async () => f.store.bind(identity.team, f.link.channel, null));
  await f.sync("delivered");
  expect(f.call).toHaveBeenLastCalledWith("reactions.remove", working);
});

it("uses bounded task rows and skips missing or transferred tasks", async () => {
  const f = await linked();
  f.task.projectId = "other";
  for (let n = 0; n < 500; n++)
    f.store.run("INSERT INTO cards(id,link,root,done) VALUES(?,?,?,1)", String(n), f.link.id, String(n));
  await f.sync("delivered");
  await f.drain();
  expect(f.rpc.mock.calls.filter(([r]) => r.method === "listTaskRows").map(([r]) => r.input.taskIds.length))
    .toEqual([500, 1]);
  expect(f.call).not.toHaveBeenCalled();
});
