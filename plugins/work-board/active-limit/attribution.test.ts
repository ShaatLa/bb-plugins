import { expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore } from "../api";
import { activityService } from "../activity";
import { registerLifecycle } from "../lifecycle";
import { computeOccupancy, readWorkFacts, type SlotReason } from "./occupancy";
import { activeThread, stubTurns, type FixtureTurn } from "./focus-fixture";

type Host = ReturnType<typeof createFakePluginHost>;
const STATUSES = ["backlog", "todo", "in_progress", "in_review"] as const;
type Status = (typeof STATUSES)[number];

/** One roleless session, working, attached to a card in each status; the host serves its turn from `turn`. */
function world(host: Host) {
  const { bb, harness } = host;
  const store = createStore(bb);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const cards = Object.fromEntries(STATUSES.map((status) => [status, store.tasks.createTask({ projectId: project.id, title: status, status })])) as Record<Status, ReturnType<typeof store.tasks.createTask>>;
  for (const card of Object.values(cards)) store.tasks.upsertTaskThread({ taskId: card.id, threadId: "thr_shared", title: "Shared", presetName: "Attached", liveStatus: "working" });
  const elsewhere = store.tasks.createTask({ projectId: project.id, title: "Elsewhere", status: "in_progress" });
  harness.sdk.stub("threads.list", (async () => [activeThread("thr_shared")]) as never);
  harness.sdk.stub("threads.interactions.list", (async () => []) as never);
  harness.sdk.stub("threads.queuedMessages.list", (async () => []) as never);
  const read = async () => {
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    return computeOccupancy(bb.storage.database(), project.id, facts, verified);
  };
  const reasons = (occupancy: Awaited<ReturnType<typeof read>>) => Object.fromEntries(occupancy.holders.map((holder) => [holder.status, holder.reasons])) as Partial<Record<string, SlotReason[]>>;
  return { bb, harness, store, project, cards, elsewhere, read, reasons };
}

it.each(STATUSES)("credits the shared working session only to the card it is focused on (%s), and to no other attachment", async (focused) => {
  const host = createFakePluginHost({ pluginId: "work-board" });
  try {
    const w = world(host);
    stubTurns(w.harness, { thr_shared: { card: w.cards[focused].id } });
    const result = await w.read();
    expect(w.reasons(result)).toEqual({ [focused]: ["work"] });
    expect(result.unresolvedTaskIds).toEqual([]);
    expect(result.verified).toBe(true);
  } finally { await host.harness.dispose(); }
});

it("credits no attachment while the shared session works on another card, or on a turn with no card identity, in any status", async () => {
  for (const mode of ["another card", "no card"] as const) {
    const host = createFakePluginHost({ pluginId: "work-board" });
    try {
      const w = world(host);
      stubTurns(w.harness, { thr_shared: { card: mode === "another card" ? w.elsewhere.id : null } });
      const result = await w.read();
      expect(result.holders.filter((holder) => holder.reasons.includes("work"))).toEqual([]);
      // The other card has no session of its own here, so it holds nothing either.
      expect(result.holders).toEqual([]);
      expect(result.unresolvedTaskIds).toEqual([]);
      expect(result.verified).toBe(true);
    } finally { await host.harness.dispose(); }
  }
});

it("credits a single attachment with a no-card turn nothing, and does not hold the project's new slots", async () => {
  const host = createFakePluginHost({ pluginId: "work-board" });
  try {
    const { bb, harness } = host;
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Only", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_only", title: "Only", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", (async () => [activeThread("thr_only")]) as never);
    harness.sdk.stub("threads.interactions.list", (async () => []) as never);
    stubTurns(harness, { thr_only: { card: null } });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(result).toMatchObject({ count: 0, holders: [], unresolvedTaskIds: [], verified: true });
  } finally { await host.harness.dispose(); }
});

it("lets an explicit claim for the current turn decide first, and ignores a stale claim and a stopped one", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const host = createFakePluginHost({ pluginId: "work-board" });
  try {
    const w = world(host);
    const service = activityService(w.bb, w.store);
    w.harness.sdk.stub("threads.get", (async () => activeThread("thr_shared")) as never);
    const turns: Record<string, FixtureTurn> = { thr_shared: { turnId: "t1", requestId: "r1", card: w.cards.in_progress.id } };
    stubTurns(w.harness, turns);
    const tick = () => vi.setSystemTime(Date.now() + 2_000);
    // The accepted request's dispatch marker names in_progress.
    expect(w.reasons(await w.read())).toEqual({ in_progress: ["work"] });
    // An explicit claim for the same turn on another card wins over the marker.
    tick();
    await service.start(w.cards.in_review.id, "thr_shared");
    expect(w.reasons(await w.read())).toEqual({ in_review: ["work"] });
    // Marker A, then a claim for B, then a stop of B: the stop supersedes every earlier automatic attribution of the turn, so A does not come back.
    tick();
    await service.stop(w.cards.in_review.id, "thr_shared");
    expect(w.reasons(await w.read())).toEqual({});
    tick();
    await service.start(w.cards.in_progress.id, "thr_shared");
    tick();
    await service.stop(w.cards.in_progress.id, "thr_shared");
    expect(w.reasons(await w.read())).toEqual({});
    // A new turn: the old claim names an older turn, so it is stale and only the new marker counts.
    tick();
    turns.thr_shared = { turnId: "t2", requestId: "r2", card: w.cards.todo.id };
    expect(w.reasons(await w.read())).toEqual({ todo: ["work"] });
  } finally { vi.useRealTimers(); await host.harness.dispose(); }
});

it("adds no work and reports the cards unresolved when the focus or the host cannot be read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const host = createFakePluginHost({ pluginId: "work-board" });
  try {
    const w = world(host);
    stubTurns(w.harness, { thr_shared: { fail: "events" } });
    const focus = await w.read();
    expect(focus.holders).toEqual([]);
    expect([...focus.unresolvedTaskIds].sort()).toEqual(Object.values(w.cards).map((card) => card.id).sort());
    expect(focus.verified).toBe(false);
    vi.setSystemTime(Date.now() + 2_000);
    w.harness.sdk.stub("threads.list", (async () => { throw new Error("offline"); }) as never);
    const offline = await w.read();
    expect(offline.holders).toEqual([]);
    expect(offline.unresolvedTaskIds).toHaveLength(Object.keys(w.cards).length);
    expect(offline.verified).toBe(false);
  } finally { vi.useRealTimers(); await host.harness.dispose(); }
});

it("treats a missing matching accepted request as incomplete, never as a markerless turn, and does not cache the miss", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const host = createFakePluginHost({ pluginId: "work-board" });
  try {
    const w = world(host);
    const turns: Record<string, FixtureTurn> = { thr_shared: { card: w.cards.in_progress.id, noRequest: true } };
    stubTurns(w.harness, turns);
    const missing = await w.read();
    expect(missing.holders).toEqual([]);
    expect(missing.unresolvedTaskIds).toHaveLength(Object.keys(w.cards).length);
    expect(missing.verified).toBe(false);
    // The request becomes readable: the miss was not remembered as a markerless reading.
    turns.thr_shared = { card: w.cards.in_progress.id };
    vi.setSystemTime(Date.now() + 2_000);
    const found = await w.read();
    expect(w.reasons(found)).toEqual({ in_progress: ["work"] });
    expect(found.unresolvedTaskIds).toEqual([]);
  } finally { vi.useRealTimers(); await host.harness.dispose(); }
});

it("keeps a valid matching focus when a separate interaction or queue read fails", async () => {
  const host = createFakePluginHost({ pluginId: "work-board" });
  try {
    const w = world(host);
    stubTurns(w.harness, { thr_shared: { card: w.cards.in_progress.id } });
    w.harness.sdk.stub("threads.interactions.list", (async () => { throw new Error("interactions unavailable"); }) as never);
    const result = await w.read();
    expect(w.reasons(result)).toEqual({ in_progress: ["work"] });
    expect(result.unresolvedTaskIds).toEqual([]);
  } finally { await host.harness.dispose(); }
});

it("treats focus facts as stale when a claim changes after they were sampled and before the count is computed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const host = createFakePluginHost({ pluginId: "work-board" });
  try {
    const w = world(host);
    stubTurns(w.harness, { thr_shared: { card: w.cards.in_progress.id } });
    w.harness.sdk.stub("threads.get", (async () => activeThread("thr_shared")) as never);
    const { facts, verified } = await readWorkFacts(w.bb, w.store, w.project.id);
    expect(facts.get(w.cards.in_progress.id)).toMatchObject({ working: true });
    expect(facts.get(w.cards.in_progress.id)!.valid!()).toBe(true);
    // A claim for another card lands between the read and the computation.
    await activityService(w.bb, w.store).start(w.cards.in_review.id, "thr_shared");
    expect(facts.get(w.cards.in_progress.id)!.valid!()).toBe(false);
    const stale = computeOccupancy(w.bb.storage.database(), w.project.id, facts, verified);
    // The stale view credits no card, and every card with a working link is reported unresolved rather than counted.
    expect(stale.holders).toEqual([]);
    expect(stale.verified).toBe(false);
    expect(stale.unresolvedTaskIds).toContain(w.cards.in_progress.id);
  } finally { vi.useRealTimers(); await host.harness.dispose(); }
});

it("does not reuse an accepted-turn read that began before a lifecycle event, even in flight", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const host = createFakePluginHost({ pluginId: "work-board" });
  try {
    const w = world(host);
    await registerLifecycle(w.bb, w.store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const turn = (id: string, card: string): FixtureTurn => ({ turnId: id, requestId: `r_${id}`, card });
    const turns: Record<string, FixtureTurn> = { thr_shared: turn("t1", w.cards.in_progress.id) };
    stubTurns(w.harness, turns);
    // The first read stalls inside its accepted-turn read; the thread then starts a new turn.
    w.harness.sdk.stub("threads.events.list", (async ({ types }: { types?: readonly string[] }) => {
      const current = turns.thr_shared!;
      if (first && types?.includes("turn/completed")) { first = false; await gate; return [{ type: "turn/input/accepted", seq: 10, scope: { kind: "turn", turnId: "t1" }, data: { clientRequestId: "r_t1" } }]; }
      if (types?.length === 1 && types[0] === "client/turn/requested") return [{ type: "client/turn/requested", seq: 9, data: { requestId: current.requestId, input: [{ type: "text", text: `<!-- work-board-task:${current.card} -->\nWork` }] } }];
      return [{ type: "turn/input/accepted", seq: 11, scope: { kind: "turn", turnId: current.turnId }, data: { clientRequestId: current.requestId } }];
    }) as never);
    const stalled = w.read();
    await vi.waitFor(() => expect(first).toBe(false));
    turns.thr_shared = turn("t2", w.cards.todo.id);
    await w.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_shared", status: "active" }) });
    // The shared thread answers lapse after a second; only the accepted-turn read is under test.
    vi.setSystemTime(Date.now() + 2_000);
    const fresh = w.read();
    release();
    const [old, current] = await Promise.all([stalled, fresh]);
    // The read that began under the old generation proves nothing about the new turn.
    expect(old.holders.filter((holder) => holder.reasons.includes("work")).map((holder) => holder.status)).not.toContain("todo");
    expect(current.holders.map((holder) => holder.status)).toEqual(["todo"]);
  } finally { vi.useRealTimers(); await host.harness.dispose(); }
});
