import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverWithReceipt, historyLimits, receiptPolling } from "../steer";
import { MANAGER, setup } from "./fixtures";

const fixtures: ReturnType<typeof setup>[] = [];
const live = () => { const f = setup(); fixtures.push(f); return f; };
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("recipient", () => {
  it("records the manager setting with its time and previous value and shows it through config get", async () => {
    const f = live();
    await f.call("updateAttentionManager", { projectId: f.tracker.id, manager: "thr_next" });
    const settings = await f.call("getAttentionSettings", { projectId: f.tracker.id });
    expect(settings).toMatchObject({ manager: "thr_next", managerPrevious: MANAGER, managerChangedAt: expect.any(String) });
    expect((await f.call("config.get", { projectId: f.tracker.id, key: "manager" })).values).toEqual({ manager: "thr_next" });
  });
});

describe("deliverWithReceipt", () => {
  const marker = "<!-- work-board-attention:helper -->";
  const seed = () => { const f = live(); f.threads.addRow(MANAGER, "earlier notice"); return f; };

  it("checks a batching guard again after the queue read", async () => {
    const f = seed();
    let release!: () => void;
    f.threads.listGateOnce = new Promise<void>((resolve) => { release = resolve; });
    let valid = true;
    const pending = deliverWithReceipt(f.bb, MANAGER, "text", marker, { guard: () => valid, distinctSkip: true });
    await vi.waitFor(() => expect(f.threads.listGateOnce).toBeUndefined());
    valid = false; release();
    expect(await pending).toMatchObject({ outcome: "failed", skipped: true });
    expect(f.threads.updates).toBe(0);
    expect(f.threads.sends).toBe(0);
  });

  it("rechecks the guard after a rejected queue precondition", async () => {
    const f = seed();
    let valid = true;
    f.threads.updateRejection = Object.assign(new Error("changed"), { status: 409 });
    f.threads.onUpdate = () => { valid = false; };
    expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker, { guard: () => valid, distinctSkip: true })).toMatchObject({ outcome: "failed", skipped: true });
    expect(f.threads.updates).toBe(1);
    expect(f.threads.sends).toBe(0);
  });

  it("resolves a lost update response with the row still queued to appended without a second write", async () => {
    const f = seed();
    f.threads.updateLost = true;
    const receipt = await deliverWithReceipt(f.bb, MANAGER, "text", marker);
    expect(receipt).toMatchObject({ outcome: "appended", queuedMessageId: f.threads.rows[0]!.id });
    expect(f.threads.updates).toBe(1);
    expect(f.threads.sends).toBe(0);
  });

  it("resolves a lost response with the row already dispatched through the accepted-input event, with no resend", async () => {
    const f = seed();
    f.threads.updateLost = true;
    f.threads.dispatchAfterUpdate = true;
    expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "inline", inlineEventRef: expect.any(String) });
    expect(f.threads.sends).toBe(0);
  });

  it("records unknown, with no second write, for a row that left the queue without the marker in the history", async () => {
    const f = seed();
    f.threads.dropRowOnUpdate = true;
    expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "unknown" });
    expect(f.threads.sends).toBe(0);
    expect(f.threads.updates).toBe(1);
  });

  it("falls back to a new send only on an explicit precondition rejection", async () => {
    const f = seed();
    f.threads.updateRejection = Object.assign(new Error("changed"), { status: 409 });
    expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "queued" });
    expect(f.threads.sends).toBe(1);
  });

  it("reports a definite rejection of the append as failed even when the readback fails, while a lost response stays unknown", async () => {
    const f = seed();
    const limits = historyLimits.readTimeoutMs;
    historyLimits.readTimeoutMs = 50;
    try {
      f.threads.updateRejection = Object.assign(new Error("forbidden"), { status: 403 });
      f.threads.queueHangOnCall = f.threads.queueCalls + 2; // the readback after the rejected update never answers
      expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "failed", error: "forbidden" });
      f.threads.updateRejection = Object.assign(new Error("socket closed"), {});
      f.threads.queueHangOnCall = f.threads.queueCalls + 2;
      expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "unknown" });
    } finally { historyLimits.readTimeoutMs = limits; }
    expect(f.threads.sends).toBe(0);
  });

  it("reports any explicit 4xx on the append, with the row read back unchanged, as failed and writes nothing", async () => {
    const f = seed();
    for (const status of [403, 413, 429, 418]) {
      f.threads.updateRejection = Object.assign(new Error(`rejected ${status}`), { status });
      expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "failed", error: `rejected ${status}` });
    }
    expect(f.threads.sends).toBe(0);
    // A 5xx is not a rejection: the write may have happened.
    f.threads.updateRejection = Object.assign(new Error("unavailable"), { status: 503 });
    expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "unknown" });
    // An error without a status stays ambiguous: the row may have changed under a lost response.
    f.threads.updateRejection = Object.assign(new Error("socket closed"), {});
    expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "unknown" });
  });

  it("finds a send that landed but lost its response in the queue and does not send twice", async () => {
    const f = live();
    f.threads.sendLandsThenThrows = true;
    expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "queued", queuedMessageId: expect.any(String) });
    expect(f.threads.sends).toBe(1);
  });

  it("reports an explicit send rejection as failed", async () => {
    const f = live();
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("gone"), { status: 404 });
    expect(await deliverWithReceipt(f.bb, MANAGER, "text", marker)).toMatchObject({ outcome: "failed" });
  });
});
