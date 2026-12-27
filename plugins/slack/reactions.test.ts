import { expect, it, onTestFinished, vi } from "vitest";
import { taskState } from "./board";
import { fixture, identity, message, project } from "./fixture";
import { SlackError } from "./slack";

const root = "10.000010";
const working = { channel: "CONE", timestamp: root, name: "workingonit" };
const done = { ...working, name: "white_check_mark" };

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
  await f.drain();
  expect(f.call.mock.calls).toEqual([
    ["reactions.remove", done],
    ["reactions.add", working],
    ["reactions.remove", working],
    ["reactions.add", done],
  ]);
});

it("resolves Work Board defaults, null roles and unusable progress targets", () => {
  const base = { ...project, workflowPolicy: undefined };
  expect(taskState(base, "done")).toBe("done");
  expect(taskState(base, "in_progress")).toBe("working");
  expect(taskState({ ...base, workflowPolicy: { inProgressStatus: null } }, "in_progress")).toBe("working");
  expect(taskState({ ...base, statuses: [{ id: "other" }] }, "in_progress")).toBeUndefined();
  expect(taskState({ ...base, workflowPolicy: { doneStatus: null } }, "done")).toBeUndefined();
  for (const status of ["backlog", "todo", "canceled", "archived"])
    expect(taskState({ ...base, workflowPolicy: { inProgressStatus: status, closedStatuses: ["archived"] } }, status))
      .toBeUndefined();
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
  expect(f.store.all("SELECT * FROM outbox WHERE kind='completed'")).toHaveLength(3);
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

it("keeps completion working on Work Board versions without listTaskRows", async () => {
  const f = await linked();
  f.harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    if (method === "listProjects") return { projects: [project] };
    if (method === "getTask") return { task: f.task };
    throw Object.assign(new Error(), { status: 404, code: "unknown_method" });
  });
  await f.sync("delivered");
  expect(f.call).toHaveBeenCalledWith("reactions.add", done);
  expect(f.store.all("SELECT * FROM outbox WHERE kind='completed'")).toHaveLength(1);
});
