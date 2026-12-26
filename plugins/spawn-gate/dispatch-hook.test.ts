import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { ownSettings, ownSource } from "./test-source";

vi.mock("./rules-core", async original => (await import("./test-source")).rulesCoreWithAnswer(original));

// Synthetic fixtures only. Every case drives the hook through the same `message.dispatch` registration the
// installed plugin uses, with a process source that can stop answering after a token was issued.
const PROJECT = "proj_sample";
const PARENT = "thr_parent";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const requestedExecution = { providerId: "codex", model: "example-model", reasoningLevel: null, serviceTier: null, permissionMode: null };

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); ownSource.answer = undefined; for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type HistoryEvent = { type: string; seq: number };
const history = (...types: string[]): HistoryEvent[] => types.map((type, index) => ({ type, seq: index + 1 }));
const startedHistory = history("thread/identity", "turn/started");

async function launcher({ policyRequired = false, method = "card" } = {}) {
  const clone = await mkdtemp(join(tmpdir(), "spawn-dispatch-"));
  cleanups.push(() => rm(clone, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: clone, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
  await writeFile(join(clone, "brief.md"), `---\n${JSON.stringify({ version: 1, title: "{card}", requireCardParentRole: policyRequired })}\n---\n{task}\n`);
  git("add", "."); git("commit", "-m", "policy");
  const head = git("rev-parse", "HEAD");
  const card = { task: { id: "task_example", key: "EXA-1", status: "in_progress", archivedAt: null },
    project: { id: "tracker_example", linkedBbProjectId: PROJECT, statuses: [{ id: "in_progress" }] }, dependencies: { blockedBy: [] } };
  const cli = join(clone, "bb-fixture");
  await writeFile(cli, `#!/bin/sh\nprintf '%s' '${JSON.stringify(card)}'\n`, { mode: 0o755 });
  vi.stubEnv("BB_CLI", cli);

  const state = { source: "ok" as "ok" | "hang", sourceCalls: 0, reservations: 0, history: [] as HistoryEvent[],
    // Which history read misbehaves: 1 is the identity read, 2 the turn read.
    historyFault: null as null | { read: 1 | 2; kind: "hang" | "fail" }, identityDelayMs: 0, historySignals: [] as AbortSignal[], historyRequests: [] as object[] };
  const wb: { method: string }[] = [];
  const spawn = vi.fn(async (_request: { prompt: string }) => makeThreadResponse({ id: "thr_child", projectId: PROJECT }));
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"],
    sdk: { projects: { list: async () => [{ id: PROJECT, name: "Sample" }] } } });
  const scope = { taskId: "task_example", workBoardProjectId: "tracker_example", bbProjectId: PROJECT };
  ownSource.answer = () => {
    state.sourceCalls++;
    if (state.source === "hang") return new Promise(() => {});
    return { projectId: PROJECT, configured: true, enabled: true, clonePath: clone, branch: "main",
      head, originHead: head, state: "fresh", reason: null, fetchedAt: null };
  };
  harness.sdk.stub("plugins.callRpc", async ({ method: rpc, input, outputSchema }: { method: string; input: Record<string, any>; outputSchema: { parse(value: unknown): unknown } }) => {
    wb.push({ method: rpc });
    if (rpc === "config.get") return outputSchema.parse({ projectId: "tracker_example", values: { sessionRoles: [{ key: "reader", label: "Reader" }] } });
    if (rpc === "listTaskThreads") return { taskThreads: [{ taskId: "task_example", threadId: PARENT, role: "lead", historicalLead: false }] };
    if (rpc === "activeCards.inspect.v1") return outputSchema.parse({ ...scope, status: "ok", limit: null, occupied: 0, revision: 0, verified: true, admission: "off" });
    if (rpc === "activeCards.reserve.v1") {
      return outputSchema.parse({ ...scope, status: "reserved", attemptId: input.attemptId, reservationId: `reservation-${++state.reservations}`, slot: "new", threadId: null });
    }
    if (rpc === "activeCards.settle.v1") {
      return outputSchema.parse({ ...scope, status: input.outcome === "no_start" ? "released" : "attached", attemptId: input.attemptId,
        reservationId: input.reservationId, slot: "new", threadId: input.threadId ?? null });
    }
    if (rpc === "taskThreadsAttach") return outputSchema.parse({ threadId: input.threadId });
    throw new Error(`Unexpected call ${rpc}`);
  });
  harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: PARENT, projectId: PROJECT, parentThreadId: null, environmentId: "env_example" }));
  harness.sdk.stub("threads.events.list", async (request:
    { types?: string[]; afterSeq?: string; order?: "asc" | "desc"; limit?: string; signal?: AbortSignal }) => {
    const { types, afterSeq, order, limit, signal } = request;
    state.historyRequests.push(request);
    if (signal) state.historySignals.push(signal);
    const read = types?.includes("turn/started") ? 2 : 1;
    if (state.historyFault?.read === read) {
      if (state.historyFault.kind === "hang") return new Promise(() => {});
      throw new Error("sdk detail that must not be copied");
    }
    if (read === 1 && state.identityDelayMs) await new Promise(resolve => setTimeout(resolve, state.identityDelayMs));
    const matched = state.history
      .filter(event => (!types || types.includes(event.type)) && (afterSeq === undefined || event.seq > Number(afterSeq)))
      .sort((a, b) => order === "desc" ? b.seq - a.seq : a.seq - b.seq);
    return matched.slice(0, limit === undefined ? undefined : Number(limit));
  });
  harness.sdk.stub("threads.spawn", spawn);
  harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  harness.sdk.stub("projects.get", async () => ({ id: PROJECT, sources: [] }));
  harness.sdk.stub("providers.list", async () => []);
  harness.sdk.stub("providers.models", async () => ({ models: [{ id: "example-model" }] }));
  await plugin(bb);
  cleanups.push(() => harness.lifecycle.dispose());
  const settings = (values: Record<string, unknown>) => harness.behavior.callRpc("settings.write", { projectId: PROJECT, values });
  await settings({ enabled: true, method, templateFile: "brief.md", ...ownSettings(clone) });
  await settings({ modelTiers: { standard: "codex/example-model" } });
  const args = ["--card", "EXA-1", "--role", "reader", "--tier", "standard", "--effort", "medium", "--task", "Read the change"];
  const db = () => bb.storage.database();
  const hook = harness.registrations.hooks["message.dispatch"]!;
  const check = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) => hook(
    makeMessageDispatchHookContext({ project: { id: PROJECT }, thread: { id: "thr_child", projectId: PROJECT, status: "pending" },
      initiator: "agent", senderThreadId: PARENT, parentThreadId: PARENT, requestedExecution, input: { text: "Task" }, ...overrides }));
  const count = (table: string) => (db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const rows = () => db().prepare("SELECT phase, child_id AS childId FROM active_card_launches_v1 ORDER BY rowid").all() as { phase: string; childId: string | null }[];
  /** The whole start: the process source answers until the token was issued, then stops answering. */
  const startWithHook = async () => {
    const seen: { answer?: unknown; sourceCallsAtHook?: number; sourceCallsAfter?: number } = {};
    spawn.mockImplementationOnce(async request => {
      state.source = "hang";
      seen.sourceCallsAtHook = state.sourceCalls;
      seen.answer = await check({ input: { text: request.prompt } });
      seen.sourceCallsAfter = state.sourceCalls;
      return makeThreadResponse({ id: "thr_child", projectId: PROJECT });
    });
    const result = await harness.behavior.callRpc("start.v2", { projectId: PROJECT, parentThreadId: PARENT, args });
    return { result, ...seen };
  };
  return { harness, state, wb, spawn, settings, db, check, count, rows, startWithHook, args,
    start: () => harness.behavior.callRpc("start.v2", { projectId: PROJECT, parentThreadId: PARENT, args }),
    prompt: () => spawn.mock.calls[0]![0].prompt,
    insertToken: (token: string, brief = "Task") => db().prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)").run(sha(token), PROJECT, PARENT, sha(brief), Date.now() + 60_000) };
}
type Launcher = Awaited<ReturnType<typeof launcher>>;
const tokenText = (token: string) => `Task\nagent-admission v1 token=${token}`;
const aToken = "a".repeat(64);
const saveCheck = (h: Launcher, enrolled: 0 | 1, template = "brief.md") =>
  h.db().prepare("INSERT OR REPLACE INTO card_admission_enrollment_v1 VALUES (?, ?, ?, ?, ?, ?)").run(PROJECT, enrolled, "c".repeat(40), "/clone", template, Date.now());

// 1 -----------------------------------------------------------------------------------------------
it.each([["On with its exact proof", true], ["a confirmed Off", false]] as const)("takes a full start to dispatch with %s while the process source no longer answers", async (_name, policyRequired) => {
  const h = await launcher({ policyRequired });
  const seen = await h.startWithHook();
  expect(seen.answer).toEqual({ action: "proceed" });
  // The source answered start and mint, then went silent; the hook did not ask it once.
  expect(seen.sourceCallsAfter).toBe(seen.sourceCallsAtHook);
  expect(h.state.sourceCalls).toBeGreaterThan(0);
  expect(seen.result).toMatchObject({ outcome: "success", result: { threadId: "thr_child" } });
  expect(h.rows()).toEqual([{ phase: expect.stringMatching(/^(child_confirmed|attached)$/), childId: "thr_child" }]);
  expect(h.count("tokens")).toBe(0);
  expect(h.count("card_admission_proofs_v1")).toBe(0);
});

it("refuses a previously issued token that is no longer valid in time, without reading the source", async () => {
  const h = await launcher({ policyRequired: true });
  await h.start();
  h.state.source = "hang";
  const started = Date.now();
  const answer = await h.check({ input: { text: h.prompt().replace("Read the change", "Another brief") } });
  expect(answer).toMatchObject({ action: "reject", message: expect.stringContaining("card_admission_required") });
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(h.count("tokens")).toBe(1);
});

// 2 -----------------------------------------------------------------------------------------------
it("refuses without spending the token when no check was saved for a policy that needs one, or when an On check has no proof", async () => {
  const h = await launcher();
  h.state.source = "hang";
  h.insertToken(aToken);
  const text = tokenText(aToken);
  expect(await h.check({ input: { text } })).toMatchObject({ action: "reject", message: expect.stringContaining("card_policy_unverified") });
  saveCheck(h, 1);
  expect(await h.check({ input: { text } })).toMatchObject({ action: "reject", message: expect.stringContaining("card_admission_required") });
  expect(h.count("tokens")).toBe(1);
  expect(h.state.sourceCalls).toBe(0);
});

it("keeps the ordinary admission path when the policy needs no saved check", async () => {
  const h = await launcher({ method: "instruction" });
  h.state.source = "hang";
  h.insertToken(aToken);
  expect(await h.check({ input: { text: tokenText(aToken) } })).toEqual({ action: "proceed" });
  expect(h.count("tokens")).toBe(0);
});

// 3 -----------------------------------------------------------------------------------------------
it("lets an exact proof issued before a template change through, and refuses a mismatch or an expiry explicitly without spending the token", async () => {
  const h = await launcher({ policyRequired: true });
  await h.start();
  const prompt = h.prompt();
  await h.settings({ templateFile: "other.md" });
  h.state.source = "hang";
  const calls = h.state.sourceCalls;
  const thread = { id: "thr_child", projectId: PROJECT, status: "pending" as const };
  h.db().prepare("UPDATE card_admission_proofs_v1 SET role = 'executor'").run();
  expect(await h.check({ thread, input: { text: prompt } })).toMatchObject({ action: "reject", message: expect.stringContaining("card_admission_required") });
  h.db().prepare("UPDATE card_admission_proofs_v1 SET role = 'reader'").run();
  h.db().prepare("UPDATE tokens SET expires = ?").run(Date.now() - 1);
  expect(await h.check({ thread, input: { text: prompt } })).toMatchObject({ action: "reject", message: expect.stringContaining("Admission is invalid") });
  expect(h.count("tokens")).toBe(1);
  expect(h.count("card_admission_proofs_v1")).toBe(1);
  h.db().prepare("UPDATE tokens SET expires = ?").run(Date.now() + 60_000);
  expect(await h.check({ thread, input: { text: prompt } })).toEqual({ action: "proceed" });
  expect(h.state.sourceCalls).toBe(calls);
});

it("lets an exact proof through when no check is saved at all, since the proof alone decides", async () => {
  const h = await launcher({ policyRequired: true });
  await h.start();
  const prompt = h.prompt();
  h.db().prepare("DELETE FROM card_admission_enrollment_v1").run();
  h.state.source = "hang";
  const calls = h.state.sourceCalls;
  expect(await h.check({ input: { text: prompt } })).toEqual({ action: "proceed" });
  expect(h.state.sourceCalls).toBe(calls);
  expect(h.count("tokens")).toBe(0);
});

// 4 -----------------------------------------------------------------------------------------------
it("keeps the confirmed Off fallback after a template change, and the full proof check whenever a proof exists", async () => {
  const off = await launcher();
  await off.start();
  const offPrompt = off.prompt();
  await off.settings({ templateFile: "other.md" });
  off.state.source = "hang";
  expect(await off.check({ input: { text: offPrompt } })).toEqual({ action: "proceed" });
  expect(off.state.sourceCalls).toBe(1);

  const on = await launcher({ policyRequired: true });
  await on.start();
  const onPrompt = on.prompt();
  on.db().prepare("UPDATE card_admission_enrollment_v1 SET enrolled = 0").run();
  on.db().prepare("UPDATE card_admission_proofs_v1 SET role = 'executor'").run();
  on.state.source = "hang";
  expect(await on.check({ input: { text: onPrompt } })).toMatchObject({ action: "reject", message: expect.stringContaining("card_admission_required") });
  expect(on.count("tokens")).toBe(1);
  on.db().prepare("UPDATE card_admission_proofs_v1 SET role = 'reader'").run();
  expect(await on.check({ input: { text: onPrompt } })).toEqual({ action: "proceed" });
});

// 5 -----------------------------------------------------------------------------------------------
it("checks an existing thread's history first and never spends or binds another attempt's valid token", async () => {
  const h = await launcher();
  await h.start();
  const prompt = h.prompt();
  const before = h.count("tokens");
  const bound = h.rows();
  h.state.history = startedHistory;
  h.state.source = "hang";
  expect(await h.check({ thread: { id: "thr_old", projectId: PROJECT, status: "idle" }, attempt: "start-turn", input: { text: prompt } })).toEqual({ action: "proceed" });
  expect(h.count("tokens")).toBe(before);
  expect(h.rows()).toEqual(bound);
  // A thread with no history is a new session: it must hold its own admission, and a stranger's does not move.
  h.state.history = [];
  expect(await h.check({ thread: { id: "thr_other", projectId: PROJECT, status: "idle" }, attempt: "start-turn", input: { text: "No admission" } }))
    .toMatchObject({ action: "reject" });
  expect(h.rows()).toEqual(bound);
});

it.each([
  ["an idle thread the host restarts", { id: "thr_existing", projectId: PROJECT, status: "idle" as const }, "start-turn" as const],
  ["an active thread joining a turn", { id: "thr_existing", projectId: PROJECT, status: "active" as const }, "join-turn" as const],
])("never lets %s with no turn of its own consume an in-flight attempt's valid token or take its child", async (_name, thread, attempt) => {
  const h = await launcher({ policyRequired: true });
  const seen: { answer?: unknown; tokens?: number; rowsInFlight?: unknown; sourceCalls?: number } = {};
  h.spawn.mockImplementationOnce(async request => {
    // The attempt is in flight: its token is issued and linked, and no child is bound yet.
    seen.rowsInFlight = h.rows();
    h.state.source = "hang";
    seen.answer = await h.check({ thread, attempt, input: { text: request.prompt } });
    seen.tokens = h.count("tokens");
    seen.sourceCalls = h.state.sourceCalls;
    return makeThreadResponse({ id: "thr_child", projectId: PROJECT });
  });
  const result = await h.start();
  expect(seen.rowsInFlight).toEqual([{ phase: "dispatching", childId: null }]);
  expect(seen.answer).toMatchObject({ action: "reject", message: expect.stringContaining("existing_thread_not_started") });
  expect(seen.tokens).toBe(1);
  expect(h.state.historySignals).toHaveLength(1);
  expect(dispatchReasons(h)).toEqual([{ reason: "existing_thread_not_started", n: 1 }]);
  // The attempt then completes through its own pending thread, and the stranger never became its child.
  expect(result).toMatchObject({ outcome: "success", result: { threadId: "thr_child" } });
  expect(h.rows()).toEqual([{ phase: expect.stringMatching(/^(child_confirmed|attached)$/), childId: "thr_child" }]);
});

it("still lets a thread that already started proceed on its history without touching the token", async () => {
  const h = await launcher();
  await h.start();
  const prompt = h.prompt();
  const bound = h.rows(), tokens = h.count("tokens");
  h.state.history = startedHistory;
  expect(await h.check({ thread: idleThread, attempt: "start-turn", input: { text: prompt } })).toEqual({ action: "proceed" });
  expect(h.count("tokens")).toBe(tokens);
  expect(h.rows()).toEqual(bound);
});

it.each([
  ["codex", history("thread/started", "thread/identity", "turn/started")],
  ["claude-code", startedHistory],
  ["antigravity", history("thread/identity", "item/completed", "turn/started")],
  ["local-models", history("thread/identity", "turn/started", "turn/started")],
  ["resumed", history("thread/identity", "turn/started", "thread/identity")],
])("remembers an idle %s session that predates the gate and reads its history only once", async (_provider, events) => {
  const h = await launcher();
  h.state.history = events;
  const message = { thread: idleThread, initiator: "agent" as const, attempt: "start-turn" as const, input: { text: "Follow-up" } };
  expect(await h.check(message)).toEqual({ action: "proceed" });
  const reads = h.state.historySignals.length;
  expect(reads).toBe(2);
  // The first identity decides: a later one must not hide the turns before it.
  expect(h.state.historyRequests[0]).toEqual({ threadId: idleThread.id, types: ["thread/identity"], order: "asc", limit: "1", signal: expect.any(AbortSignal) });
  h.state.historyFault = { read: 1, kind: "fail" };
  expect(await h.check(message)).toEqual({ action: "proceed" });
  expect(h.state.historySignals).toHaveLength(reads);
  expect(dispatchReasons(h)).toEqual([]);
});

it.each([
  ["a rejected launch", history("client/turn/requested")],
  ["a rejected fork", history("turn/started", "item/completed", "client/turn/requested")],
  ["a fresh prompt-less fork", history("turn/started", "item/completed", "thread/identity")],
  ["a fresh prompt-less fork with thread/started", history("turn/started", "item/completed", "thread/started", "thread/identity")],
  ["a session with an identity and no turn", history("thread/started", "thread/identity")],
])("refuses %s and leaves another attempt's valid token and child alone", async (_name, events) => {
  const h = await launcher({ policyRequired: true });
  const seen: { answer?: unknown; tokens?: number; rows?: unknown } = {};
  h.spawn.mockImplementationOnce(async request => {
    h.state.history = events;
    seen.answer = await h.check({ thread: idleThread, attempt: "start-turn", input: { text: request.prompt } });
    seen.tokens = h.count("tokens");
    seen.rows = h.rows();
    return makeThreadResponse({ id: "thr_child", projectId: PROJECT });
  });
  await h.start();
  expect(seen.answer).toMatchObject({ action: "reject", message: expect.stringContaining("existing_thread_not_started") });
  expect(seen.tokens).toBe(1);
  expect(seen.rows).toEqual([{ phase: "dispatching", childId: null }]);
  expect(h.rows()).toEqual([{ phase: expect.any(String), childId: "thr_child" }]);
});

it("lets a fork that ran its own turn after its identity proceed", async () => {
  const h = await launcher();
  h.state.history = history("turn/started", "item/completed", "thread/identity", "turn/started");
  expect(await h.check({ thread: idleThread, input: { text: "Follow-up" } })).toEqual({ action: "proceed" });
});

// 6 -----------------------------------------------------------------------------------------------
const dispatchReasons = (h: Launcher) => h.db().prepare("SELECT reason, SUM(count) AS n FROM gate_daily_metrics WHERE operation = 'dispatch' GROUP BY reason ORDER BY reason").all();
const idleThread = { id: "thr_old", projectId: PROJECT, status: "idle" as const };

it.each([
  ["an agent", { initiator: "agent" as const }, 1 as const],
  ["a system dispatch", { initiator: "system" as const, senderThreadId: null, parentThreadId: null }, 1 as const],
  ["an agent", { initiator: "agent" as const }, 2 as const],
])("cancels %s's history check at exactly 1,000 ms and refuses with history_timeout when read %s hangs", async (_name, sender, read) => {
  const h = await launcher();
  h.state.history = startedHistory;
  h.state.historyFault = { read, kind: "hang" };
  h.state.source = "hang";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let answer: unknown;
  const pending = Promise.resolve(h.check({ thread: idleThread, input: { text: "Follow-up" }, ...sender })).then(value => { answer = value; });
  await vi.advanceTimersByTimeAsync(999);
  expect(answer).toBeUndefined();
  expect(h.state.historySignals).toHaveLength(read);
  expect(h.state.historySignals[0]!.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(h.state.historySignals[0]!.aborted).toBe(true);
  expect(answer).toMatchObject({ action: "reject", message: expect.stringContaining("history_timeout") });
  expect(String((answer as { message: string }).message)).not.toContain("history_unavailable");
  expect(dispatchReasons(h)).toEqual([{ reason: "history_timeout", n: 1 }]);
  expect(h.state.sourceCalls).toBe(0);
});

it("gives both history reads one shared second, so a slow identity read leaves the turn read only the rest", async () => {
  const h = await launcher();
  h.state.history = startedHistory;
  h.state.identityDelayMs = 600;
  h.state.historyFault = { read: 2, kind: "hang" };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let answer: unknown;
  const pending = Promise.resolve(h.check({ thread: idleThread, input: { text: "Follow-up" } })).then(value => { answer = value; });
  await vi.advanceTimersByTimeAsync(999);
  expect(h.state.historySignals).toHaveLength(2);
  expect(answer).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(answer).toMatchObject({ action: "reject", message: expect.stringContaining("history_timeout") });
  expect(dispatchReasons(h)).toEqual([{ reason: "history_timeout", n: 1 }]);
});

it.each([1 as const, 2 as const])("refuses an immediate failure of history read %s with history_unavailable, at once and without copying the SDK's error", async read => {
  const h = await launcher();
  h.state.history = startedHistory;
  h.state.historyFault = { read, kind: "fail" };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let answer: { action: string; message: string } | undefined;
  const pending = Promise.resolve(h.check({ thread: idleThread, input: { text: "Follow-up" } })).then(value => { answer = value as typeof answer; });
  // No time has passed: this is not the deadline.
  await vi.advanceTimersByTimeAsync(0);
  await pending;
  expect(answer).toMatchObject({ action: "reject", message: expect.stringContaining("history_unavailable") });
  expect(answer!.message).not.toContain("history_timeout");
  expect(answer!.message).not.toContain("sdk detail");
  expect(dispatchReasons(h)).toEqual([{ reason: "history_unavailable", n: 1 }]);
  expect(JSON.stringify(h.harness.inspection.logEntries)).not.toContain("sdk detail");
});

const humanWindow = { initiator: "user" as const, senderThreadId: null, parentThreadId: null, origin: null };

it("lets an unadmitted idle human window through without any history read, even when that read would time out", async () => {
  const h = await launcher();
  h.state.historyFault = { read: 1, kind: "hang" };
  h.state.source = "hang";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let answer: unknown;
  const pending = Promise.resolve(h.check({ thread: idleThread, input: { text: "Follow-up" }, ...humanWindow })).then(value => { answer = value; });
  await vi.advanceTimersByTimeAsync(0);
  await pending;
  expect(answer).toEqual({ action: "proceed" });
  expect(h.state.historySignals).toHaveLength(0);
  expect(dispatchReasons(h)).toEqual([]);
  // The exempt window is remembered: later turns of that thread need nothing either.
  expect(await h.check({ thread: idleThread, input: { text: "Another" }, initiator: "agent" })).toEqual({ action: "proceed" });
  expect(h.state.historySignals).toHaveLength(0);
});

it.each([
  ["a CLI start", { ...humanWindow, origin: "cli" as const }],
  ["a mixed start", { ...humanWindow, origin: "mixed" as const }],
  ["a human message with a sender thread", { ...humanWindow, senderThreadId: PARENT }],
  ["a human message with a parent thread", { ...humanWindow, parentThreadId: PARENT }],
  ["an agent child", { initiator: "agent" as const }],
  ["a system dispatch", { initiator: "system" as const, senderThreadId: null, parentThreadId: null }],
])("still reads history first for %s and refuses on its timeout", async (_name, sender) => {
  const h = await launcher();
  h.state.historyFault = { read: 1, kind: "hang" };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let answer: unknown;
  const pending = Promise.resolve(h.check({ thread: { id: "thr_ctl", projectId: PROJECT, status: "idle" }, input: { text: "Follow-up" }, ...sender })).then(value => { answer = value; });
  await vi.advanceTimersByTimeAsync(999);
  expect(answer).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(answer).toMatchObject({ action: "reject", message: expect.stringContaining("history_timeout") });
  expect(h.state.historySignals).toHaveLength(1);
  expect(dispatchReasons(h)).toEqual([{ reason: "history_timeout", n: 1 }]);
});

it("keeps the distinct immediate failure code for those controls", async () => {
  const h = await launcher();
  h.state.historyFault = { read: 1, kind: "fail" };
  expect(await h.check({ thread: idleThread, input: { text: "Follow-up" }, ...humanWindow, origin: "cli" }))
    .toMatchObject({ action: "reject", message: expect.stringContaining("history_unavailable") });
});

it("never reads history for a pending thread's first start, and lets a disabled project and a human window through", async () => {
  const h = await launcher();
  h.state.historyFault = { read: 1, kind: "hang" };
  h.state.source = "hang";
  expect(await h.check({ input: { text: "Task" } })).toMatchObject({ action: "reject" });
  expect(h.state.historySignals).toHaveLength(0);
  expect(await h.check({ initiator: "user", senderThreadId: null, parentThreadId: null, origin: null })).toEqual({ action: "proceed" });
  await h.settings({ enabled: false });
  expect(await h.check({ thread: { id: "thr_x", projectId: PROJECT, status: "idle" } })).toEqual({ action: "proceed" });
  expect(h.state.historySignals).toHaveLength(0);
  expect(h.state.sourceCalls).toBe(0);
});

// 7 -----------------------------------------------------------------------------------------------
it("still verifies the process source afresh in start and in the public mint", async () => {
  const h = await launcher({ policyRequired: true });
  expect(h.state.sourceCalls).toBe(0);
  await h.start();
  const afterStart = h.state.sourceCalls;
  expect(afterStart).toBeGreaterThan(0);
  const minted = await h.harness.behavior.callRpc("mint", { projectId: PROJECT, parentThreadId: PARENT, brief: "Review the proposed change." },
    { experimental_caller: { kind: "client" } }).catch((error: unknown) => error);
  // On a verified Card policy the public mint is refused, which it can only know after reading the source.
  expect(String(minted instanceof Error ? minted.message : JSON.stringify(minted))).toContain("card_admission_required");
  expect(h.state.sourceCalls).toBeGreaterThan(afterStart);
});
