import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin, { CALL_MS, HOLD_MS, IDLE_MS, LOG_RETENTION_MS, WARM_MS } from "./server.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.useRealTimers(); });

const T0 = Date.parse("2026-11-14T12:00:00Z");
type Events = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>;
function providerTurn(at: number, { id = "good", text = "Seed context", status = "completed", compacted = false, limited = false, usage = 0 } = {}): Events {
  const scope = { kind: "turn", turnId: `turn_${id}` };
  const event = (type: string, data = {}) => ({ type, data, scope, createdAt: at });
  return [
    event("turn/completed", { status }),
    ...(compacted ? [event("thread/compacted")] : []),
    ...(limited ? [event("provider/error", { errorInfo: { httpStatusCode: 429, category: "rate-limit" } })] : []),
    event("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: usage } } }),
    event("item/completed", { item: { type: "agentMessage", text: "Fixture reply" } }),
    event("turn/input/accepted", { clientRequestId: `creq_${id}` }),
    { ...event("client/turn/requested", { requestId: `creq_${id}`, input: [{ type: "text", text }] }), scope: { kind: "thread" } },
  ] as Events;
}
async function setup({ used = 250_000 as number | null, window = 1_000_000, provider = "claude-code", status = "idle", archivedAt = null as string | null, getError = null as Error | null, events = providerTurn(T0 - IDLE_MS), seed = [] as readonly (readonly [string, unknown])[], settings = {} as Record<string, string | number> } = {}) {
  vi.useFakeTimers();
  let clock = T0;
  const now = () => clock;
  // queue: what bb.sdk.threads.queuedMessages.list returns for the thread.
  const state = { used, provider, status, archivedAt, events, timeline: null as Promise<void> | null, queue: [] as ReturnType<typeof makeQueueEntry>[] };
  const compact = vi.fn(async (_input: { threadId: string }): Promise<{ ok: true }> => ({ ok: true }));
  const listQueue = vi.fn(async () => state.queue);
  const reload = vi.fn(async (_input: { pluginId?: string }) => ({}));
  const listEvents = vi.fn<BbPluginApi["sdk"]["threads"]["events"]["list"]>(async ({ types, limit, afterSeq, beforeSeq }) =>
    state.events.map((event, index) => ({ ...event, seq: state.events.length - index }))
      .filter(event => (!types || types.includes(event.type)) && event.seq > Number(afterSeq ?? 0) && event.seq < Number(beforeSeq ?? Infinity))
      .slice(0, Number(limit ?? 100)));
  const host = createFakePluginHost({ pluginId: "idle-compact", settings, sdk: { plugins: { reload }, threads: {
    get: async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_missing") throw Object.assign(new Error("Thread not found"), { status: 404 });
      if (getError) throw getError;
      return makeThreadResponse({ id: threadId, projectId: "proj_a", status: state.status, providerId: state.provider, archivedAt: state.archivedAt } as any);
    },
    timeline: async () => (await state.timeline, { contextWindowUsage: { usedTokens: state.used, modelContextWindow: window, estimated: true } }) as any,
    compact,
    events: { list: listEvents },
    queuedMessages: { list: listQueue },
  }, projects: {
    get: async ({ projectId }: { projectId: string }) => {
      if (projectId === "proj_missing") throw Object.assign(new Error("Project not found"), { status: 404 });
      return { id: projectId };
    },
    list: async () => [{ id: "proj_a", name: "Alpha" }, { id: "proj_b", name: "Beta" }],
  } } as any });
  for (const [key, value] of seed) await host.bb.storage.kv.set(key, value as never);
  await plugin(host.bb, now);
  cleanups.push(() => host.harness.lifecycle.dispose());
  const thread = makeThreadResponse({ id: "thr_a", providerId: provider } as any);
  const advance = async (ms: number) => { clock += ms; await vi.advanceTimersByTimeAsync(ms); };
  const emit = (event: "thread.idle" | "thread.active" | "thread.failed" | "thread.archived" | "thread.deleted", error: string | null = null) => host.harness.behavior.emitThreadEvent(event, (event === "thread.idle" ? { thread, lastAssistantText: error } : event === "thread.failed" ? { thread, error } : { thread }) as any);
  // The next message reaching bb's dispatch, which runs the plugin's hook first.
  // hook() starts the decision without waiting for it, for a compact call that waits on the fake clock.
  const hook = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) => Promise.resolve(host.harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: { id: "thr_a", projectId: "proj_a", providerId: state.provider, status: state.status as never }, attempt: "start-turn", ...overrides })));
  const send = async (overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) => { const decision = await hook(overrides); await advance(0); return decision; };
  const reads = () => host.harness.sdk.callsTo("threads.queuedMessages.list").length;
  return { host, compact, reload, state, advance, emit, hook, send, reads, listQueue, listEvents, now, setClock: (ms: number) => { clock += ms; } };
}

it("compacts a large Claude Code thread after 50 minutes idle, once", async () => {
  const h = await setup();
  await h.emit("thread.idle");
  await h.advance(IDLE_MS - 1000);
  expect(h.compact).not.toHaveBeenCalled();
  await h.advance(1000);
  expect(h.compact).toHaveBeenCalledWith({ threadId: "thr_a" });
  // Compaction settles the thread idle again; the stale usage figure must not compact it twice.
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it.each([
  ["codex", 25],
  ["example-provider", 50],
] as const)("compacts a large below-share %s thread at its idle deadline", async (provider, minutes) => {
  const h = await setup({ used: 100_000, window: 872_000, provider });
  await h.emit("thread.idle");
  const delay = minutes * 60_000;
  expect((await status(h)).pending).toEqual({ thr_a: new Date(T0 + delay).toISOString() });
  await h.advance(delay - 1);
  expect(h.compact).not.toHaveBeenCalled();
  await h.advance(1);
  expect(h.compact).toHaveBeenCalledOnce();
  expect((await status(h)).pending).toEqual({});
});

it.each([
  [697_599, []],
  [697_600, ["thr_a"]],
] as const)("uses the reported 872,000-token window at %i tokens", async (used, beforeNextMessage) => {
  const h = await setup({ used, window: 872_000, provider: "codex" });
  await h.emit("thread.idle");
  await h.advance(0);
  expect((await status(h)).beforeNextMessage).toEqual(beforeNextMessage);
  expect(h.compact).not.toHaveBeenCalled();
});

it("logs an unsupported provider refusal and skips the same context on the next idle check", async () => {
  const h = await setup({ provider: "example-provider" });
  const info = vi.spyOn(h.host.bb.log, "info");
  h.compact.mockRejectedValueOnce(new Error("Provider does not support manual compaction"));
  await h.emit("thread.idle");
  await h.advance(IDLE_MS);
  expect(info).toHaveBeenCalledWith("Idle compact thr_a: skipped: provider example-provider cannot compact");
  await h.emit("thread.idle");
  await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledOnce();
});

it("cancels the timer when the thread goes active", async () => {
  const h = await setup();
  await h.emit("thread.idle"); await h.advance(IDLE_MS / 2);
  await h.emit("thread.active"); await h.advance(IDLE_MS);
  expect(h.compact).not.toHaveBeenCalled();
});

it.each([
  ["a small context", { used: 99_999 }],
  ["a thread that is no longer idle", { status: "active" }],
])("leaves %s alone", async (_name, options) => {
  const h = await setup(options);
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).not.toHaveBeenCalled();
});

it("skips a thread exempted with keep, and compacts it again after release", async () => {
  const h = await setup();
  expect((await h.host.harness.behavior.runCli(["keep"], { threadId: "thr_a" } as any)).exitCode).toBe(0);
  expect(JSON.parse((await h.host.harness.behavior.runCli(["status", "--json"])).stdout!)).toMatchObject({ kept: ["thr_a"], minTokens: 100_000 });
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).not.toHaveBeenCalled();
  await h.host.harness.behavior.runCli(["release", "thr_a"]);
  const refused = await h.host.harness.behavior.runCli(["keep", "thr_missing"]);
  expect(refused).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/Thread not found.*Pass an existing thread id/) });
  // A keep set from another thread is released only from that thread (or a terminal).
  const cli = h.host.harness.behavior.runCli;
  await cli(["keep", "thr_b"], { threadId: "thr_parent" } as any);
  expect(await cli(["release"], { threadId: "thr_b" } as any)).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/kept by thread thr_parent/) });
  expect((await cli(["release", "thr_b"], { threadId: "thr_parent" } as any)).exitCode).toBe(0);
  expect(JSON.parse((await cli(["status", "--json"])).stdout!).kept).toEqual([]);
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("skips a timer that fires late, after the cache went cold", async () => {
  const h = await setup();
  await h.emit("thread.idle");
  h.setClock(WARM_MS + 60_000); // the machine slept; the clock jumped but the timer had not fired
  await h.advance(IDLE_MS);
  expect(h.compact).not.toHaveBeenCalled();
});

it("reschedules an idle thread after a restart while its cache is still warm", async () => {
  const h = await setup();
  await h.emit("thread.idle"); await h.advance(IDLE_MS / 2);
  await h.host.harness.lifecycle.reload(bb => plugin(bb, () => Date.parse("2026-11-14T12:00:00Z") + IDLE_MS / 2));
  await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("restores a Codex deadline from an existing numeric idle timestamp", async () => {
  const h = await setup({ provider: "codex", seed: [["idle:thr_a", T0 - 20 * 60_000]] });
  const delay = 5 * 60_000;
  expect((await status(h)).pending).toEqual({ thr_a: new Date(T0 + delay).toISOString() });
  await h.advance(delay - 1);
  expect(h.compact).not.toHaveBeenCalled();
  await h.advance(1);
  expect(h.compact).toHaveBeenCalledOnce();
});

it.each([
  ["past the Codex deadline", { seed: [["idle:thr_a", T0 - 29 * 60_000 - 1]] }],
  ["active", { status: "active", seed: [["idle:thr_a", T0]] }],
  ["archived", { archivedAt: new Date(T0).toISOString(), seed: [["idle:thr_a", T0]] }],
] as const)("drops a persisted Codex idle period when the thread is %s", async (_case, options) => {
  const h = await setup({ provider: "codex", ...options });
  expect((await status(h)).pending).toEqual({});
  expect(await h.host.bb.storage.kv.get("idle:thr_a")).toBeFalsy();
  await h.advance(IDLE_MS);
  expect(h.compact).not.toHaveBeenCalled();
});

it("removes a missing thread's idle stamp but preserves it when the restore lookup fails", async () => {
  const h = await setup({
    getError: new Error("Thread lookup unavailable"),
    seed: [["idle:thr_missing", T0], ["idle:thr_a", T0]],
  });
  expect(await h.host.bb.storage.kv.get("idle:thr_missing")).toBeFalsy();
  expect(await h.host.bb.storage.kv.get("idle:thr_a")).toBe(T0);
  expect((await status(h)).pending).toEqual({});
  await h.advance(IDLE_MS);
  expect(h.compact).not.toHaveBeenCalled();
});

it("skips a live Codex timer waking past its deadline", async () => {
  const h = await setup({ provider: "codex" });
  await h.emit("thread.idle");
  h.setClock(4 * 60_000 + 1);
  await h.advance(25 * 60_000);
  expect(h.compact).not.toHaveBeenCalled();
  expect((await status(h)).pending).toEqual({});
});

it("does not compact when the thread goes active while the check waits on the SDK", async () => {
  const h = await setup();
  let release!: () => void;
  h.state.timeline = new Promise(resolve => { release = resolve; });
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  await h.emit("thread.active");
  release(); await h.advance(0);
  expect(h.compact).not.toHaveBeenCalled();
});

it("does not let a stale check touch a newer idle period", async () => {
  const h = await setup();
  let release!: () => void;
  h.state.timeline = new Promise(resolve => { release = resolve; });
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  await h.emit("thread.active"); await h.emit("thread.idle");
  h.state.timeline = null; release(); await h.advance(0);
  expect(h.compact).not.toHaveBeenCalled();
  expect(JSON.parse((await h.host.harness.behavior.runCli(["status", "--json"])).stdout!).pending).toHaveProperty("thr_a");
  await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("does not retry a failed compaction on the same usage", async () => {
  const h = await setup();
  h.compact.mockRejectedValueOnce(new Error("boom"));
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("never overlaps a compaction call that has not returned", async () => {
  const h = await setup();
  h.compact.mockImplementationOnce(() => new Promise(() => {}));
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  h.state.used = h.state.used! + 1000; // a later turn grew the context
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("treats the server refusing a thread that is no longer idle as a skip, not retried", async () => {
  const h = await setup();
  h.compact.mockRejectedValueOnce(new Error("Context can only be compacted while the thread is idle or errored"));
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

const WAIT = "Idle Compact is compacting the context first";
const retryRow = (id = "queued_retry") => ({ id, payload: { kind: "retry" as const, attempt: 1, reason: "overloaded", retryOfTurnRequestId: "turn_example" } });
const queueRow = (id: string, superseded = false) => makeQueueEntry({ threadId: "thr_a", ...retryRow(id), ...(superseded ? { waitingOn: { kind: "superseded" } as any } : {}) });
const failedNow = async (h: Awaited<ReturnType<typeof setup>>) => { h.state.status = "error"; await h.emit("thread.failed"); await h.advance(0); };
const set = (h: Awaited<ReturnType<typeof setup>>, key: "metric" | "thresholdTokens" | "thresholdPercent", value: string | number | null, projectId?: string) =>
  h.host.harness.behavior.callRpc("config.set", { ...(projectId && { projectId }), key, value });
const status = async (h: Awaited<ReturnType<typeof setup>>) => JSON.parse((await h.host.harness.behavior.runCli(["status", "--json"])).stdout!);

it("waits for marking during a queued retry and includes that wait in the hook deadline", async () => {
  const h = await setup({ status: "error" });
  const timeline = deferred();
  const call = deferred();
  h.state.timeline = timeline.promise.then(() => undefined);
  h.compact.mockImplementationOnce(() => call.promise);
  h.state.queue = [queueRow("queued_retry")];
  const failure = h.emit("thread.failed");
  let answered = false;
  const decision = h.hook({ queuedMessages: [retryRow()] }).then(value => { answered = true; return value; });

  await h.advance(1_000);
  expect(answered).toBe(false);
  expect(h.compact).not.toHaveBeenCalled();
  timeline.resolve();
  await failure;
  await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
  await h.advance(CALL_MS - 1_001);
  expect(answered).toBe(false);
  await h.advance(1);
  expect(await decision).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + 1_000 + HOLD_MS });
  call.resolve();
  await h.advance(0);
});

it("proceeds with a warning when marking takes longer than two seconds", async () => {
  const h = await setup({ status: "error" });
  const warn = vi.spyOn(h.host.bb.log, "warn");
  const timeline = deferred();
  h.state.timeline = timeline.promise.then(() => undefined);
  const failure = h.emit("thread.failed");
  const decision = h.hook();
  await h.advance(2_000);
  expect(await decision).toEqual({ action: "proceed" });
  expect(h.compact).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("failure marking has not finished after 2 s"));

  timeline.resolve();
  await failure;
  expect(await h.send()).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledTimes(1);
});

const recoverySenders = [
  { sender: "work-board", name: "Work Board" },
  { sender: "agent-hub", name: "Agent Hub" },
  { sender: "slots", name: "Slots" },
  { sender: "ci-dashboard", name: "CI Dashboard" },
  { sender: "process-journal", name: "Process Journal" },
];

describe.each(recoverySenders)("$name recovery", ({ sender, name }) => {
  const VERIFY = `Idle Compact is verifying the ${name} retry queue`;
  const warning = `Compact thr_a: ${name} retry queue still unavailable; its message waits for verification`;
  const noticeRow = makeQueueEntry({ id: "queued_notice", threadId: "thr_a", originPluginId: sender });
  const inlineNotice = { originPluginId: sender };
  const queuedNotice = { queuedMessages: [noticeRow, { ...noticeRow, id: "queued_second_notice" }] };
  it.each([
    ["scheduled (inline)", inlineNotice, [{ state: "scheduled", sendAt: T0 + 1_000 }]],
    ["scheduled (queued)", queuedNotice, [{ state: "scheduled", sendAt: T0 + 1_000 }]],
    ["failed-retrying (inline)", inlineNotice, [{ state: "failed_retrying", sendAt: T0 + 1_000 }]],
    ["failed-retrying (queued)", queuedNotice, [{ state: "failed_retrying", sendAt: T0 + 1_000 }]],
    ["due (inline)", inlineNotice, [{ state: "scheduled", sendAt: T0 - 1 }]],
    ["due (queued)", queuedNotice, [{ state: "scheduled", sendAt: T0 - 1 }]],
    ["with no sendAt", queuedNotice, [{ state: "failed_retrying", sendAt: null }]],
    ["due alongside a future booking", queuedNotice, [
      { state: "failed_retrying", sendAt: T0 - 1 },
      { state: "scheduled", sendAt: T0 + 1_000 },
    ]],
  ] as const)("preserves the mark when the sender holds for a %s retry", async (_case, notice, bookings) => {
    const h = await setup({ status: "error" });
    const timeline = deferred();
    h.state.timeline = timeline.promise.then(() => undefined);
    h.state.queue = bookings.map((booking, index) =>
      makeQueueEntry({ threadId: "thr_a", ...retryRow(`queued_retry_${index}`), ...booking }));
    const failure = h.emit("thread.failed");
    expect(await h.send(notice)).toEqual({ action: "proceed" });
    timeline.resolve();
    await failure;
    expect(await h.send(notice)).toEqual({ action: "proceed" });
    expect(h.reads()).toBe(2);
    expect(h.compact).not.toHaveBeenCalled();
    expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeTruthy();

    h.state.queue = [];
    expect(await h.send(notice)).toMatchObject({ action: "wait" });
    expect(h.compact).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing or claimed outside the attempted batch", []],
    ["exhausted", [makeQueueEntry({ threadId: "thr_a", ...retryRow(), state: "failed_exhausted" })]],
    ["superseded", [queueRow("queued_retry", true)]],
    ["another thread's", [makeQueueEntry({ threadId: "thr_example", ...retryRow(), state: "scheduled" })]],
  ] as const)("compacts before a notice with a %s retry booking", async (_case, queue) => {
    const h = await setup();
    await failedNow(h);
    h.state.queue = [...queue];
    expect(await h.send(inlineNotice)).toMatchObject({ action: "wait" });
    expect(h.reads()).toBe(1);
    expect(h.compact).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another plugin", { originPluginId: "example-notices" }],
    ["mixed origins", { queuedMessages: [noticeRow, { ...noticeRow, id: "queued_other", originPluginId: "example-notices" }] }],
    ...recoverySenders.map(entry => entry.sender).filter(other => other !== sender).map(other => [
      `another recovery sender (${other})`,
      { queuedMessages: [noticeRow, { ...noticeRow, id: "queued_other", originPluginId: other }] },
    ] satisfies [string, Parameters<typeof makeMessageDispatchHookContext>[0]]),
    ["missing origin", { queuedMessages: [{ ...noticeRow, originPluginId: null }] }],
    ["a claimed retry in the batch with sender origin", {
      queuedMessages: [noticeRow, makeQueueEntry({ threadId: "thr_a", ...retryRow(), originPluginId: sender, state: "claimed" })],
    }],
    ["an inline retry", { initiator: "system" }],
    ["an owner message", { initiator: "user" }],
    ["an agent message", { initiator: "agent" }],
  ] satisfies [string, Parameters<typeof makeMessageDispatchHookContext>[0]][])("compacts before %s even with a booked retry", async (_case, context) => {
    const h = await setup();
    await failedNow(h);
    h.state.queue = [queueRow("queued_retry")];
    expect(await h.send(context)).toMatchObject({ action: "wait" });
    expect(h.reads()).toBe(0);
    expect(h.compact).toHaveBeenCalledTimes(1);
  });

  it("keeps normal idle, active and join-turn decisions for sender input", async () => {
    const h = await setup();
    await failedNow(h);
    h.state.queue = [queueRow("queued_retry")];
    expect(await h.send({ ...inlineNotice, attempt: "join-turn" })).toEqual({ action: "proceed" });
    h.state.status = "active";
    expect(await h.send(inlineNotice)).toEqual({ action: "proceed" });
    h.state.status = "idle";
    expect(await h.send(inlineNotice)).toMatchObject({ action: "wait" });
    expect(h.reads()).toBe(0);
  });

  it("preserves the mark while verifying a notice after a failed queue read", async () => {
    const h = await setup();
    await failedNow(h);
    h.listQueue.mockRejectedValueOnce(new Error("Queue unavailable"));
    expect(await h.send(inlineNotice)).toEqual({ action: "wait", reason: VERIFY, sendAt: T0 + 60_000 });
    expect(h.reads()).toBe(1);
    expect(h.compact).not.toHaveBeenCalled();
    expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeTruthy();
  });

  it.each([
    ["kept", { seed: [["keep:thr_a", true]] }],
    ["known-small", { used: 50_000 }],
  ] as const)("does not verify a notice on a %s thread without a mark", async (_case, options) => {
    const h = await setup(options);
    await failedNow(h);
    h.listQueue.mockRejectedValue(new Error("Queue unavailable"));
    expect(await h.send(inlineNotice)).toEqual({ action: "proceed" });
    expect(h.reads()).toBe(0);
    expect(h.compact).not.toHaveBeenCalled();
  });

  it("does not hold a notice whose failure mark was cleared during lookup", async () => {
    const h = await setup();
    await failedNow(h);
    const lookup = deferred();
    h.listQueue.mockImplementationOnce(async () => { await lookup.promise; return []; });
    const decision = h.hook(inlineNotice);
    await h.advance(0);
    expect(h.reads()).toBe(1);
    await h.host.harness.behavior.runCli(["keep", "thr_a"]);
    lookup.reject(new Error("Queue unavailable"));
    expect(await decision).toEqual({ action: "proceed" });
    expect(h.compact).not.toHaveBeenCalled();
  });

  it("waits for verification one second after a queue read stalls", async () => {
    const h = await setup();
    await failedNow(h);
    const lookup = deferred();
    h.listQueue.mockImplementationOnce(async () => { await lookup.promise; return []; });
    const decision = h.hook(queuedNotice);
    await h.advance(1_000);
    expect(await decision).toEqual({ action: "wait", reason: VERIFY, sendAt: T0 + 61_000 });
    expect(h.compact).not.toHaveBeenCalled();
    expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeTruthy();
    lookup.resolve();
  });

  it("charges a successful queue read to the hook budget", async () => {
    const h = await setup();
    await failedNow(h);
    const call = deferred();
    const lookup = deferred();
    h.compact.mockImplementationOnce(() => call.promise);
    h.listQueue.mockImplementationOnce(async () => { await lookup.promise; return []; });
    let answered = false;
    const decision = h.hook(inlineNotice).then(value => { answered = true; return value; });
    await h.advance(999);
    expect(h.compact).not.toHaveBeenCalled();
    lookup.resolve();
    await h.advance(0);
    expect(h.compact).toHaveBeenCalledTimes(1);
    await h.advance(CALL_MS - 1_000);
    expect(answered).toBe(false);
    await h.advance(1);
    expect(await decision).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + 999 + HOLD_MS });
    call.resolve();
    await h.advance(0);
  });

  it("warns every five minutes and keeps verifying through reload until the queue is readable", async () => {
    const h = await setup();
    const warn = vi.spyOn(h.host.bb.log, "warn");
    await failedNow(h);
    h.listQueue.mockRejectedValue(new Error("Queue unavailable"));
    for (let minute = 0; minute <= 20; minute++) {
      expect(await h.send(inlineNotice)).toEqual({ action: "wait", reason: VERIFY, sendAt: h.now() + 60_000 });
      expect(warn.mock.calls.filter(([line]) => line === warning)).toHaveLength(Math.floor(minute / 5));
      await h.advance(60_000);
    }
    expect(h.compact).not.toHaveBeenCalled();

    h.listQueue.mockResolvedValueOnce([queueRow("queued_retry")]);
    expect(await h.send(inlineNotice)).toEqual({ action: "proceed" });
    await h.advance(5 * 60_000);
    expect(await h.send(inlineNotice)).toMatchObject({ action: "wait", reason: VERIFY });
    expect(warn.mock.calls.filter(([line]) => line === warning)).toHaveLength(4);

    const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now));
    const hook = next.harness.registrations.hooks["message.dispatch"]!;
    const notice = makeMessageDispatchHookContext({ ...inlineNotice, thread: { id: "thr_a", status: "error" }, attempt: "start-turn" });
    await h.advance(60 * 60_000);
    expect(await hook(notice)).toEqual({ action: "wait", reason: VERIFY, sendAt: h.now() + 60_000 });
    expect(await next.bb.storage.kv.get("failed:thr_a")).toBeTruthy();
    h.listQueue.mockResolvedValueOnce([queueRow("queued_retry")]);
    expect(await hook(notice)).toEqual({ action: "proceed" });
    expect(h.compact).not.toHaveBeenCalled();
    h.listQueue.mockResolvedValueOnce([]);
    expect(await hook(notice)).toEqual({ action: "wait", reason: WAIT, sendAt: h.now() + HOLD_MS });
    expect(h.compact).toHaveBeenCalledTimes(1);
  });

  it("keeps the mark if compaction is rate-limited after verification confirms no retry", async () => {
    const h = await setup();
    await failedNow(h);
    h.listQueue.mockRejectedValueOnce(new Error("Queue unavailable"));
    expect(await h.send(queuedNotice)).toMatchObject({ reason: VERIFY });
    await h.advance(60_000);
    h.compact.mockRejectedValueOnce(Object.assign(new Error("Too Many Requests"), { status: 429 }));
    expect(await h.send(queuedNotice)).toEqual({ action: "proceed" });
    expect(h.compact).toHaveBeenCalledTimes(1);
    expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeTruthy();
  });

  it.each([
    ["thread.active", "success"],
    ["thread.active", "failure"],
    ["thread.idle", "success"],
    ["thread.idle", "failure"],
  ] as const)("rechecks a stale %s / %s without changing the new verification warning", async (event, outcome) => {
    const h = await setup();
    const warn = vi.spyOn(h.host.bb.log, "warn");
    await failedNow(h);
    h.listQueue.mockRejectedValue(new Error("Queue unavailable"));
    expect(await h.send(inlineNotice)).toMatchObject({ reason: VERIFY });
    await h.advance(60_000);
    const lookup = deferred();
    h.listQueue.mockImplementationOnce(async () => { await lookup.promise; return []; });
    const decision = h.hook(queuedNotice);
    await h.advance(0);
    h.state.status = event === "thread.active" ? "active" : "idle";
    await h.emit(event);

    await failedNow(h);
    expect(await h.send(queuedNotice)).toMatchObject({ reason: VERIFY, sendAt: h.now() + 60_000 });
    const mark = await h.host.bb.storage.kv.get("failed:thr_a");
    await h.advance(200);
    if (outcome === "success") lookup.resolve();
    else lookup.reject(new Error("Queue unavailable"));
    expect(await decision).toEqual({ action: "wait", reason: VERIFY, sendAt: h.now() + 1_000 });
    expect(await h.host.bb.storage.kv.get("failed:thr_a")).toEqual(mark);
    expect(h.compact).not.toHaveBeenCalled();

    await h.advance(5 * 60_000 - 200);
    expect(await h.send(queuedNotice)).toMatchObject({ reason: VERIFY });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      warning);
  });

  it.each([
    ["thread.archived", "success"],
    ["thread.archived", "failure"],
    ["thread.deleted", "success"],
    ["thread.deleted", "failure"],
  ] as const)("rechecks a read returning %s / %s against the new thread state", async (event, outcome) => {
    const h = await setup();
    await failedNow(h);
    const lookup = deferred();
    h.listQueue.mockImplementationOnce(async () => { await lookup.promise; return []; });
    const decision = h.hook(queuedNotice);
    await h.advance(0);
    await h.emit(event);
    if (outcome === "success") lookup.resolve();
    else lookup.reject(new Error("Queue unavailable"));
    expect(await decision).toEqual({ action: "wait", reason: VERIFY, sendAt: h.now() + 1_000 });
    expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeFalsy();
    expect(h.compact).not.toHaveBeenCalled();
    expect(await h.send(queuedNotice)).toEqual({ action: "proceed" });
    expect(h.reads()).toBe(1);
  });
});

const agentHubRow = makeQueueEntry({ id: "queued_agent_hub", threadId: "thr_a", originPluginId: "agent-hub" });
const agentHubDraftWait = { kind: "plugin", pluginId: "agent-hub", reason: "Draft" } as const;
it.each([
  ["explicit Draft submission", {
    originPluginId: "agent-hub", experimental_submission: { pluginId: "agent-hub", data: { kind: "draft" } },
  }],
  ["queued Draft at the head", {
    queuedMessages: [{ ...agentHubRow, waitingOn: agentHubDraftWait }],
  }],
] satisfies [string, Parameters<typeof makeMessageDispatchHookContext>[0]][])("applies ordinary compaction to an Agent Hub %s", async (_case, input) => {
  const h = await setup();
  await failedNow(h);
  h.state.queue = [queueRow("queued_retry")];
  expect(await h.send(input)).toMatchObject({ action: "wait", reason: WAIT });
  expect(h.reads()).toBe(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it.each([
  ["a queued recovery wait", {
    queuedMessages: [{ ...agentHubRow, waitingOn: { ...agentHubDraftWait, reason: "Waiting for the thread to recover" } }],
  }],
  ["a queued verification wait", {
    queuedMessages: [{ ...agentHubRow, waitingOn: { ...agentHubDraftWait, reason: "Checking whether a retry is booked" } }],
  }],
  ["a Draft wait from another plugin", {
    queuedMessages: [{ ...agentHubRow, waitingOn: { ...agentHubDraftWait, pluginId: "work-board" } }],
  }],
  ["a Draft wait after the head", {
    queuedMessages: [agentHubRow, { ...agentHubRow, id: "queued_draft", waitingOn: agentHubDraftWait }],
  }],
  ["a Draft submission from another plugin", {
    originPluginId: "agent-hub", experimental_submission: { pluginId: "work-board", data: { kind: "draft" } },
  }],
] satisfies [string, Parameters<typeof makeMessageDispatchHookContext>[0]][])("uses Agent Hub recovery for %s", async (_case, input) => {
  const h = await setup();
  await failedNow(h);
  h.state.queue = [queueRow("queued_retry")];
  expect(await h.send(input)).toEqual({ action: "proceed" });
  expect(h.reads()).toBe(1);
  expect(h.compact).not.toHaveBeenCalled();
});

it("keeps Work Board and Agent Hub verification warnings independent for the same thread", async () => {
  const h = await setup();
  const warn = vi.spyOn(h.host.bb.log, "warn");
  await failedNow(h);
  const workBoard = { originPluginId: "work-board" };
  const agentHub = { originPluginId: "agent-hub" };
  h.listQueue.mockRejectedValue(new Error("Queue unavailable"));
  expect(await h.send(workBoard)).toMatchObject({ action: "wait" });
  await h.advance(60_000);
  expect(await h.send(agentHub)).toMatchObject({ action: "wait" });
  await h.advance(4 * 60_000);
  expect(await h.send(workBoard)).toMatchObject({ action: "wait" });
  expect(await h.send(agentHub)).toMatchObject({ action: "wait" });
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    "Compact thr_a: Work Board retry queue still unavailable; its message waits for verification");
  h.listQueue.mockResolvedValueOnce([queueRow("queued_retry")]);
  expect(await h.send(workBoard)).toEqual({ action: "proceed" });
  await h.advance(60_000);
  expect(await h.send(agentHub)).toMatchObject({ action: "wait" });
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenLastCalledWith(
    "Compact thr_a: Agent Hub retry queue still unavailable; its message waits for verification");
  expect(h.compact).not.toHaveBeenCalled();
});

it("proceeds if automatic compaction was turned off after the failure was marked", async () => {
  const h = await setup();
  await failedNow(h);
  await h.host.harness.setSettings({ enabled: false });
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).not.toHaveBeenCalled();
});

it("compacts a failed thread inside the hook, before its next message runs, not when it fails", async () => {
  const h = await setup({ used: 800_000 });
  const info = vi.spyOn(h.host.bb.log, "info");
  await failedNow(h);
  expect(h.compact).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledWith("Compact thr_a: failed; checking idle age and context before its next message (800000 tokens)");
  expect(await status(h)).toMatchObject({ failedBeforeNextMessage: ["thr_a"], beforeNextMessage: [] });
  expect((await h.host.harness.behavior.runCli(["status"])).stdout).toContain("after a failure, before next message: thr_a");
  const call = deferred();
  h.compact.mockImplementationOnce(() => call.promise);
  let answered = false;
  const decision = h.hook().then(value => { answered = true; return value; });
  await h.advance(100);
  // The hook answers only once bb has accepted the compaction, while the dispatched rows are still claimed.
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(answered).toBe(false);
  call.resolve();
  expect(await decision).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + HOLD_MS });
  expect(await status(h)).toMatchObject({ failedBeforeNextMessage: ["thr_a"] });
  h.state.status = "idle";
  await h.emit("thread.idle");
  await h.advance(0);
  expect(await status(h)).toMatchObject({ failedBeforeNextMessage: [] });
});

it.each(["claude-code", "codex"])("holds a failed %s thread's next message until its compaction ends, then lets it run", async provider => {
  const h = await setup({ provider });
  const info = vi.spyOn(h.host.bb.log, "info");
  await failedNow(h);
  expect(h.compact).not.toHaveBeenCalled();
  h.setClock(60_000); // the message comes a minute later
  expect(await h.send()).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + 60_000 + HOLD_MS });
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith("Compact thr_a: compaction after its failure accepted; its message waits until it ends, at most 5 min");
  expect((await h.host.harness.behavior.callRpc("compactions.list", {}) as any).items).toEqual([expect.objectContaining({ trigger: "failure", usedTokensBefore: 250_000, contextWindow: 1_000_000 })]);
  expect(await h.send()).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + 60_000 + HOLD_MS }); // re-attempted before the compaction ends
  h.state.status = "idle"; await h.emit("thread.active"); await h.emit("thread.idle"); // the compaction turn ends
  expect(info).toHaveBeenCalledWith("Compact thr_a: its compaction turn ended; no check until the next turn");
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(1);
  // A message that is not a retry needs no check of the queue.
  expect(h.reads()).toBe(0);
  expect(await h.host.bb.storage.kv.get("held:thr_a")).toBeFalsy();
});

it("holds queued and inline retries without auditing rows that cannot be listed at acceptance", async () => {
  const h = await setup();
  const warn = vi.spyOn(h.host.bb.log, "warn"), info = vi.spyOn(h.host.bb.log, "info");
  await failedNow(h);
  expect(await h.send({ initiator: "system", queuedMessages: [retryRow()] })).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith("Compact thr_a: compaction after its failure accepted; its retry waits until it ends, at most 5 min");
  expect(h.reads()).toBe(0);
  expect(warn).not.toHaveBeenCalled();
  expect(await h.host.bb.storage.kv.get("held:thr_a")).toBeFalsy();
  h.state.status = "idle"; await h.emit("thread.active"); await h.emit("thread.idle");
  // An inline retry (bb's resume after a restart) gets its row only after the hook answers: nothing to check.
  await failedNow(h);
  expect(await h.send({ initiator: "system" })).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledTimes(2);
  expect(h.reads()).toBe(0);
  expect(await h.host.bb.storage.kv.get("held:thr_a")).toBeFalsy();
  expect(h.host.harness.sdk.callsTo("threads.send")).toEqual([]);
});

it.each([
  ["a known small context", 50_000, "Compact thr_a: failed; skipped: 50000 tokens, below 100000"],
  ["a reading of 0", 0, "Compact thr_a: failed; checking idle age and context before its next message (unknown tokens)"],
  ["no reading", null, "Compact thr_a: failed; checking idle age and context before its next message (unknown tokens)"],
  ["a large context", 900_000, "Compact thr_a: failed; checking idle age and context before its next message (900000 tokens)"],
])("marks a failed thread with %s only when it is not known to be small", async (_name, used, line) => {
  const h = await setup({ used });
  const info = vi.spyOn(h.host.bb.log, "info");
  await failedNow(h);
  expect(info).toHaveBeenCalledWith(line);
  expect((await status(h)).failedBeforeNextMessage).toEqual(line.includes("skipped") ? [] : ["thr_a"]);
  expect(h.compact).not.toHaveBeenCalled();
  expect(await h.send()).toMatchObject({ action: used === 900_000 ? "wait" : "proceed" });
});

it.each([["claude-code", IDLE_MS], ["codex", 25 * 60_000]] as const)("checks the %s idle boundary when the failed thread's next send reaches the hook", async (provider, delay) => {
  const h = await setup({ used: 100_000, provider, events: providerTurn(T0 - delay + 1) });
  await failedNow(h);
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).not.toHaveBeenCalled();
  await h.advance(1);
  expect(await h.send()).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledOnce();
});

it.each([T0, T0 - IDLE_MS])("allows the near-full rule independently of the age and minimum", async lastProviderAt => {
  const h = await setup({ used: 85_000, window: 100_000, events: providerTurn(lastProviderAt) });
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait" });
});

it("does not let BB input acceptance on pool 429s or failed compactions move the provider clock", async () => {
  const h = await setup({ events: [
    ...providerTurn(T0, { id: "compact", text: "/compact" }),
    ...providerTurn(T0 - 20_000, { id: "pool", status: "failed", limited: true }),
    ...providerTurn(T0 - IDLE_MS, { usage: 150_000 }),
  ] });
  await failedNow(h);
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toMatchObject({ lastProviderAt: T0 - IDLE_MS });
  expect(await h.send()).toMatchObject({ action: "wait" });
});

it("preserves verified age across failed turns without new provider activity", async () => {
  const h = await setup({ events: providerTurn(T0 - IDLE_MS + 1) });
  await failedNow(h);
  expect(await h.send()).toEqual({ action: "proceed" });
  await h.advance(1);
  h.state.events = providerTurn(T0 + 1, { id: "pool", status: "failed", limited: true });
  await h.emit("thread.failed");
  expect(await h.send()).toMatchObject({ action: "wait" });
});

it.each([false, true])("uses the historical size only if it still describes the context (reset: %s)", async reset => {
  const context = { at: T0 - IDLE_MS, usedTokens: 110_000, contextWindow: 1_000_000 };
  const resetEvent = { type: "thread/context/cleared", scope: { kind: "thread" }, createdAt: T0 - 1, data: {} } as Events[number];
  const h = await setup({ used: 0, events: [...(reset ? [resetEvent] : []), ...providerTurn(context.at)], seed: [["context:thr_a", context]] });
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: reset ? "proceed" : "wait" });
});

it("finds the last provider activity when a turn has more than 100 tool items", async () => {
  const [stop, usage, output, ...start] = providerTurn(T0 - IDLE_MS);
  const tools = Array.from({ length: 160 }, () => ({ ...output, data: { item: { type: "toolCall" } } }) as Events[number]);
  const h = await setup({ used: 100_000, events: [stop, usage, output, ...tools, ...start] });
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait" });
});

it("does not trust a positive stale context projection after a successful compaction", async () => {
  const at = T0 - IDLE_MS;
  const h = await setup({ used: 250_000, events: providerTurn(at, { text: "/compact", compacted: true }),
    seed: [["context:thr_a", { at: at - 1, usedTokens: 250_000, contextWindow: 1_000_000 }]] });
  await failedNow(h);
  expect(await h.host.bb.storage.kv.get("context:thr_a")).toBeFalsy();
  expect(await h.send()).toEqual({ action: "proceed" });
});

it("keeps the near-full rule when reading history fails", async () => {
  const h = await setup({ used: 850_000 });
  h.listEvents.mockRejectedValue(new Error("History temporarily unavailable"));
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait" });
});

it("finds the last provider activity after multiple ordinary failures without usage", async () => {
  const failedTurns = Array.from({ length: 8 }, (_, index) => providerTurn(T0 - index, { id: `failed_${index}`, status: "failed" })).flat();
  const h = await setup({ used: 100_000, events: [...failedTurns, ...providerTurn(T0 - IDLE_MS)] });
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait" });
});

it("does not refresh the provider clock on an API error presented as ordinary output", async () => {
  const error = providerTurn(T0, { id: "error" }).map(event =>
    event.type === "item/completed" ? { ...event, data: { ...event.data, item: { type: "agentMessage", text: "API Error: Request rejected (429)" } } } as Events[number] : event);
  const h = await setup({ events: [...error, ...providerTurn(T0 - IDLE_MS)] });
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait" });
});

it.each(["ordinary", "compaction"])("replaces stale idle age after a successful %s", async kind => {
  const h = await setup({ events: providerTurn(T0 - IDLE_MS + 1) });
  await failedNow(h);
  expect(await h.send()).toEqual({ action: "proceed" });
  await h.advance(1);
  h.state.status = "idle";
  const success = providerTurn(T0 + 1, kind === "compaction" ? { id: "compact", text: "/compact", compacted: true } : { id: "new" });
  h.state.events = success;
  await h.emit("thread.idle");
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeFalsy();
  await failedNow(h);
  expect(await h.send()).toEqual({ action: "proceed" });
});

it.each([undefined, T0 - IDLE_MS])("restores a failure mark with provider activity at %s", async lastProviderAt => {
  const h = await setup({ status: "error", seed: [["failed:thr_a", { at: T0, usedTokens: 100_000, contextWindow: 1_000_000, lastProviderAt }]] });
  expect(await h.send()).toMatchObject({ action: lastProviderAt === undefined ? "proceed" : "wait" });
});

it("does not mark a failed thread when turned off or kept", async () => {
  const h = await setup();
  const info = vi.spyOn(h.host.bb.log, "info");
  await h.host.harness.setSettings({ enabled: false });
  await failedNow(h);
  expect(info).toHaveBeenCalledWith("Compact thr_a: failed; skipped: turned off");
  await h.host.harness.setSettings({ enabled: true });
  await h.host.harness.behavior.runCli(["keep", "thr_a"]);
  await failedNow(h);
  expect(info).toHaveBeenCalledWith("Compact thr_a: failed; skipped: keeps its full context");
  expect((await status(h)).failedBeforeNextMessage).toEqual([]);
  expect(await h.send()).toEqual({ action: "proceed" });
});

it("answers at 9.5 s when the compact call is slow, and logs a held retry its late acceptance superseded, re-sending nothing", async () => {
  const h = await setup();
  const warn = vi.spyOn(h.host.bb.log, "warn"), info = vi.spyOn(h.host.bb.log, "info");
  await failedNow(h);
  const call = deferred();
  h.compact.mockImplementationOnce(() => call.promise);
  const decision = h.hook({ initiator: "system", queuedMessages: [retryRow()] });
  await h.advance(CALL_MS - 1);
  expect(info).not.toHaveBeenCalledWith(expect.stringContaining("has not returned"));
  await h.advance(1);
  expect(await decision).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + HOLD_MS });
  expect(info).toHaveBeenCalledWith("Compact thr_a: the compact call has not returned after 9.5 s; its retry waits for it");
  expect(await h.host.bb.storage.kv.get("held:thr_a")).toEqual({ rows: ["queued_retry"], until: T0 + HOLD_MS });
  // bb accepts it at 10 s; the retry row, queued again by then, is superseded.
  h.state.queue = [queueRow("queued_retry", true)];
  await h.advance(500); call.resolve(); await h.advance(0);
  expect((await h.host.harness.behavior.callRpc("compactions.list", {}) as any).items).toEqual([expect.objectContaining({ trigger: "failure", at: T0 + 10_000 })]);
  expect(warn).toHaveBeenCalledWith("Compact thr_a: its held retry queued_retry is superseded after its compaction was accepted; the thread may not resume on its own");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(await h.host.bb.storage.kv.get("held:thr_a")).toBeFalsy();
  expect(h.host.harness.sdk.callsTo("threads.send")).toEqual([]);
});

it.each([
  ["a held row that is gone", [] as string[], { initiator: "system" as const, queuedMessages: [retryRow()] }, "its held retry queued_retry is gone"],
  ["an inline retry with no live retry row", ["superseded"], { initiator: "system" as const }, "its held retry inline is gone"],
  ["a held row still live", ["live"], { initiator: "system" as const, queuedMessages: [retryRow()] }, null],
])("after a late acceptance, logs %s accordingly", async (_name, queue, overrides, line) => {
  const h = await setup();
  const warn = vi.spyOn(h.host.bb.log, "warn");
  await failedNow(h);
  const call = deferred();
  h.compact.mockImplementationOnce(() => call.promise);
  const decision = h.hook(overrides);
  await h.advance(CALL_MS);
  expect(await decision).toMatchObject({ action: "wait" });
  h.state.queue = queue.map(kind => queueRow("queued_retry", kind === "superseded"));
  call.resolve(); await h.advance(0);
  expect(h.reads()).toBe(1);
  if (line) expect(warn).toHaveBeenCalledWith(`Compact thr_a: ${line} after its compaction was accepted; the thread may not resume on its own`);
  else expect(warn).not.toHaveBeenCalled();
});

it("releases the message when a slow compact call is refused later, without a check or a new mark", async () => {
  const h = await setup();
  const warn = vi.spyOn(h.host.bb.log, "warn");
  await failedNow(h);
  const call = deferred();
  h.compact.mockImplementationOnce(() => call.promise);
  const decision = h.hook({ initiator: "system", queuedMessages: [retryRow()] });
  await h.advance(CALL_MS);
  expect(await decision).toMatchObject({ action: "wait" });
  const base = h.host.harness.recheckCount;
  call.reject(new Error("Provider does not support context compaction")); await h.advance(0);
  expect(h.host.harness.recheckCount).toBeGreaterThan(base);
  expect(warn).toHaveBeenCalledWith("Compact thr_a: compaction after its failure refused: Provider does not support context compaction; its retry runs uncompacted");
  expect(h.reads()).toBe(0);
  expect(await h.host.bb.storage.kv.get("held:thr_a")).toBeFalsy();
  expect(await h.host.bb.storage.kv.get("own:thr_a")).toBeFalsy();
  expect((await status(h)).failedBeforeNextMessage).toEqual([]);
  expect(await h.send()).toEqual({ action: "proceed" });
});

it("lets the message run at once when bb refuses the compaction, and does not mark again when the compaction turn fails", async () => {
  const h = await setup();
  const warn = vi.spyOn(h.host.bb.log, "warn"), info = vi.spyOn(h.host.bb.log, "info");
  await failedNow(h);
  h.compact.mockRejectedValueOnce(new Error("Provider does not support manual context compaction"));
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(warn).toHaveBeenCalledWith("Compact thr_a: compaction after its failure refused: Provider does not support manual context compaction; its message runs uncompacted");
  expect(await h.host.bb.storage.kv.get("own:thr_a")).toBeFalsy();
  expect((await status(h)).failedBeforeNextMessage).toEqual([]);
  expect(await h.send()).toEqual({ action: "proceed" });
  // Failed again; this time the compaction is accepted, and its own turn fails (the provider is still down).
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait" });
  const base = h.host.harness.recheckCount;
  await failedNow(h);
  expect(info).toHaveBeenCalledWith("Compact thr_a: its compaction turn failed; releasing what waited on it");
  expect(h.host.harness.recheckCount).toBeGreaterThan(base);
  expect((await status(h)).failedBeforeNextMessage).toEqual([]);
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(2);
});

const limitRejection = () => Object.assign(new Error("Too Many Requests"), { status: 429 });

it("keeps the mark on a rate-limited request and persists it across reload", async () => {
  const h = await setup();
  await failedNow(h);
  h.compact.mockRejectedValueOnce(limitRejection());
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeTruthy();
  expect(await h.host.bb.storage.kv.get("own:thr_a")).toBeFalsy();
  const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now));
  const hook = next.harness.registrations.hooks["message.dispatch"]!;
  expect(await hook(makeMessageDispatchHookContext({ thread: { id: "thr_a", status: "error" }, attempt: "start-turn" }))).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledTimes(2);
});

it("releases the held dispatch once when a slow compact request is rate limited", async () => {
  const h = await setup();
  await failedNow(h);
  const call = deferred();
  h.compact.mockImplementationOnce(() => call.promise);
  const queuedMessages = [retryRow()];
  const decision = h.hook({ queuedMessages });
  await h.advance(CALL_MS);
  expect(await decision).toMatchObject({ action: "wait" });
  const base = h.host.harness.recheckCount;
  call.reject(limitRejection());
  await h.advance(0);
  expect(h.host.harness.recheckCount).toBeGreaterThan(base);
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeTruthy();
  expect(await h.host.bb.storage.kv.get("held:thr_a")).toBeFalsy();
  expect(await h.send({ queuedMessages })).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(await h.send()).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledTimes(2);
});

it.each([
  "Provider rejected the turn (rate-limit, HTTP 429)",
  "Provider rejected the turn (rate-limit)",
  "Provider rejected the turn (unknown, HTTP 429)",
])("retains the mark after a compaction turn fails with %s", async error => {
  const h = await setup();
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait" });
  h.state.status = "active";
  await h.emit("thread.active");
  h.state.status = "error";
  const base = h.host.harness.recheckCount;
  await h.emit("thread.failed", error);
  await h.advance(0);
  expect(h.host.harness.recheckCount).toBeGreaterThan(base);
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeTruthy();

  h.state.queue = [queueRow("queued_retry")];
  expect(await h.send({ originPluginId: "work-board" })).toEqual({ action: "proceed" });
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(await h.send()).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledTimes(2);
});

const POOL_WAIT = "Idle Compact is waiting for an Account Pooler account to compact the context";
const poolDiagnostic = (retryAt: number) => `No Account Pooler account is currently eligible. Next account is expected to be available at ${new Date(retryAt).toISOString()} (in 60 seconds).`;
const compactError = (retryAt: number) => `Error during compaction: API Error: Request rejected (429) · ${poolDiagnostic(retryAt)}`;
const retryDispatch = { initiator: "system" as const, queuedMessages: [retryRow()] };
function compactStopEvents(at: number, error: string, { command = "/compact", success = false } = {}) {
  const event = (type: string, data = {}) => ({ type, data, createdAt: at });
  return [
    event("turn/completed", { status: "completed" }),
    event("item/completed", { item: { type: "agentMessage", text: error } }),
    ...(success ? [event("thread/compacted")] : []),
    event("client/turn/requested", { input: [{ type: "text", text: command }] }),
  ] as Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>;
}

it("retains the original automatic retry through a completed pool 429 and compacts on its next claim", async () => {
  const h = await setup();
  const retryAt = T0 + 60_000;
  await failedNow(h);
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + HOLD_MS });
  expect(h.compact).toHaveBeenCalledOnce();
  h.state.status = "idle";
  const text = compactError(retryAt);
  h.listEvents.mockResolvedValueOnce(compactStopEvents(T0, text));
  await h.emit("thread.idle", text);
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toMatchObject({ retryAt });
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: POOL_WAIT, sendAt: retryAt });

  await h.advance(60_000);
  expect(h.compact).toHaveBeenCalledOnce();
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: WAIT, sendAt: retryAt + 2_000 });
  expect(h.compact).toHaveBeenCalledTimes(2);
  expect(await h.send(retryDispatch)).toMatchObject({ action: "wait", reason: WAIT });
  await h.emit("thread.idle");
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeFalsy();
  expect(await h.send(retryDispatch)).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(2);
  expect(h.host.harness.sdk.callsTo("threads.queuedMessages.create")).toHaveLength(0);
  expect(h.host.harness.sdk.callsTo("threads.queuedMessages.delete")).toHaveLength(0);
});

it("keeps ordinary queue rows behind the original retry when the pool reset comes first", async () => {
  const h = await setup();
  await failedNow(h);
  const retryAt = T0 + 60_000;
  h.compact.mockRejectedValueOnce(Object.assign(new Error(poolDiagnostic(retryAt)), { status: 429 }));
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: POOL_WAIT, sendAt: retryAt });
  h.state.queue = [makeQueueEntry({ threadId: "thr_a", ...retryRow(), sendAt: retryAt + 30_000 })];
  await h.advance(60_000);
  expect(await h.send()).toEqual({ action: "wait", reason: "Idle Compact is waiting for the booked retry to compact the context", sendAt: retryAt + 60_000 });
  expect(h.compact).toHaveBeenCalledOnce();
  await h.advance(30_000);
  h.state.queue = [];
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: WAIT, sendAt: h.now() + 2_000 });
  await h.advance(2_000);
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: WAIT, sendAt: h.now() + 2_000 });
  expect(await h.send()).toMatchObject({ action: "wait", reason: WAIT, sendAt: retryAt + 30_000 + HOLD_MS });
  h.state.queue = [queueRow("queued_retry")];
  await h.emit("thread.idle");
  expect(await h.send()).toMatchObject({ action: "wait", reason: "Idle Compact is letting the compacted retry run first" });
  expect(await h.send(retryDispatch)).toEqual({ action: "proceed" });
  h.state.queue = [];
  await h.emit("thread.active");
  expect(await h.host.bb.storage.kv.get("retry-release:thr_a")).toBeFalsy();
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(2);
});

it("gives the compacted retry a full claim window after a long compaction", async () => {
  const h = await setup();
  await failedNow(h);
  h.compact.mockRejectedValueOnce(Object.assign(new Error(poolDiagnostic(T0 + 60_000)), { status: 429 }));
  await h.send(retryDispatch);
  await h.advance(60_000);
  expect(await h.send(retryDispatch)).toMatchObject({ action: "wait", reason: WAIT });
  await h.advance(HOLD_MS - 1);
  await h.emit("thread.idle");
  h.state.queue = [queueRow("queued_retry")];
  await h.advance(2);
  expect(await h.send()).toMatchObject({ action: "wait", reason: "Idle Compact is letting the compacted retry run first" });
  expect(await h.send(retryDispatch)).toEqual({ action: "proceed" });
});

it("restores the compacted retry's priority until the row is canceled or runs", async () => {
  const release = { rows: ["queued_retry"], until: T0 + HOLD_MS, ready: true };
  const h = await setup({ seed: [["retry-release:thr_a", release]] });
  h.state.queue = [queueRow("queued_retry")];
  expect(await h.send()).toMatchObject({ action: "wait", reason: "Idle Compact is letting the compacted retry run first" });
  h.state.queue = [queueRow("another_retry")];
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).not.toHaveBeenCalled();
});

it("attempts compaction on an ordinary dispatch when a booked retry cannot claim in time", async () => {
  const h = await setup();
  await failedNow(h);
  const retryAt = T0 + 60_000;
  h.compact.mockRejectedValueOnce(Object.assign(new Error(poolDiagnostic(retryAt)), { status: 429 }));
  await h.send(retryDispatch);
  h.state.queue = [makeQueueEntry({ threadId: "thr_a", ...retryRow(), sendAt: retryAt + 3_600_000 })];
  await h.advance(60_000 + HOLD_MS - 1);
  expect(await h.send()).toMatchObject({ action: "wait", sendAt: retryAt + HOLD_MS });
  expect(h.compact).toHaveBeenCalledOnce();
  await h.advance(1);
  expect(await h.send()).toMatchObject({ action: "wait", reason: WAIT });
  expect(h.compact).toHaveBeenCalledTimes(2);
});

it("uses the next ordinary dispatch when the booked pool retry was canceled", async () => {
  const h = await setup();
  await failedNow(h);
  h.compact.mockRejectedValueOnce(Object.assign(new Error(poolDiagnostic(T0 + 60_000)), { status: 429 }));
  await h.send(retryDispatch);
  h.state.queue = [queueRow("queued_retry")];
  await h.advance(60_000);
  h.listQueue.mockRejectedValueOnce(new Error("Queue temporarily unavailable"));
  expect(await h.send()).toMatchObject({ action: "wait", reason: "Idle Compact is checking the retry queue before compacting" });
  expect(h.compact).toHaveBeenCalledOnce();
  h.state.queue = [];
  expect(await h.send()).toMatchObject({ action: "wait", reason: WAIT });
  expect(h.compact).toHaveBeenCalledTimes(2);
});

it.each([
  ["an older compaction", T0 - 1, {}],
  ["an ordinary reply", T0, { command: "hello" }],
  ["a successful compaction", T0, { success: true }],
])("does not book a pool wait from %s", async (_label, time, options) => {
  const h = await setup();
  await failedNow(h);
  expect(await h.send(retryDispatch)).toMatchObject({ action: "wait" });
  h.state.status = "idle";
  const error = compactError(T0 + 60_000);
  h.listEvents.mockResolvedValueOnce(compactStopEvents(time, error, options));
  await h.emit("thread.idle", error);
  expect(await h.send(retryDispatch)).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledOnce();
});

it("keeps the original hold while the completed stop checks its recent events", async () => {
  const h = await setup();
  await failedNow(h);
  await h.send(retryDispatch);
  h.state.status = "idle";
  const retryAt = T0 + 60_000, error = compactError(retryAt);
  let finish!: (events: ReturnType<typeof compactStopEvents>) => void;
  h.listEvents.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const stop = h.emit("thread.idle", error);
  expect(await h.send(retryDispatch)).toMatchObject({ action: "wait", reason: WAIT });
  finish(compactStopEvents(T0, error));
  await stop;
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: POOL_WAIT, sendAt: retryAt });
});

it("answers with the pool reset if the completed stop arrives before compact acceptance returns", async () => {
  const h = await setup();
  await failedNow(h);
  const call = deferred();
  h.compact.mockImplementationOnce(() => call.promise);
  const decision = h.hook(retryDispatch);
  await h.advance(0);
  h.state.status = "idle";
  const retryAt = T0 + 60_000, error = compactError(retryAt);
  h.listEvents.mockResolvedValueOnce(compactStopEvents(T0, error));
  await h.emit("thread.idle", error);
  call.resolve();
  expect(await decision).toEqual({ action: "wait", reason: POOL_WAIT, sendAt: retryAt });
});

it.each(["", "2026-11-31T12:00:00.000Z", new Date(T0 - 1).toISOString()])("does not book a completed pool 429 with reset %s", async reset => {
  const h = await setup();
  await failedNow(h);
  await h.send(retryDispatch);
  h.state.status = "idle";
  const error = compactError(T0 + 60_000).replace(new Date(T0 + 60_000).toISOString(), reset);
  h.listEvents.mockResolvedValueOnce(compactStopEvents(T0, error));
  await h.emit("thread.idle", error);
  expect(await h.send(retryDispatch)).toEqual({ action: "proceed" });
});

it("uses a later pool reset after a refusal and a failed compaction turn", async () => {
  const h = await setup();
  await failedNow(h);
  const retryAt = T0 + 60_000, later = retryAt + 60_000;
  h.compact.mockRejectedValueOnce(Object.assign(new Error(poolDiagnostic(retryAt)), { status: 429 }));
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: POOL_WAIT, sendAt: retryAt });
  await h.advance(60_000);
  expect(await h.send(retryDispatch)).toMatchObject({ action: "wait", reason: WAIT });
  await h.emit("thread.failed", `${poolDiagnostic(later)} (rate-limit, HTTP 429)`);
  expect(await h.send(retryDispatch)).toEqual({ action: "wait", reason: POOL_WAIT, sendAt: later });
  await h.advance(60_000);
  h.compact.mockRejectedValueOnce(Object.assign(new Error(poolDiagnostic(later)), { status: 429 }));
  expect(await h.send(retryDispatch)).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(3);
});

it.each([0, 60_000])("restores a pool mark with %i ms elapsed since it was booked", async elapsed => {
  const h = await setup();
  await failedNow(h);
  const retryAt = T0 + 60_000;
  h.compact.mockRejectedValueOnce(Object.assign(new Error(poolDiagnostic(retryAt)), { status: 429 }));
  await h.send(retryDispatch);
  await h.advance(elapsed);
  const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now));
  const hook = next.harness.registrations.hooks["message.dispatch"]!;
  const context = makeMessageDispatchHookContext({ ...retryDispatch, thread: { id: "thr_a", status: "error", providerId: "claude-code" }, attempt: "start-turn" });
  const decision = await hook(context);
  expect(decision).toEqual(elapsed ? { action: "wait", reason: WAIT, sendAt: retryAt + 2_000 } : { action: "wait", reason: POOL_WAIT, sendAt: retryAt });
  expect(h.compact).toHaveBeenCalledTimes(elapsed ? 2 : 1);
});

it.each(["keep", "archive"])("drops the pool wait on %s", async action => {
  const h = await setup();
  await failedNow(h);
  h.compact.mockRejectedValueOnce(Object.assign(new Error(poolDiagnostic(T0 + 60_000)), { status: 429 }));
  await h.send(retryDispatch);
  if (action === "keep") await h.host.harness.behavior.runCli(["keep", "thr_a"]);
  else await h.emit("thread.archived");
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeFalsy();
  expect(await h.send(retryDispatch)).toEqual({ action: "proceed" });
});

it("drops a pending release when an ordinary turn starts through Send now", async () => {
  const h = await setup();
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait" });
  await h.emit("thread.failed", "Provider rejected the turn (rate-limit)");
  await h.advance(0);
  await h.emit("thread.active");
  expect(await h.send()).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledTimes(2);
});

it("lets the message go 5 minutes after the hold began if the compaction has not ended, logging that once", async () => {
  const h = await setup();
  const info = vi.spyOn(h.host.bb.log, "info");
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait", sendAt: T0 + HOLD_MS });
  await h.advance(HOLD_MS - 1);
  expect(await h.send()).toMatchObject({ action: "wait" });
  await h.advance(1);
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(await h.send()).toEqual({ action: "proceed" });
  const timeout = "Compact thr_a: released what waited on its compaction after 5 min; the compaction has not ended";
  expect(info.mock.calls.filter(([line]) => line === timeout)).toHaveLength(1);
  h.state.status = "idle"; await h.emit("thread.idle");
  expect(info).toHaveBeenCalledWith("Compact thr_a: its compaction turn ended; no check until the next turn");
});

it("keeps the failure mark across a restart and drops one whose thread was archived", async () => {
  const h = await setup();
  await failedNow(h);
  const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now)); await h.advance(0);
  expect(JSON.parse((await next.harness.behavior.runCli(["status", "--json"])).stdout!).failedBeforeNextMessage).toEqual(["thr_a"]);
  const archived = await setup({ archivedAt: new Date(0).toISOString(), seed: [["failed:thr_a", { at: T0, usedTokens: 250_000, contextWindow: 1_000_000 }]] });
  expect((await status(archived)).failedBeforeNextMessage).toEqual([]);
  expect(await archived.host.bb.storage.kv.get("failed:thr_a")).toBeFalsy();
});

it("keeps a hold in progress across a restart, with its original deadline", async () => {
  const h = await setup();
  await failedNow(h);
  expect(await h.send()).toMatchObject({ action: "wait", sendAt: T0 + HOLD_MS });
  h.state.status = "active"; // the compaction turn is running
  h.setClock(60_000);
  const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now)); await h.advance(0);
  const hook = () => next.harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: { id: "thr_a", status: "active" as never }, attempt: "start-turn" }));
  expect(await hook()).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + HOLD_MS });
  await h.advance(HOLD_MS - 60_000);
  expect(await hook()).toEqual({ action: "proceed" });
});

it("clears the failure mark on archive, keep and a compaction from the header", async () => {
  const h = await setup();
  await failedNow(h);
  await h.host.harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_a" } as any) } as any); await h.advance(0);
  expect((await status(h)).failedBeforeNextMessage).toEqual([]);
  expect(await h.host.bb.storage.kv.get("failed:thr_a")).toBeFalsy();
  await failedNow(h);
  await h.host.harness.behavior.runCli(["keep", "thr_a"]);
  expect((await status(h)).failedBeforeNextMessage).toEqual([]);
  await h.host.harness.behavior.runCli(["release", "thr_a"]);
  await failedNow(h);
  await h.host.harness.behavior.callRpc("compact", { threadId: "thr_a" });
  expect((await status(h)).failedBeforeNextMessage).toEqual([]);
  expect((await h.host.harness.behavior.callRpc("compactions.list", {}) as any).items).toEqual([expect.objectContaining({ trigger: "manual" })]);
});

describe("a restart while the compact call is open", () => {
  const held = { rows: ["queued_retry"], until: T0 + HOLD_MS };

  it("keeps holding, and checks at the compaction's end before the release", async () => {
    const h = await setup({ status: "active", seed: [["held:thr_a", held], ["own:thr_a", T0 + HOLD_MS]] });
    let rechecksAtWarn = -1;
    const warn = vi.spyOn(h.host.bb.log, "warn").mockImplementation(() => { rechecksAtWarn = h.host.harness.recheckCount; });
    expect(await h.send()).toEqual({ action: "wait", reason: WAIT, sendAt: T0 + HOLD_MS });
    // The old call is accepted after the startup, and supersedes the retry; the compaction then ends.
    h.state.queue = [queueRow("queued_retry", true)];
    h.state.status = "idle"; await h.emit("thread.idle");
    expect(warn).toHaveBeenCalledWith("Compact thr_a: its held retry queued_retry is superseded after its compaction was accepted; the thread may not resume on its own");
    expect(h.host.harness.recheckCount).toBeGreaterThan(rechecksAtWarn);
    expect(await h.host.bb.storage.kv.get("held:thr_a")).toBeFalsy();
    expect(await h.send()).toEqual({ action: "proceed" });
  });

  it("checks once at the deadline when no compaction turn comes", async () => {
    const h = await setup({ seed: [["held:thr_a", held]] });
    const warn = vi.spyOn(h.host.bb.log, "warn");
    h.state.queue = [queueRow("queued_retry")];
    expect(await h.send()).toMatchObject({ action: "wait", sendAt: T0 + HOLD_MS });
    const base = h.host.harness.recheckCount;
    await h.advance(HOLD_MS);
    expect(h.reads()).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    expect(h.host.harness.recheckCount).toBeGreaterThan(base);
    expect(await h.host.bb.storage.kv.get("held:thr_a")).toBeFalsy();
    expect(await h.send()).toEqual({ action: "proceed" });
  });

  it("logs a superseded retry once at the deadline, whether the timer or a re-attempt gets there first", async () => {
    const h = await setup({ seed: [["held:thr_a", held]] });
    const warn = vi.spyOn(h.host.bb.log, "warn");
    h.state.queue = [queueRow("queued_retry", true)];
    h.setClock(HOLD_MS);
    const [first, second] = await Promise.all([h.send(), h.send()]);
    expect([first, second]).toEqual([{ action: "proceed" }, { action: "proceed" }]);
    await h.advance(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(h.reads()).toBe(1);
  });
});

it.each([
  ["claude-code", 50],
  ["codex", 25],
] as const)("compacts a %s thread that stops at 80% of its window just before its next message, then lets the message run", async (provider, minutes) => {
  const h = await setup({ used: 800_000, provider });
  const info = vi.spyOn(h.host.bb.log, "info"), rechecks = () => h.host.harness.recheckCount;
  await h.emit("thread.idle"); await h.advance(5 * 60_000);
  expect(h.compact).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledWith(`Compact thr_a: 800000 tokens at 80.0% of the window; compacting before its next message`);
  expect(JSON.parse((await h.host.harness.behavior.runCli(["status", "--json"])).stdout!)).toMatchObject({ beforeNextMessage: ["thr_a"] });
  expect(await h.send()).toMatchObject({ action: "wait" });
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(JSON.parse((await h.host.harness.behavior.runCli(["status", "--json"])).stdout!)).toMatchObject({ beforeNextMessage: [] });
  const base = rechecks();
  await h.emit("thread.active"); await h.emit("thread.idle"); // its compaction turn ends
  expect(rechecks()).toBe(base + 1);
  expect(await h.send()).toEqual({ action: "proceed" });
  await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect((await h.host.harness.behavior.callRpc("compactions.list", {}) as any).items).toEqual([expect.objectContaining({ trigger: "threshold", metric: "percent", usedTokensBefore: 800_000 })]);
});

it("does not compact at the next message when keep is applied while that compaction reads the usage, and releases the message", async () => {
  const h = await setup({ used: 800_000 });
  await h.emit("thread.idle"); await h.advance(0);
  let open!: () => void;
  h.state.timeline = new Promise<void>(resolve => { open = resolve; });
  const base = h.host.harness.recheckCount;
  expect(await h.send()).toMatchObject({ action: "wait" });
  await h.host.harness.behavior.runCli(["keep"], { threadId: "thr_a" } as any);
  h.state.timeline = null; open(); await h.advance(0);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.host.harness.recheckCount).toBeGreaterThan(base);
  expect(await h.send()).toEqual({ action: "proceed" });
});

it("starts no second compaction from a repeated hook pass while the next-message compaction reads the usage", async () => {
  const h = await setup({ used: 800_000 });
  await h.emit("thread.idle"); await h.advance(0);
  let open!: () => void;
  h.state.timeline = new Promise<void>(resolve => { open = resolve; });
  expect(await h.send()).toMatchObject({ action: "wait" });
  expect(await h.send()).toMatchObject({ action: "wait" }); // a second message, or bb re-running the hook
  await h.host.harness.behavior.runCli(["keep"], { threadId: "thr_a" } as any);
  h.state.timeline = null; open(); await h.advance(0);
  expect(h.compact).not.toHaveBeenCalled();
  expect(await h.send()).toEqual({ action: "proceed" });
});

it("calls the server once when it refuses the compaction at the next message, and lets the message run", async () => {
  const h = await setup({ used: 800_000 });
  await h.emit("thread.idle"); await h.advance(0);
  h.compact.mockRejectedValueOnce(new Error("Provider does not support context compaction"));
  await h.send();
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("compacts a full thread on any provider at 50 minutes idle when no message comes", async () => {
  const h = await setup({ used: 800_000, provider: "codex" });
  await h.emit("thread.idle"); await h.advance(25 * 60_000);
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(await h.send()).toMatchObject({ action: "wait" }); // its compaction turn is still running
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("never compacts a full thread archived before its next message", async () => {
  const h = await setup({ used: 800_000 });
  const info = vi.spyOn(h.host.bb.log, "info");
  await h.emit("thread.idle"); await h.advance(2 * 60_000);
  await h.host.harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_a" } as any) } as any);
  await h.advance(IDLE_MS);
  expect(h.compact).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledWith("Compact thr_a: compaction before its next message dropped, thread archived");
});

it.each([
  ["kept since it stopped", async (h: Awaited<ReturnType<typeof setup>>) => { await h.host.harness.behavior.runCli(["keep"], { threadId: "thr_a" } as any); }],
  ["turned off since it stopped", async (h: Awaited<ReturnType<typeof setup>>) => { await set(h, "metric", "off"); }],
  ["now below a raised share", async (h: Awaited<ReturnType<typeof setup>>) => { await set(h, "thresholdPercent", 85); }],
] as const)("lets the next message of a full thread %s run without compacting", async (_name, change) => {
  const h = await setup({ used: 800_000 });
  await h.emit("thread.idle"); await h.advance(0);
  await change(h);
  expect(await h.send()).toEqual({ action: "proceed" });
  expect(h.compact).not.toHaveBeenCalled();
});

it("leaves a thread just below 80% of its window (79.95%) until the 50-minute check", async () => {
  const h = await setup({ used: 799_500 });
  await h.emit("thread.idle"); await h.advance(0);
  expect(h.compact).not.toHaveBeenCalled();
  await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("does not compact again on the stop that ends its own compaction, even with usage still high, until a real turn", async () => {
  const h = await setup({ used: 900_000 });
  await h.emit("thread.idle"); await h.advance(0); await h.send();
  expect(h.compact).toHaveBeenCalledTimes(1);
  await h.emit("thread.active"); h.state.used = 850_000; // the compaction turn, with a new but still high figure
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
  await h.emit("thread.active"); h.state.used = 860_000; // a real turn
  await h.emit("thread.idle"); await h.advance(0); await h.send();
  expect(h.compact).toHaveBeenCalledTimes(2);
});

it("follows the threshold setting, including a change while a check waits on the SDK", async () => {
  const h = await setup({ used: 900_000 });
  const marked = async () => (await status(h)).beforeNextMessage;
  await set(h, "thresholdPercent", 95);
  await h.emit("thread.idle"); await h.advance(0);
  expect(await marked()).toEqual([]);
  await h.emit("thread.active"); await set(h, "thresholdPercent", 90);
  let release!: () => void;
  h.state.timeline = new Promise(resolve => { release = resolve; });
  await h.emit("thread.idle"); await h.advance(0);
  await set(h, "metric", "off");
  h.state.timeline = null; release(); await h.advance(0);
  expect(await marked()).toEqual([]);
  // Turned off after the thread was marked, while the compaction before its next message is recorded: the last check before the call sees it.
  await h.emit("thread.active"); await set(h, "metric", "percent");
  await h.emit("thread.idle"); await h.advance(0);
  expect(await marked()).toEqual(["thr_a"]);
  const kv = h.host.bb.storage.kv, write = kv.set.bind(kv);
  vi.spyOn(kv, "set").mockImplementation(async (key: string, value: unknown) => { if (key.startsWith("own:")) await set(h, "metric", "off"); return write(key, value as never); });
  expect(await h.send()).toMatchObject({ action: "wait" }); await h.advance(0);
  expect(h.compact).not.toHaveBeenCalled();
  expect(await h.send()).toEqual({ action: "proceed" });
});

it("does not compact when the threshold is raised above the usage while the attempt is recorded", async () => {
  const h = await setup({ used: 850_000 });
  await h.emit("thread.idle"); await h.advance(0);
  const kv = h.host.bb.storage.kv, write = kv.set.bind(kv);
  vi.spyOn(kv, "set").mockImplementation(async (key: string, value: unknown) => { if (key.startsWith("own:")) await set(h, "thresholdPercent", 95); return write(key, value as never); });
  await h.send(); await h.advance(0);
  expect(h.compact).not.toHaveBeenCalled();
});

it("logs the compactions it made for compactions.list, pages them, and prunes entries past 30 days", async () => {
  const h = await setup({ used: 900_000 });
  const list = (input: object) => h.host.harness.behavior.callRpc("compactions.list", input) as Promise<any>;
  const t0 = h.now();
  await h.emit("thread.idle"); await h.advance(0); await h.send(); // over 80% of the window, before its next message
  await h.emit("thread.active"); h.state.used = 300_000; await h.emit("thread.idle"); // its own compaction turn ends
  await h.emit("thread.active"); await h.emit("thread.idle"); await h.advance(IDLE_MS); // a real turn, then 50 minutes idle
  await h.emit("thread.active"); await h.emit("thread.idle"); // its own compaction turn ends
  // A compaction the server refuses is not logged.
  await h.emit("thread.active"); h.state.used = 310_000; h.compact.mockRejectedValueOnce(new Error("Context can only be compacted while the thread is idle or errored"));
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(3);
  const { items, nextCursor } = await list({});
  expect(nextCursor).toBeUndefined();
  expect(items).toEqual([
    { id: `${String(t0).padStart(15, "0")}:${String(t0).padStart(15, "0")}:thr_a`, threadId: "thr_a", at: t0, trigger: "threshold", usedTokensBefore: 900_000, contextWindow: 1_000_000, metric: "percent" },
    expect.objectContaining({ at: t0 + IDLE_MS, trigger: "idle", usedTokensBefore: 300_000 }),
  ]);
  const page = await list({ limit: 1 });
  expect(page).toEqual({ items: [items[0]], nextCursor: items[0].id });
  expect(await list({ after: page.nextCursor })).toEqual({ items: [items[1]] });
  expect(await list({ since: t0 })).toEqual({ items: [items[1]] });
  await expect(list({ limit: 501 })).rejects.toThrow();
  // A compaction 31 days later prunes the older entries.
  await h.emit("thread.active"); h.state.used = 400_000; h.setClock(31 * 86_400_000);
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect((await list({})).items).toEqual([expect.objectContaining({ usedTokensBefore: 400_000, trigger: "idle" })]);
});

it("gives same-millisecond compactions distinct ids in write order, and a read waits for a log write in progress", async () => {
  const h = await setup({ used: 900_000 });
  const list = (input: object) => h.host.harness.behavior.callRpc("compactions.list", input) as Promise<any>;
  const kv = h.host.bb.storage.kv, set = kv.set.bind(kv);
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let delayed = false;
  vi.spyOn(kv, "set").mockImplementation(async (key: string, value: unknown) => { if (key.startsWith("log:") && !delayed) { delayed = true; await gate; } return set(key, value as never); });
  const t0 = h.now();
  await h.emit("thread.idle");
  await h.host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_b" } as any), lastAssistantText: null } as any);
  await h.advance(0); void h.send(); void h.send({ thread: { id: "thr_b", status: "idle" as never } });
  await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(2);
  let read: any = null; const pending = list({}).then(result => { read = result; });
  await h.advance(0);
  expect(read).toBeNull(); // the second entry is not visible ahead of the first
  h.setClock(5 * 60_000); // a stalled storage write does not move the acceptance time
  release(); await pending;
  expect(read.items.map((item: any) => [item.threadId, item.at])).toEqual([["thr_a", t0], ["thr_b", t0]]);
  expect(read.items[0].id < read.items[1].id).toBe(true);
  expect(await list({ after: read.items[0].id })).toEqual({ items: [read.items[1]] });
  expect(await list({ since: t0 - 1, after: read.items[0].id })).toEqual({ items: [read.items[1]] });
  expect(await list({ since: t0, after: read.items[0].id })).toEqual({ items: [] });
});

it("prunes by the real acceptance time, not the ordering key, after a clock that ran fast", async () => {
  const day = 86_400_000, t0 = Date.parse("2026-11-14T12:00:00Z");
  const pad = (ms: number) => String(ms).padStart(15, "0");
  const entry = (key: number, at: number, threadId: string) => [`log:${pad(key)}:${pad(at)}:${threadId}`, { id: `${pad(key)}:${pad(at)}:${threadId}`, threadId, at, trigger: "idle", usedTokensBefore: 1, contextWindow: null }] as const;
  // Left by an instance whose clock ran 40 days fast, next to an entry 20 days old by the real clock.
  const h = await setup({ used: 900_000, seed: [entry(t0 + 40 * day, t0 + 40 * day, "thr_fast"), entry(t0 - 20 * day, t0 - 20 * day, "thr_old")] });
  const list = () => h.host.harness.behavior.callRpc("compactions.list", {}) as Promise<any>;
  await h.emit("thread.idle"); await h.advance(0); await h.send();
  const { items } = await list();
  expect(items.map((item: any) => [item.threadId, item.at])).toEqual([["thr_old", t0 - 20 * day], ["thr_fast", t0 + 40 * day], ["thr_a", t0]]);
  // thr_a's ordering key is 40 days ahead; it is still pruned 30 days after its real acceptance.
  h.setClock(30 * day + 1);
  expect((await list()).items.map((item: any) => item.threadId)).toEqual(["thr_fast"]);
  await h.emit("thread.active"); await h.emit("thread.idle"); // its own compaction turn ends
  await h.emit("thread.active"); h.state.used = 910_000; await h.emit("thread.idle"); await h.advance(0); await h.send();
  expect((await h.host.bb.storage.kv.list("log:")).map(key => key.split(":").at(-1)).sort()).toEqual(["thr_a", "thr_fast"]);
  expect((await list()).items.map((item: any) => [item.threadId, item.at])).toEqual([["thr_fast", t0 + 40 * day], ["thr_a", t0 + 30 * day + 1]]);
});

it("keeps an entry exactly 30 days old, hides and prunes older ones, 20 per write", async () => {
  const h = await setup({ used: 900_000 });
  const list = (input: object) => h.host.harness.behavior.callRpc("compactions.list", input) as Promise<any>;
  const kv = h.host.bb.storage.kv;
  const compactAgain = async (used: number) => {
    await h.emit("thread.active"); await h.emit("thread.idle"); // its own compaction turn ends
    await h.emit("thread.active"); h.state.used = used; await h.emit("thread.idle"); await h.advance(0); await h.send();
  };
  const t0 = h.now();
  await h.emit("thread.idle"); await h.advance(0); await h.send();
  h.setClock(LOG_RETENTION_MS); await compactAgain(910_000);
  expect((await list({})).items.map((item: any) => item.at)).toEqual([t0, t0 + LOG_RETENTION_MS]);
  h.setClock(1);
  expect((await list({})).items.map((item: any) => item.at)).toEqual([t0 + LOG_RETENTION_MS]);
  expect(await kv.list("log:")).toHaveLength(2); // hidden, not yet pruned
  for (let i = 1; i <= 25; i++) await kv.set(`log:${String(t0 - i).padStart(15, "0")}:${String(t0 - i).padStart(15, "0")}:thr_old`, { id: "", threadId: "thr_old", at: t0 - i, trigger: "idle", usedTokensBefore: 1, contextWindow: null });
  await compactAgain(920_000);
  expect(await kv.list("log:")).toHaveLength(2 + 6); // 26 expired, 20 pruned
  await compactAgain(930_000);
  expect(await kv.list("log:")).toHaveLength(3);
});

it("compacts from the header button regardless of provider, settings and size, logs it as manual, and starts nothing when its turn ends", async () => {
  const h = await setup({ used: 50_000, provider: "codex" });
  await h.host.harness.setSettings({ enabled: false });
  const compact = (threadId = "thr_a") => h.host.harness.behavior.callRpc("compact", { threadId }) as Promise<any>;
  const list = async () => (await h.host.harness.behavior.callRpc("compactions.list", {}) as any).items;
  await h.emit("thread.idle");
  const t0 = h.now();
  // A double click: the second call is refused while the first is in flight.
  const [first, second] = await Promise.allSettled([compact(), compact()]);
  expect(first).toEqual({ status: "fulfilled", value: { ok: true } });
  expect(second).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/has not finished/) }) });
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(await list()).toEqual([expect.objectContaining({ threadId: "thr_a", at: t0, trigger: "manual", usedTokensBefore: 50_000, contextWindow: 1_000_000 })]);
  // Its compaction turn ends over the threshold: no check runs.
  await h.host.harness.setSettings({ enabled: true });
  await h.emit("thread.active"); h.state.used = 900_000; await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(h.compact).toHaveBeenCalledTimes(1);
  // A refused call is not logged and leaves no marker: the next real stop is checked as usual.
  h.compact.mockRejectedValueOnce(new Error("Context can only be compacted while the thread is idle or errored"));
  await expect(compact()).rejects.toThrow(/only be compacted.*queue: true/);
  expect(await list()).toHaveLength(1);
  h.state.provider = "claude-code"; h.state.used = 910_000;
  await h.emit("thread.active"); await h.emit("thread.idle"); await h.advance(0); await h.send();
  expect(h.compact).toHaveBeenCalledTimes(3);
  // An unknown context size is logged as null.
  h.state.used = undefined as never;
  await h.emit("thread.active"); await h.emit("thread.idle");
  await compact();
  expect((await list()).at(-1)).toMatchObject({ trigger: "manual", usedTokensBefore: null });
});

it("leaves a header compaction alone when an automatic check overlaps it", async () => {
  const h = await setup();
  let open!: () => void, accept!: () => void;
  h.state.timeline = new Promise<void>(resolve => { open = resolve; });
  h.compact.mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({ ok: true }); }));
  await h.emit("thread.idle"); await h.advance(IDLE_MS); // the 50-minute check waits on the usage
  const manual = h.host.harness.behavior.callRpc("compact", { threadId: "thr_a" });
  await h.advance(0);
  // Its compaction turn starts while the automatic check would be writing its markers.
  const kv = h.host.bb.storage.kv, set = kv.set.bind(kv);
  vi.spyOn(kv, "set").mockImplementation(async (key, value) => { await set(key, value); if (key === "compacted:thr_a") { vi.mocked(kv.set).mockRestore(); void h.emit("thread.active"); } });
  open(); await h.advance(0); // both read the usage; the header call dispatches
  expect(h.compact).toHaveBeenCalledTimes(1);
  accept(); await manual;
  h.state.used = 850_000; await h.emit("thread.idle"); await h.advance(IDLE_MS); // its turn ends, still over the threshold
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect((await h.host.harness.behavior.callRpc("compactions.list", {}) as any).items).toEqual([expect.objectContaining({ trigger: "manual", usedTokensBefore: 250_000 })]);
});

function queueing(h: Awaited<ReturnType<typeof setup>>) {
  const call = (method: string, input: object = {}) => h.host.harness.behavior.callRpc(method, { threadId: "thr_a", ...input }) as Promise<any>;
  const dispatch = (status = "idle", attempt: "start-turn" | "join-turn" = "start-turn") => h.host.harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: { id: "thr_a", status: status as never }, attempt }));
  return { call, dispatch, state: () => call("compactState"), rechecks: () => h.host.harness.recheckCount };
}

it("queues a compaction during a turn, runs it at the stop before the next message, then releases that message", async () => {
  const h = await setup({ status: "active", used: 900_000 });
  const q = queueing(h), base = q.rechecks();
  expect(await q.call("compact", { queue: true })).toEqual({ ok: true, queued: true });
  expect(await q.call("compact", { queue: true })).toEqual({ ok: true, queued: true }); // a repeat is a no-op
  expect(await q.state()).toEqual({ queued: true, running: false });
  expect(h.compact).not.toHaveBeenCalled();
  // A steer joins the running turn; a message that would start the next turn waits.
  expect(await q.dispatch("active", "join-turn")).toEqual({ action: "proceed" });
  expect(await q.dispatch("active")).toMatchObject({ action: "wait" });
  // The turn stops: the queued compaction runs instead of the automatic checks, and the message keeps waiting on its turn.
  h.state.status = "idle"; await h.emit("thread.idle"); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(await q.state()).toEqual({ queued: false, running: true });
  expect(await q.dispatch("active")).toMatchObject({ action: "wait" });
  expect(q.rechecks()).toBe(base);
  // Its turn ends: bb is asked to dispatch the waiting message, and nothing else is compacted.
  await h.emit("thread.active"); await h.emit("thread.idle"); await h.advance(IDLE_MS);
  expect(q.rechecks()).toBe(base + 1);
  expect(await q.dispatch()).toEqual({ action: "proceed" });
  expect(await q.state()).toEqual({ queued: false, running: false });
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect((await h.host.harness.behavior.callRpc("compactions.list", {}) as any).items).toEqual([expect.objectContaining({ trigger: "manual", usedTokensBefore: 900_000 })]);
});

it("compacts at once when queued on a stopped thread, and cancels a queued request", async () => {
  const h = await setup();
  const q = queueing(h);
  expect(await q.call("compact", { queue: true })).toEqual({ ok: true });
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(await q.call("compact", { queue: true })).toEqual({ ok: true }); // already compacting: nothing more
  await h.emit("thread.active"); await h.emit("thread.idle");
  h.state.status = "active"; await h.emit("thread.active");
  await q.call("compact", { queue: true });
  const base = q.rechecks();
  expect(await q.call("cancelQueuedCompact")).toEqual({ ok: true });
  expect(q.rechecks()).toBe(base + 1);
  expect(await q.dispatch("active")).toEqual({ action: "proceed" });
  h.state.status = "idle"; await h.emit("thread.idle"); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("keeps a queued compaction across a restart", async () => {
  const h = await setup({ status: "active" });
  await queueing(h).call("compact", { queue: true });
  // The thread stopped while the plugin was down: the compaction runs on start.
  h.state.status = "idle";
  await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now)); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("drops a queued compaction the server refuses, so the waiting message is not stuck behind it", async () => {
  const h = await setup({ status: "active" });
  const q = queueing(h);
  await q.call("compact", { queue: true });
  h.compact.mockRejectedValueOnce(new Error("Provider does not support context compaction"));
  const base = q.rechecks();
  h.state.status = "idle"; await h.emit("thread.idle"); await h.advance(0);
  expect(await q.state()).toEqual({ queued: false, running: false });
  expect(q.rechecks()).toBeGreaterThan(base);
  expect(await q.dispatch()).toEqual({ action: "proceed" });
});

const deferred = () => { let resolve!: () => void, reject!: (error: Error) => void; const promise = new Promise<{ ok: true }>((ok, fail) => { resolve = () => ok({ ok: true }); reject = fail; }); return { promise, resolve, reject }; };

it("keeps a request made while an automatic compaction is in flight, and runs it when that one is refused", async () => {
  const h = await setup();
  const q = queueing(h), auto = deferred();
  h.compact.mockImplementationOnce(() => auto.promise);
  await h.emit("thread.idle"); await h.advance(IDLE_MS); // the 50-minute check is dispatching
  expect(await q.call("compact", { queue: true })).toEqual({ ok: true, queued: true });
  expect(h.compact).toHaveBeenCalledTimes(1);
  auto.reject(new Error("Context can only be compacted while the thread is idle or errored")); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(2);
  expect(await q.state()).toEqual({ queued: false, running: true });
});

it("lets an in-flight automatic compaction that the server accepts cover a request made meanwhile", async () => {
  const h = await setup();
  const q = queueing(h), auto = deferred();
  h.compact.mockImplementationOnce(() => auto.promise);
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  await q.call("compact", { queue: true });
  // Its stop arrives before the call returns.
  await h.emit("thread.active"); await h.emit("thread.idle");
  const base = q.rechecks();
  auto.resolve(); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
  expect(await q.state()).toEqual({ queued: false, running: false });
  expect(q.rechecks()).toBeGreaterThan(base);
  expect(await q.dispatch()).toEqual({ action: "proceed" });
});

it("releases waiting messages when a queued compaction's stop arrives before the call returns", async () => {
  const h = await setup({ status: "active" });
  const q = queueing(h), call = deferred();
  h.compact.mockImplementationOnce(() => call.promise);
  await q.call("compact", { queue: true });
  h.state.status = "idle"; await h.emit("thread.idle"); await h.advance(0);
  await h.emit("thread.active"); await h.emit("thread.idle");
  call.resolve(); await h.advance(0);
  expect(await q.state()).toEqual({ queued: false, running: false });
  expect(await q.dispatch()).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("does not run a queued compaction again after a restart while the server was accepting it", async () => {
  const h = await setup({ status: "active" });
  h.compact.mockImplementationOnce(() => new Promise(() => {})); // accepted, but the call never returns to this instance
  await queueing(h).call("compact", { queue: true });
  h.state.status = "idle"; await h.emit("thread.idle"); await h.advance(0);
  h.state.status = "active";
  const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now)); await h.advance(0);
  // The compaction is still running: the new instance keeps the next turn waiting until its stop.
  const hook = () => next.harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: { id: "thr_a", status: "active" as never }, attempt: "start-turn" }));
  expect(await next.harness.behavior.callRpc("compactState", { threadId: "thr_a" })).toEqual({ queued: false, running: true });
  expect(await hook()).toMatchObject({ action: "wait" });
  h.state.status = "idle";
  await next.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_a" } as any), lastAssistantText: null } as any); await h.advance(0);
  expect(await hook()).toEqual({ action: "proceed" });
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("does not run a queued compaction again after a restart that follows its stop", async () => {
  const h = await setup({ status: "active" });
  h.compact.mockImplementationOnce(() => new Promise(() => {}));
  await queueing(h).call("compact", { queue: true });
  h.state.status = "idle"; await h.emit("thread.idle"); await h.advance(0);
  await h.emit("thread.active"); await h.emit("thread.idle"); // its stop, before the call returns
  await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now)); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("keeps a cancel made while the queued compaction's call is pending", async () => {
  const h = await setup({ status: "active" });
  const q = queueing(h), call = deferred();
  h.compact.mockImplementationOnce(() => call.promise);
  await q.call("compact", { queue: true });
  h.state.status = "idle"; await h.emit("thread.idle"); await h.advance(0);
  await q.call("cancelQueuedCompact");
  call.reject(new Error("Context can only be compacted while the thread is idle or errored")); await h.advance(0);
  expect(await q.state()).toEqual({ queued: false, running: false });
  expect(await q.dispatch()).toEqual({ action: "proceed" });
  await h.emit("thread.active"); await h.emit("thread.idle"); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("runs a stored request after a restart even when an OWN marker is left over", async () => {
  const h = await setup({ seed: [["queued:thr_a", true], ["own:thr_a", true]] });
  await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("releases the thread when the queued key cannot be removed before the call", async () => {
  const h = await setup({ status: "active" });
  const q = queueing(h);
  await q.call("compact", { queue: true });
  const kv = h.host.bb.storage.kv, remove = kv.delete.bind(kv);
  vi.spyOn(kv, "delete").mockImplementation(async key => { if (key === "queued:thr_a") { vi.mocked(kv.delete).mockRestore(); throw new Error("disk full"); } return remove(key); });
  h.state.status = "idle"; await h.emit("thread.idle"); await h.advance(0);
  expect(h.compact).not.toHaveBeenCalled();
  expect((await q.state()).running).toBe(false);
  expect(await q.dispatch()).toEqual({ action: "proceed" });
});

it("does not compact again after a restart when a request was made while an accepted call was pending", async () => {
  const h = await setup();
  h.compact.mockImplementationOnce(() => new Promise(() => {})); // the automatic call is accepted but never returns here
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  await queueing(h).call("compact", { queue: true });
  await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now)); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("does not compact again after a restart when a request was made after the stop of an accepted call that is still pending", async () => {
  const h = await setup();
  h.compact.mockImplementationOnce(() => new Promise(() => {}));
  await h.emit("thread.idle"); await h.advance(IDLE_MS);
  await h.emit("thread.active"); await h.emit("thread.idle"); // the compaction's stop, before its call returns
  await queueing(h).call("compact", { queue: true });
  await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now)); await h.advance(0);
  expect(h.compact).toHaveBeenCalledTimes(1);
});

it("refuses to compact or queue an archived thread", async () => {
  const h = await setup();
  h.state.archivedAt = new Date(0).toISOString();
  const rpc = (method: string, input: object) => h.host.harness.behavior.callRpc(method as any, input as any) as Promise<any>;
  for (const queue of [false, true]) await expect(rpc("compact", { threadId: "thr_a", queue })).rejects.toThrow(/archived.*Unarchive it first/);
  h.state.status = "running" as any;
  await expect(rpc("compact", { threadId: "thr_a", queue: true })).rejects.toThrow(/archived/);
  expect(h.compact).not.toHaveBeenCalled();
  expect(await rpc("compactState", { threadId: "thr_a" })).toEqual({ queued: false, running: false });
});

describe("token metric", () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const cli = (h: Harness, ...argv: string[]) => h.host.harness.behavior.runCli(argv);
  const rpc = (h: Harness, method: string, input: object) => h.host.harness.behavior.callRpc(method, input) as Promise<any>;
  const tokens = async (h: Harness) => { await set(h, "metric", "tokens"); };
  const stop = async (h: Harness) => { await h.emit("thread.idle"); await h.advance(0); };
  const marked = async (h: Harness) => (await status(h)).beforeNextMessage;

  it("compacts a thread over the token number before its next message and names the metric", async () => {
    const h = await setup({ used: 260_000 });
    const info = vi.spyOn(h.host.bb.log, "info");
    await tokens(h);
    await stop(h);
    expect(info).toHaveBeenCalledWith("Compact thr_a: 260000 tokens > 250000; compacting before its next message");
    expect(await h.send()).toMatchObject({ action: "wait" });
    expect(info).toHaveBeenCalledWith("Compact thr_a: 260000 tokens > 250000; compacting before its next message");
    expect(h.compact).toHaveBeenCalledOnce();
    expect((await rpc(h, "compactions.list", {})).items).toEqual([expect.objectContaining({ trigger: "threshold", metric: "tokens", usedTokensBefore: 260_000 })]);
  });

  it.each([
    ["at the token number", 250_000, false],
    ["kept", 260_000, true],
  ] as const)("leaves a thread %s alone before its next message", async (_name, used, keep) => {
    const h = await setup({ used });
    await tokens(h);
    if (keep) await cli(h, "keep", "thr_a");
    await stop(h);
    expect(await h.send()).toEqual({ action: "proceed" });
    expect(h.compact).not.toHaveBeenCalled();
  });

  it("leaves the same thread alone under the window-share metric", async () => {
    const h = await setup({ used: 260_000 });
    await set(h, "thresholdTokens", 250_000);
    await stop(h);
    expect(await h.send()).toEqual({ action: "proceed" });
    expect(h.compact).not.toHaveBeenCalled();
  });

  it.each([
    ["a small window, below the token number", 200_000, 171_000, 80, "percent", "85.5% of the window"],
    ["a small window with the percent limit above 85", 200_000, 171_000, 95, "percent", "85.5% of the window"],
    ["both limits, the token number lower", 1_000_000, 900_000, 80, "tokens", "900000 tokens > 250000"],
    ["both limits, the share lower", 272_000, 260_000, 80, "percent", "95.6% of the window"],
  ] as const)("compacts by the limit reached first: %s", async (_name, window, used, percent, metric, line) => {
    const h = await setup({ used, window });
    const info = vi.spyOn(h.host.bb.log, "info");
    await tokens(h);
    await set(h, "thresholdPercent", percent);
    await stop(h); await h.send();
    expect(info).toHaveBeenCalledWith(`Compact thr_a: ${line}; compacting before its next message`);
    expect((await rpc(h, "compactions.list", {})).items).toEqual([expect.objectContaining({ metric })]);
  });

  it("leaves a thread below both the token number and 85% of its window alone", async () => {
    const h = await setup({ used: 169_000, window: 200_000 });
    await tokens(h);
    await set(h, "thresholdPercent", 70);
    await stop(h);
    expect(await marked(h)).toEqual([]);
  });

  it.each(["percent", "off"])("applies a metric switched after the stop to the next message (from %s)", async from => {
    const h = await setup({ used: 260_000 });
    await set(h, "metric", from);
    await stop(h);
    expect(await marked(h)).toEqual([]);
    await cli(h, "config", "set", "metric", "tokens", "--project", "proj_a");
    expect(await marked(h)).toEqual(["thr_a"]);
    expect(await h.send()).toMatchObject({ action: "wait" });
    expect(h.compact).toHaveBeenCalledOnce();
  });

  it("follows a project's own metric and number over the global ones", async () => {
    const h = await setup({ used: 260_000 });
    await stop(h);
    expect(await marked(h)).toEqual([]); // global: window share
    expect(await cli(h, "config", "set", "metric", "tokens", "--project", "proj_a")).toMatchObject({ exitCode: 0, stdout: "metric: tokens" });
    await h.emit("thread.active"); await stop(h);
    expect(await marked(h)).toEqual(["thr_a"]); // global number, 250000
    await rpc(h, "config.set", { projectId: "proj_a", key: "thresholdTokens", value: 300_000 });
    expect(await h.send()).toEqual({ action: "proceed" }); // raised since the stop
    await h.emit("thread.active"); await stop(h);
    expect(await marked(h)).toEqual([]);
    await set(h, "metric", "tokens");
    await rpc(h, "config.set", { projectId: "proj_a", key: "thresholdTokens", value: null });
    await rpc(h, "config.set", { projectId: "proj_a", key: "metric", value: "percent" });
    await h.emit("thread.active"); await stop(h);
    expect(await marked(h)).toEqual([]);
    await cli(h, "config", "set", "metric", "default", "--project", "proj_a");
    await h.emit("thread.active"); await stop(h);
    expect(await marked(h)).toEqual(["thr_a"]);
    expect(h.compact).not.toHaveBeenCalled();
  });

  it("keeps each project number across metric switches and a restart", async () => {
    const h = await setup();
    await rpc(h, "config.set", { projectId: "proj_a", key: "thresholdTokens", value: 300_000 });
    for (const value of ["tokens", "percent", "tokens"]) await rpc(h, "config.set", { projectId: "proj_a", key: "metric", value });
    const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now));
    cleanups.push(() => next.harness.lifecycle.dispose());
    const restarted = { ...h, host: next };
    expect(await rpc(restarted, "config.get", { projectId: "proj_a" })).toEqual({ metric: "tokens", thresholdTokens: 300_000, thresholdPercent: null });
    expect(await rpc(restarted, "config.get", { projectId: "proj_a", key: "thresholdTokens" })).toEqual({ thresholdTokens: 300_000 });
    expect(await rpc(restarted, "projects.list", {})).toEqual({ items: [{ id: "proj_a", name: "Alpha", metric: "tokens", thresholdTokens: 300_000 }, { id: "proj_b", name: "Beta" }] });
    expect(JSON.parse((await cli(restarted, "config", "get", "--project", "proj_b", "--json")).stdout!)).toEqual({ metric: null, thresholdTokens: null, thresholdPercent: null });
  });

  it.each([
    [["set", "metric", "cost", "--project", "proj_a"], /expected percent, tokens, off or default/],
    [["set", "thresholdPercent", "0"], /whole number from 1 to 100/],
    [["set", "thresholdPercent", "101", "--project", "proj_a"], /whole number from 1 to 100/],
    [["set", "thresholdTokens", "0", "--project", "proj_a"], /whole number of tokens above 0/],
    [["set", "thresholdTokens", "2.5", "--project", "proj_a"], /whole number of tokens above 0/],
    [["set", "metric", "tokens", "--project", "proj_missing"], /proj_missing: Project not found/],
    [["set", "metric", "tokens", "--project"], /Usage:/],
    [["get", "enabled", "--project", "proj_a"], /Usage:/],
  ])("refuses config %j", async (args, stderr) => {
    const h = await setup();
    expect(await cli(h, "config", ...args)).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(stderr) });
    expect(await h.host.bb.storage.kv.list("project:")).toEqual([]);
  });

  it.each([
    ["percent", "80% of the window, before its next message"],
    ["tokens", "more than 250000 tokens or 85% of the window, before its next message"],
    ["off", "off"],
  ])("names the common %s limit in status", async (metric, line) => {
    const h = await setup();
    await set(h, "metric", metric);
    expect((await cli(h, "status")).stdout).toContain(`compacts a full thread from: ${line}\n`);
    expect(await status(h)).toMatchObject({ metric, thresholdTokens: 250_000, thresholdPercent: 80 });
  });

  it("reads and changes the common values one field at a time", async () => {
    const h = await setup();
    expect((await cli(h, "config", "get")).stdout).toBe("metric: percent\nthresholdTokens: 250000\nthresholdPercent: 80");
    expect((await cli(h, "config", "set", "thresholdPercent", "90")).stdout).toBe("thresholdPercent: 90");
    expect(await rpc(h, "config.set", { key: "metric", value: "off" })).toEqual({ metric: "off" });
    expect(await rpc(h, "config.get", {})).toEqual({ metric: "off", thresholdTokens: 250_000, thresholdPercent: 90 });
    expect((await cli(h, "config", "set", "metric", "default")).stdout).toBe("metric: percent");
  });
});

describe("what compacts", () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const stop = async (h: Harness) => { await h.emit("thread.idle"); await h.advance(0); };

  it.each([
    ["for everyone", undefined],
    ["for the project", "proj_a"],
  ])("compacts nothing before a message when off %s, by its limit or after a failure", async (_name, project) => {
    const h = await setup({ used: 900_000 });
    await set(h, "metric", "off", project);
    await stop(h);
    expect(await h.send()).toEqual({ action: "proceed" });
    await h.emit("thread.active");
    await failedNow(h);
    expect(await h.send()).toEqual({ action: "proceed" });
    expect(h.compact).not.toHaveBeenCalled();
    // The mark stays, so a limit turned on again applies to this thread's next message.
    await set(h, "metric", "tokens", project);
    expect(await h.send()).toMatchObject({ action: "wait" });
    expect(h.compact).toHaveBeenCalledOnce();
  });

  it.each([
    [86_000, 1],
    [84_000, 0],
  ])("compacts a failed thread under the minimum at 85%% of its window only (%i tokens)", async (used, calls) => {
    const h = await setup({ used, window: 100_000 });
    await set(h, "thresholdPercent", 95);
    await failedNow(h);
    await h.send();
    expect(h.compact).toHaveBeenCalledTimes(calls);
  });

  it.each([
    ["percent", 86_000, 1],
    ["percent", 84_000, 0],
    ["off", 86_000, 1],
    ["off", 84_000, 0],
  ] as const)("idle-compacts a thread under the minimum at 85%% only, with limit %s (%i tokens)", async (metric, used, calls) => {
    const h = await setup({ used, window: 100_000 });
    await set(h, "thresholdPercent", 50);
    await set(h, "metric", metric);
    await stop(h); await h.advance(IDLE_MS);
    expect(h.compact).toHaveBeenCalledTimes(calls);
  });
});

describe("carry-over from the 0.11.0 settings", () => {
  const values = async (h: Awaited<ReturnType<typeof setup>>, projectId?: string) => h.host.harness.behavior.callRpc("config.get", projectId ? { projectId } : {});
  const own = (metric: string | null = null, thresholdTokens: number | null = null) => ({ metric, thresholdTokens, thresholdPercent: null });

  it.each([
    ["every value", { thresholdPercent: "75", metric: "tokens", thresholdTokens: 400_000 }, [["project:proj_a:metric", "percent"], ["project:proj_a:thresholdTokens", 300_000]],
      { metric: "tokens", thresholdTokens: 400_000, thresholdPercent: 75 }, own("percent", 300_000), own()],
    ["a changed native number with nothing else stored", { thresholdPercent: "90" }, [],
      { metric: "percent", thresholdTokens: 250_000, thresholdPercent: 90 }, own(), own()],
    ["the share off", { thresholdPercent: "off" }, [["project:proj_a:metric", "tokens"], ["project:proj_b:metric", "percent"]],
      { metric: "off", thresholdTokens: 250_000, thresholdPercent: 80 }, own("tokens"), own("off")],
    ["the share off as a safety limit under tokens", { thresholdPercent: "off", metric: "tokens" }, [["project:proj_a:metric", "percent"]],
      { metric: "tokens", thresholdTokens: 250_000, thresholdPercent: 80 }, own("off"), own()],
  ] as const)("keeps %s", async (_name, settings, seed, common, alpha, beta) => {
    const h = await setup({ settings, seed });
    expect(await values(h)).toEqual(common);
    expect(await values(h, "proj_a")).toEqual(alpha);
    expect(await values(h, "proj_b")).toEqual(beta);
    await h.advance(1_000);
    expect(h.reload.mock.calls).toEqual([[{ pluginId: "idle-compact" }]]);
    // The next load declares only the two native settings, and a later change is not overwritten by the old value.
    await set(h, "thresholdTokens", 123_000);
    const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, h.now));
    cleanups.push(() => next.harness.lifecycle.dispose());
    expect(Object.keys(next.harness.registrations.settingsDescriptors)).toEqual(["enabled", "minTokens"]);
    expect(await values({ ...h, host: next })).toEqual({ ...common, thresholdTokens: 123_000 });
    expect(await values({ ...h, host: next }, "proj_a")).toEqual(alpha);
    await h.advance(1_000);
    expect(h.reload).toHaveBeenCalledOnce();
  });

  it("logs a failed reload", async () => {
    const h = await setup();
    const warn = vi.spyOn(h.host.bb.log, "warn");
    h.reload.mockRejectedValueOnce(new Error("Server busy"));
    await h.advance(1_000);
    expect(warn).toHaveBeenCalledWith("Old settings stay on the page until the next load: Server busy");
  });
});
