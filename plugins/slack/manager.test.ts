import { expect, it } from "vitest";
import { fixture, identity, message } from "./fixture";
import type { Job } from "./store";

it("keeps context private, accepts an explicit answer once and promotes a later request once", async () => {
  const f = fixture();
  const sentinel = "unshared-context";
  f.store.bind(identity.team, "CTWO", "second", 10);
  f.store.ingest(f.store.find(identity.team, "CTWO")!, message(sentinel), identity.bot);
  const job = await f.question();
  expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: f.state.manager, mode: "queue-if-active" }));
  expect(JSON.stringify(f.send.mock.calls)).not.toContain("Где скачать");
  expect(JSON.stringify(await f.tool(job.id, undefined, "thr_other"))).not.toContain("Где скачать");
  expect(await f.tool(job.id, "not fetched")).toContain("Fetch");
  const payload = await f.tool(job.id);
  expect(payload).toContain("Где скачать");
  expect(payload).not.toContain(sentinel);
  expect(await f.tool(job.id, "password=" + "demo".repeat(4))).toContain("blocked");
  await f.tool(job.id, "Use Export");
  await f.tool(job.id, "Again");
  await f.harness.emitThreadEvent("thread.idle", { thread: f.thread(), lastAssistantText: sentinel });
  await f.drain();
  expect(f.call).toHaveBeenCalledOnce();
  expect(f.call).toHaveBeenCalledWith(
    "chat.postMessage",
    expect.objectContaining({ text: "Use Export", channel: "CONE", thread_ts: job.root, unfurl_links: false }),
  );
  expect(JSON.stringify(f.call.mock.calls)).not.toContain(sentinel);
  expect(f.store.job(job.id)?.state).toBe("answered");
  expect(f.store.all("SELECT * FROM cards")).toHaveLength(0);
  for (const ts of ["12.001", "13.001"])
    f.store.ingest(f.link, { ...message("Заведите задачу на экспорт", ts), thread_ts: job.root }, identity.bot);
  await f.drain();
  expect(f.store.all("SELECT * FROM cards")).toHaveLength(1);
  expect(f.rpc.mock.calls.filter(([r]) => r.method === "createTask")).toHaveLength(1);
});

it.each(["before fetch", "before delivery"])(
  "blocks rotation %s and routes the next question to the new manager",
  async (stage) => {
    const f = fixture(),
      job = await f.question();
    if (stage === "before delivery") {
      await f.tool(job.id);
      await f.tool(job.id, "old answer");
    }
    f.state.manager = "thr_new";
    await f.tool(job.id, undefined, "thr_manager");
    await f.drain();
    expect(f.store.job(job.id)?.state).toBe("failed");
    expect(JSON.stringify(f.call.mock.calls)).not.toContain("old answer");
    f.store.ingest(f.link, { ...message("А в PDF можно?", "12.0"), thread_ts: job.root }, identity.bot);
    await f.drain();
    await f.dispatch();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "thr_new" }));
  },
);

it.each(["completed", "archived", "deleted", "failed", "cancelled", "timeout", "missing"] as const)(
  "closes %s once and unblocks tasks",
  async (outcome) => {
    const f = fixture();
    if (outcome === "missing") f.state.manager = "";
    const job = await f.question();
    if (outcome === "timeout") {
      f.store.run("UPDATE jobs SET deadline=0");
      await f.dispatch();
    } else if (outcome === "cancelled") {
      f.store.run("UPDATE jobs SET state='queued', entry='row'");
      await f.harness.emitThreadEvent("thread.idle", { thread: f.thread(), lastAssistantText: "other" });
      expect(f.store.job(job.id)?.state).toBe("queued");
      await f.harness.emitThreadEvent("experimental_thread.settled", {
        outcome,
        thread: f.thread(),
        entry: { originPluginId: "slack", id: "row" } as never,
      });
    } else if (outcome !== "missing") {
      await f.harness.emitThreadEvent("experimental_thread.settled", {
        outcome,
        thread: f.thread(),
        lastAssistantText: "private",
        error: "internal",
      } as never);
    }
    expect(f.store.job(job.id)?.state).toBe("failed");
    f.store.fail(job.id);
    await f.tool(job.id, "too late");
    f.store.ingest(f.link, { ...message("Создайте задачу на экспорт", "15.0"), thread_ts: job.root }, identity.bot);
    await f.drain();
    expect(f.store.card(f.link.id, job.root)).toBeDefined();
    expect(f.call.mock.calls.filter(([, a]) => String(a?.text).includes("не может ответить"))).toHaveLength(1);
  },
);

it("serializes unanswered questions per manager, not all work in a thread", async () => {
  const f = fixture(),
    job = await f.question();
  f.store.ingest(f.link, { ...message("Как скачать?", "14.0"), thread_ts: job.root }, identity.bot);
  await f.drain();
  await f.dispatch();
  expect(f.send).toHaveBeenCalledOnce();
  f.store.fail(job.id);
  await f.dispatch();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.store.all<Job>("SELECT * FROM jobs").map((x) => x.state)).toEqual(["failed", "sent"]);
});

it("advertises a plain object tool and enforces action-specific fields", async () => {
  const f = fixture();
  const schema = f.harness.registrations.agentTools.find((t) => t.name === "slack_answer")?.inputSchema;
  expect(schema).toMatchObject({
    type: "object",
    properties: { action: expect.anything(), id: expect.anything(), text: expect.anything() },
  });
  const { id } = await f.question();
  const ctx = { threadId: f.state.manager, projectId: "proj_example" };
  expect(await f.harness.callAgentTool("slack_answer", { action: "fetch", id, text: "invalid" }, ctx)).toContain("Omit");
  await f.tool(id);
  expect(await f.harness.callAgentTool("slack_answer", { action: "answer", id }, ctx)).toContain("requires");
  expect(f.store.job(id)?.state).toBe("read");
});

it("closes a pending reply if its manager disappears before delivery", async () => {
  const f = fixture();
  const { id } = await f.question();
  await f.tool(id);
  await f.tool(id, "old answer");
  f.harness.sdk.stub("threads.get", async () => {
    throw new Error("thread_not_found");
  });
  await f.drain();
  expect(f.store.job(id)?.state).toBe("failed");
  expect(JSON.stringify(f.call.mock.calls)).not.toContain("old answer");
});
