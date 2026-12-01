import { afterEach, expect, it, vi } from "vitest";
import { createFakeThreads, setup } from "../attention/fixtures";
import type { LinkOrigin } from "../db/types";
import { resolveCardExecutor } from "./card-executor";

const fixtures: ReturnType<typeof setup>[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.dispose())); });

function fixture() {
  const threads = createFakeThreads();
  const history = vi.fn(async (_input: { threadId: string; order?: string; limit?: string }): Promise<unknown[]> => []);
  const f = setup(threads, { start: false });
  f.harness.sdk.stub("threads.events.list", history);
  fixtures.push(f);
  const card = f.card("Example work");
  const link = (threadId: string, role: string, origin: LinkOrigin = "discovery") =>
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId, title: `${card.key} ${role} · Model low: Example work`, presetName: "Agent", liveStatus: "idle", linkOrigin: origin });
  const roles = (value: unknown) => f.call("config.set", { projectId: f.tracker.id, key: "executorHolderRoles", value });
  return { ...f, card, history, link, roles, resolve: () => resolveCardExecutor(f.bb, card.id) };
}

function request(text: string) {
  return { type: "client/turn/requested", data: { input: [{ type: "text", text }] } };
}

it.each([true, false])("selects the same-card ancestor in either attachment order (%s)", async childFirst => {
  const f = fixture();
  f.threads.threads.set("thr_child", { parent: "thr_intermediate" });
  f.threads.threads.set("thr_intermediate", { parent: "thr_worker" });
  if (childFirst) f.link("thr_child", "helper");
  f.link("thr_worker", "worker");
  if (!childFirst) f.link("thr_child", "helper");
  expect(await f.resolve()).toMatchObject({ kind: "executor", thread: { id: "thr_worker" } });
});

it("keeps explicitly assigned work ahead of unrelated attachments", async () => {
  const f = fixture();
  await f.roles(["specialist"]);
  f.link("thr_unassigned", "specialist");
  f.link("thr_worker", "worker", "delegate_existing");
  expect(await f.resolve()).toMatchObject({ kind: "executor", thread: { id: "thr_worker" } });
  expect(f.history).not.toHaveBeenCalled();
});

it("never promotes a child when its earlier same-card holder detaches", async () => {
  const f = fixture();
  f.link("thr_child", "worker", "manual");
  f.store.tasks.createComment({ taskId: f.card.id, kind: "system", threadId: "thr_worker", authorName: "Work Board", body: "Thread attached: @thread:thr_worker" });
  f.threads.threads.set("thr_child", { parent: "thr_worker" });
  expect(await f.resolve()).toMatchObject({ kind: "none" });
});

it("ignores an explicitly attached reviewer and an ambiguous pair of roots", async () => {
  const f = fixture();
  f.link("thr_review", "reviewer", "manual");
  expect(await f.resolve()).toMatchObject({ kind: "none" });
  f.link("thr_worker", "worker", "manual");
  f.link("thr_other", "worker", "manual");
  expect(await f.resolve()).toMatchObject({ kind: "none" });
});

it("keeps a failed executor bound for admission while suppressing fresh reminders", async () => {
  const f = fixture();
  f.link("thr_worker", "worker", "manual");
  f.threads.threads.set("thr_worker", { status: "error" });
  const result = await f.resolve();
  expect(result).toMatchObject({ kind: "executor", thread: { id: "thr_worker" }, canRemind: false });
  if (result.kind !== "executor") throw new Error("Missing executor");
  f.link("thr_other", "worker", "manual");
  expect(result.current()).toBe(false);
});

it("keeps an unreadable assignment unknown", async () => {
  const f = fixture();
  f.link("thr_worker", "worker", "manual");
  f.threads.getError = new Error("Temporary lookup failure");
  expect(await f.resolve()).toEqual({ kind: "unknown" });
});

it("requires stronger evidence than a configured role when an intervening ancestor is confirmed missing", async () => {
  const f = fixture();
  await f.roles(["worker"]);
  f.link("thr_child", "worker");
  f.harness.sdk.stub("threads.get", async ({ threadId }) => {
    if (threadId === "thr_missing") throw Object.assign(new Error("Thread not found"), { code: "thread_not_found" });
    return { id: threadId, status: "idle", parentThreadId: "thr_missing" } as never;
  });
  expect(await f.resolve()).toMatchObject({ kind: "none" });
  f.link("thr_child", "worker", "delegate_existing");
  expect(await f.resolve()).toMatchObject({ kind: "executor", thread: { id: "thr_child" } });
});

it("uses configured title roles on discovery links and checks the updated setting on the next notice", async () => {
  const f = fixture();
  f.link("thr_first", "worker");
  f.link("thr_second", "specialist");
  f.link("thr_review", "reviewer");
  expect(await f.resolve()).toMatchObject({ kind: "none" });
  expect(f.history).not.toHaveBeenCalled();

  await f.roles("worker, REVIEWER");
  const first = await f.resolve();
  expect(first).toMatchObject({ kind: "executor", thread: { id: "thr_first" } });
  await f.roles(["specialist"]);
  expect(first.kind === "executor" && first.current()).toBe(false);
  expect(await f.resolve()).toMatchObject({ kind: "executor", thread: { id: "thr_second" } });

  await f.roles(["worker", "specialist"]);
  expect(await f.resolve()).toMatchObject({ kind: "none" });
});

it("prefers the scoped first line of the initial brief over the title and ignores later text", async () => {
  const f = fixture();
  await f.roles(["worker"]);
  f.link("thr_helper", "worker");
  f.link("thr_worker", "other");
  f.link("thr_unscoped", "other");
  const briefs = new Map([
    ["thr_helper", `spawn card=${f.card.key} role=helper`],
    ["thr_worker", `spawn role=worker card=${f.card.key} effort=low\nExample brief`],
    ["thr_unscoped", `spawn card=EXA-1 role=worker\nspawn card=${f.card.key} role=worker`],
  ]);
  f.history.mockImplementation(async ({ threadId }) => [request(briefs.get(threadId)!)]);
  expect(await f.resolve()).toMatchObject({ kind: "executor", thread: { id: "thr_worker" } });
  expect(f.history).toHaveBeenCalledWith(expect.objectContaining({ order: "asc", limit: "1", types: ["client/turn/requested"] }));
});

it("never promotes a same-card descendant through the role setting", async () => {
  const f = fixture();
  await f.roles(["specialist"]);
  f.link("thr_child", "specialist");
  f.link("thr_worker", "worker");
  f.threads.threads.set("thr_child", { parent: "thr_worker" });
  expect(await f.resolve()).toMatchObject({ kind: "executor", thread: { id: "thr_worker" } });
  expect(f.history).not.toHaveBeenCalled();
});

it("keeps an unreadable initial brief unknown even when the title matches", async () => {
  const f = fixture();
  await f.roles(["worker"]);
  f.link("thr_worker", "worker");
  f.history.mockRejectedValue(new Error("Temporary lookup failure"));
  expect(await f.resolve()).toEqual({ kind: "unknown" });
});
