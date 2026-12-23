import { createFakePluginHost, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";

import { serialPerThread } from "../steer";
import { registerQueueHygiene } from "./index";

type Thread = { status?: "idle" | "active"; archivedAt?: number; deletedAt?: number };
const hosts: ReturnType<typeof createFakePluginHost>["harness"][] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((harness) => harness.dispose()));
});

/** Each thread holds one Work Board notice, one row of another plugin and one typed by a person. */
function setup(threads: Record<string, Thread>) {
  const rows = Object.keys(threads).flatMap((threadId) =>
    ["work-board", "other-plugin", null].map((originPluginId) =>
      makeQueueEntry({ id: `queued_${threadId}_${originPluginId ?? "person"}`, threadId, originPluginId })));
  const deleted: string[] = [];
  const unreadable = new Set<string>();
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(harness);
  harness.sdk.stub("threads.queue.list", async () => [...rows]);
  harness.sdk.stub("threads.queuedMessages.list", async ({ threadId }: { threadId: string }) => rows.filter((row) => row.threadId === threadId));
  harness.sdk.stub("threads.queuedMessages.delete", async ({ queuedMessageId }: { queuedMessageId: string }) => {
    deleted.push(queuedMessageId);
    rows.splice(rows.findIndex((row) => row.id === queuedMessageId), 1);
    return { ok: true };
  });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (unreadable.has(threadId)) throw new Error("read failed");
    const thread = threads[threadId];
    if (!thread) throw Object.assign(new Error("gone"), { code: "thread_not_found" });
    return makeThreadResponse({ id: threadId, ...thread });
  });
  registerQueueHygiene(bb);
  const emit = (event: "thread.archived" | "thread.deleted", threadId: string) =>
    harness.emitThreadEvent(event, { thread: makeThreadResponse({ id: threadId, ...threads[threadId] }) });
  const activate = () => harness.behavior.runService("sweep-gone-queues").done;
  return { harness, rows, deleted, unreadable, emit, activate };
}

describe("queue cleanup of archived and deleted threads", () => {
  it.each(["thread.archived", "thread.deleted"] as const)("on %s removes only Work Board rows of that thread", async (event) => {
    const gone = event === "thread.archived" ? { archivedAt: 1 } : { deletedAt: 1 };
    const f = setup({ thr_gone: gone, thr_idle: { status: "idle" } });
    await f.emit(event, "thr_gone");
    expect(f.deleted).toEqual(["queued_thr_gone_work-board"]);
  });

  it("keeps every row of an idle or paused thread, on events and at activation", async () => {
    const f = setup({ thr_idle: { status: "idle" }, thr_paused: { status: "idle" } });
    // A paused session: its notice is held on the clock.
    Object.assign(f.rows.find((row) => row.id === "queued_thr_paused_work-board")!, { state: "waiting", sendAt: Date.now() + 3_600_000 });
    await f.activate();
    // An archive announcement that is already stale when it is handled.
    await f.emit("thread.archived", "thr_idle");
    await f.emit("thread.archived", "thr_paused");
    expect(f.deleted).toEqual([]);
  });

  it("removes nothing when the thread was unarchived while the sweep waited its turn", async () => {
    const thread: Thread = { archivedAt: 1 };
    const f = setup({ thr_back: thread });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const holding = serialPerThread("thr_back", () => gate);
    const swept = f.emit("thread.archived", "thr_back");
    delete thread.archivedAt;
    open();
    await Promise.all([holding, swept]);
    expect(f.deleted).toEqual([]);
  });

  it("at activation clears what is already queued on gone threads and leaves a failed read for the next one", async () => {
    const threads: Record<string, Thread> = { thr_unreadable: { archivedAt: 1 }, thr_archived: { archivedAt: 1 }, thr_missing: {}, thr_live: {} };
    const f = setup(threads);
    delete threads.thr_missing;
    f.unreadable.add("thr_unreadable");
    await f.activate();
    expect(f.deleted).toEqual(["queued_thr_archived_work-board", "queued_thr_missing_work-board"]);
    expect(f.harness.logEntries.filter((entry) => entry.level === "warn")).toHaveLength(1);
  });
});
