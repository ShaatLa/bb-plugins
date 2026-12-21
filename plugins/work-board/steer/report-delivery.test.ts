import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { deliverReport, serialPerThread } from "./index";

it("rechecks the policy under the recipient lock and after a rejected append", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
    let enabled = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holding = serialPerThread("thr_recipient", () => gate);
    const waiting = deliverReport(bb, "thr_recipient", "Message", false, () => enabled);
    enabled = false;
    release();
    await holding;
    expect(await waiting).toBe("skipped");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);

    enabled = true;
    harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never);
    harness.sdk.stub("threads.queuedMessages.update", async () => { enabled = false; throw Object.assign(new Error("changed"), { status: 409 }); });
    expect(await deliverReport(bb, "thr_recipient", "Message", false, () => enabled)).toBe("skipped");
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.queuedMessages.list")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);

    enabled = true;
    harness.sdk.stub("threads.send", async () => { enabled = false; return {} as never; });
    expect(await deliverReport(bb, "thr_recipient", "Message", true, () => enabled)).toBe("sent");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  } finally { await harness.dispose(); }
});

it.each([true, false])("retries unreadable queue and falls back only while enabled (%s)", async (stillEnabled) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    let enabled = true;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
    harness.sdk.stub("threads.queuedMessages.list", async () => { enabled = stillEnabled; throw new Error("unreadable"); });
    harness.sdk.stub("threads.send", async () => ({}) as never);
    expect(await deliverReport(bb, `thr_read_${stillEnabled}`, "Message", false, () => enabled)).toBe(stillEnabled ? "sent" : "skipped");
    expect(harness.sdk.callsTo("threads.queuedMessages.list")).toHaveLength(stillEnabled ? 2 : 1);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(stillEnabled ? 1 : 0);
  } finally { await harness.dispose(); }
});

it("falls back to a standalone send after explicit append rejections", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
    harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never);
    harness.sdk.stub("threads.queuedMessages.update", async () => { throw Object.assign(new Error("append rejected"), { status: 400 }); });
    harness.sdk.stub("threads.send", async () => ({}) as never);
    expect(await deliverReport(bb, "thr_append_rejected", "Message", false, () => true)).toBe("sent");
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(2);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  } finally { await harness.dispose(); }
});

it("keeps a definite append rejection as a failure if reporting is disabled during it", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    let enabled = true;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
    harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never);
    harness.sdk.stub("threads.queuedMessages.update", async () => { enabled = false; throw Object.assign(new Error("append rejected"), { status: 400 }); });
    expect(await deliverReport(bb, "thr_append_off", "Message", false, () => enabled)).toBe("failed");
    expect(harness.sdk.callsTo("threads.queuedMessages.list")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it("keeps the rejected append failure if policy switches off during the retry read", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    let enabled = true, reads = 0;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
    harness.sdk.stub("threads.queuedMessages.list", async () => {
      reads++;
      if (reads === 2) enabled = false;
      return [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never;
    });
    harness.sdk.stub("threads.queuedMessages.update", async () => { throw Object.assign(new Error("append rejected"), { status: 400 }); });
    expect(await deliverReport(bb, "thr_append_retry_off", "Message", false, () => enabled)).toBe("failed");
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it.each([false, true])("rechecks after the host read before a queued or steered write (steer=%s)", async (steer) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    let enabled = true;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      enabled = false;
      return makeThreadResponse({ id: threadId, status: "active" });
    });
    expect(await deliverReport(bb, `thr_host_${steer}`, "Message", steer, () => enabled)).toBe("skipped");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it.each(["append", "queue", "steer"] as const)("keeps a successful %s write when disabled while its response is pending", async (path) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    let enabled = true;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
    const row = { id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] };
    harness.sdk.stub("threads.queuedMessages.list", async () => path === "append" ? [row] as never : []);
    const written = async () => { enabled = false; return {} as never; };
    harness.sdk.stub("threads.queuedMessages.update", written);
    harness.sdk.stub("threads.send", written);
    expect(await deliverReport(bb, `thr_success_${path}`, "Message", path === "steer", () => enabled)).toBe("sent");
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(path === "append" ? 1 : 0);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(path === "append" ? 0 : 1);
  } finally { await harness.dispose(); }
});

it("does not append when policy changes during a queued-row read", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    let enabled = true;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }));
    harness.sdk.stub("threads.queuedMessages.list", async () => {
      enabled = false;
      return [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never;
    });
    expect(await deliverReport(bb, "thr_queue_read", "Message", false, () => enabled)).toBe("skipped");
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it("suppresses a failed environment preflight after the policy changes", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    let enabled = true;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ ...makeThreadResponse({ id: threadId, status: "active" }), environmentId: "env_gone_example" }));
    harness.sdk.stub("environments.get", async () => { enabled = false; return { status: "destroyed" } as never; });
    expect(await deliverReport(bb, "thr_env_gone", "Message", false, () => enabled)).toBe("skipped");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it("rechecks policy after a deferred environment read reports the host gone", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    let enabled = true;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ ...makeThreadResponse({ id: threadId, status: "active" }), environmentId: "env_pending_example" }));
    harness.sdk.stub("environments.get", async () => { entered(); await gate; return { status: "destroyed" } as never; });
    const pending = deliverReport(bb, "thr_pending_env", "Message", false, () => enabled);
    await started;
    enabled = false;
    release();
    expect(await pending).toBe("skipped");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(0);
  } finally { release(); await harness.dispose(); }
});

it("retains a known append failure when availability and routing change on the fallback", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    let enabled = true, reads = 0;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      reads++;
      if (reads >= 3) { enabled = false; throw new Error("unavailable"); }
      return makeThreadResponse({ id: threadId, status: "active" });
    });
    harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never);
    harness.sdk.stub("threads.queuedMessages.update", async () => { throw Object.assign(new Error("rejected"), { status: 400 }); });
    expect(await deliverReport(bb, "thr_retry", "Message", false, () => enabled)).toBe("failed");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it("does not send reports to side-chat-shaped threads", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ ...makeThreadResponse({ id: threadId, status: "active" }), originKind: "fork", originPluginId: "side-chat", visibility: "hidden" }) as never);
    expect(await deliverReport(bb, "thr_side", "Message", false, () => true)).toBe("unavailable");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});
