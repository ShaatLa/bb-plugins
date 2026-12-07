import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { createQuotaHoldNotices } from "./quota-hold-notices";

it("reports a continuing quota hold once at three minutes across retries and restart", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  let time = 10_000;
  const notice = vi.fn(async (_input: unknown) => ({ ok: true, delivery: "sent" }));
  harness.sdk.stub("threads.send", notice);
  const open = () => createQuotaHoldNotices(bb, bb.storage.database(), () => time);
  const hold = { attemptId: "example-attempt", projectId: "proj_example", parentThreadId: "thr_example" };
  try {
    let queue = open();
    queue.note(hold);
    time += 60_000;
    queue.note(hold);
    queue = open();
    queue.note(hold);
    time = 189_999;
    await queue.drain();
    expect(notice).not.toHaveBeenCalled();
    time++;
    await queue.drain();
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      threadId: hold.parentThreadId, mode: "queue-if-active", originPluginId: "spawn-gate",
    }));
    queue = open();
    queue.clear(hold.attemptId);
    queue.note(hold);
    time += 180_000;
    await queue.drain();
    expect(notice).toHaveBeenCalledOnce();
  } finally { await harness.lifecycle.dispose(); }
});

it("does not report a quota hold that cleared before the deadline", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  let time = 0;
  const send = vi.fn();
  harness.sdk.stub("threads.send", send);
  try {
    const queue = createQuotaHoldNotices(bb, bb.storage.database(), () => time);
    queue.note({ attemptId: "example-attempt", projectId: "proj_example", parentThreadId: "thr_example" });
    time = 120_000;
    queue.clear("example-attempt");
    time = 180_000;
    await queue.drain();
    expect(send).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});
