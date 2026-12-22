import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { BB_PROJECT, MANAGER, setup } from "../../attention/fixtures";
import { operatorCloseGrantInputSchema, operatorCloseInputSchema } from "../../shared/active-gate";
import { registerActiveCardGate } from "../gate-rpc";
import { computeOccupancy } from "../occupancy";
import { getLimit, writeLimit } from "../store";
import { admit, automatedHold, LaunchUnresolvedRefusal } from "../admission";
import { getAttempt, insertAttempt, listUnresolvedGateAttempts, openGateAttemptOf } from "../gate-store";
import { grantText, insertDecision, LEAD, PAIRS, PARENT, seedAttempt, seedJournal, seedLead, seedStaffingRow, SYN, syntheticPin, type DecisionChanges, type TestPair } from "./close-support";
import { GRANT_PIN, pinFor, RESIDUAL, usePin } from "./grant";
import { GrantRefusal, registerGrant } from "./install";
import { registerTasksCli } from "../../cli";
import { closeService } from "./service";
import { inFlightBlock } from "./checks";
import { claimKey, doneKey, readOne, releaseKey } from "./store";
import { registerCloseApprovedAttemptTool, } from "./tool";
import { ORACLE_ANSWER_TOOL } from "../../structured/oracle";
import { registerOracleAnswerTool } from "../../structured/oracle-tool";
import { REGISTER_GRANT_TOOL, registerCloseGrantTool } from "./grant-tool";
import { TOOL_NAME } from "./service";

const GATE = { kind: "plugin" as const, pluginId: "spawn-gate" };
const rpcError = (code: string, message: string) => Object.assign(new Error(message), { code });
const open: { dispose: () => unknown }[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((f) => f.dispose())); });

type Behavior = {
  /** The host's answer for the child: 404 (default), a live thread, or a failure. */
  child: "gone" | "live" | "fail" | "archived";
  /** The archived list: ids it names, or a failure. */
  archived: string[] | "fail";
  /** Spawn Gate's verify answer; throws when `unreachable`. */
  verify: "ok" | "held" | "unreachable" | "wrong-child";
  /** Spawn Gate's close: settles with Work Board, then answers; `lose` settles and then loses the answer; `skip` never reaches Work Board. */
  close: "ok" | "held" | "refused" | "unreachable" | "lose" | "skip" | "wrong-answer";
  /** Runs while Spawn Gate verifies, that is between Work Board's reads and its claim: the state that changes in that gap. */
  onVerify?: () => void;
  /** Held back: every host read of the child waits for this before answering (a callback that is in flight). */
  childGate?: Promise<void>;
  /** Answers consumed one per host read of the child before `child` applies again. */
  childNext?: Behavior["child"][];
  /** Runs inside Spawn Gate's close, before it settles with Work Board: a write that lands between Work Board's last check and the settlement callback. */
  onClose?: () => void;
  /** Ids the exact-ID list read returns verbatim for each side, ignoring the filter it was given. */
  listRaw?: { archived?: string[]; unarchived?: string[] };
  /** The original dispatch marker Spawn Gate's ledger holds for the attempts: after the reservation, before the child's attach (the default), or whatever a test sets. */
  dispatchAt?: string | null;
  /** Spawn Gate's answer to the registration of its copy: installed then present (default), held, or unreachable. */
  grant?: "ok" | "held" | "unreachable" | "installed-again" | "delayed-held";
  /** For `delayed-held`: the held answer is returned only once this resolves. */
  hold?: Promise<void>;
};

/** A tracker named EXA with the three approved cards (numbered as in the grant), a lead on each, a manager, and Spawn Gate faked at its one new method. */
async function closeFixture(behavior: Partial<Behavior> = {}, options: { grant?: boolean } = {}) {
  const f = setup();
  open.push(f);
  const { bb, db, store } = f;
  const mode: Behavior = { child: "gone", archived: [], verify: "ok", close: "ok", ...behavior };
  const marker = () => mode.dispatchAt === undefined ? "2000-01-01T00:00:05.000Z" : mode.dispatchAt;
  registerActiveCardGate(bb, store);
  const service = closeService(bb, store);
  registerCloseApprovedAttemptTool(bb, store, service);
  registerCloseGrantTool(bb, store);
  const anv = store.tasks.createProject({ name: "Example tracker", prefix: "EXA", color: "blue", linkedBbProjectId: BB_PROJECT });
  store.tasks.updateProject(anv.id, { statuses: [{ id: "backlog", name: "Backlog" }, { id: "todo", name: "Todo" }, { id: "in_progress", name: "In Progress" }, { id: "in_review", name: "In Review" }, { id: "in_testing", name: "In Testing" }, { id: "done", name: "Done" }, { id: "canceled", name: "Canceled" }] });
  db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(anv.id, MANAGER, new Date().toISOString());
  const sg: { calls: Record<string, unknown>[]; settles: unknown[]; grantCalls: Record<string, unknown>[] } = { calls: [], settles: [], grantCalls: [] };
  usePin(bb, syntheticPin());
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });

  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === PARENT) return makeThreadResponse({ id: PARENT, projectId: BB_PROJECT, parentThreadId: null, status: "idle" } as never);
    if (PAIRS.some((pair) => pair.childThreadId === threadId)) {
      if (mode.childGate) await mode.childGate;
      const next = mode.childNext?.shift();
      const state = next ?? mode.child;
      if (state === "fail") throw new Error("host unavailable");
      if (state === "live") return makeThreadResponse({ id: threadId, projectId: BB_PROJECT, parentThreadId: PARENT, status: "idle" } as never);
      if (state === "archived") return makeThreadResponse({ id: threadId, projectId: BB_PROJECT, parentThreadId: PARENT, status: "idle", archivedAt: 1 } as never);
      throw rpcError("thread_not_found", "no such thread");
    }
    throw rpcError("thread_not_found", "no such thread");
  });
  f.harness.sdk.stub("threads.list", async ({ threadIds, archived }: { threadIds?: string[]; archived?: boolean }) => {
    if (mode.archived === "fail") throw new Error("list unavailable");
    // A raw contradictory answer: returned as it is for the side asked, whatever the filter said (the mock does not filter it away).
    const raw = archived ? mode.listRaw?.archived : mode.listRaw?.unarchived;
    if (raw) return raw.map((id) => makeThreadResponse({ id, projectId: BB_PROJECT, parentThreadId: PARENT, status: "idle", ...(archived ? { archivedAt: 1 } : {}) } as never));
    // The installed exact-ID read: only the named ids, only on the side asked for (archived or not).
    return archived ? mode.archived.filter((id) => (threadIds ?? []).includes(id)).map((id) => makeThreadResponse({ id, projectId: BB_PROJECT, parentThreadId: PARENT, status: "idle", archivedAt: 1 } as never)) : [];
  });
  f.harness.sdk.stub("plugins.callRpc", async (args: { pluginId: string; method: string; input: unknown }) => {
    if (args.pluginId === "spawn-gate" && args.method === "activeCards.operatorCloseGrant.v1") {
      const given = operatorCloseGrantInputSchema.parse(args.input);
      sg.grantCalls.push(given);
      if (mode.grant === "unreachable") throw new Error("socket closed");
      if (mode.grant === "held") return { status: "held", message: "read_unavailable: the ledger cannot be read", retryable: true };
      if (mode.grant === "delayed-held" && sg.grantCalls.length === 1) { await mode.hold; return { status: "held", message: "read_unavailable: a delayed answer", retryable: true }; }
      return { status: sg.grantCalls.length === 1 || mode.grant === "installed-again" ? "installed" : "present", pairs: given.pairs.length };
    }
    if (args.pluginId !== "spawn-gate" || args.method !== "activeCards.operatorClose.v1") throw rpcError("unknown_method", "unknown method");
    const input = operatorCloseInputSchema.parse(args.input);
    sg.calls.push(input);
    const named = { attemptId: input.attemptId, reservationId: input.reservationId, childThreadId: input.childThreadId };
    if (input.phase === "verify") {
      mode.onVerify?.();
      if (mode.verify === "unreachable") throw new Error("socket closed");
      if (mode.verify === "held") return { status: "held", message: "Spawn Gate sees a live admission", retryable: true };
      return { status: "verified", ...named, ...(marker() ? { dispatchAt: marker() } : {}), ...(mode.verify === "wrong-child" ? { childThreadId: "thr_other" } : {}) };
    }
    if (mode.close === "unreachable") throw new Error("socket closed");
    // Spawn Gate compares the marker it was sent with its own ledger.
    if (input.expectedDispatchAt !== marker()) return { status: "held", message: "binding_changed: the dispatch marker differs", retryable: false };
    mode.onClose?.();
    if (mode.close === "held") return { status: "held", message: "Spawn Gate is not ready", retryable: true };
    if (mode.close === "refused") return { status: "held", message: "state_changed: the row changed", retryable: false };
    if (mode.close === "wrong-answer") return { status: "closed", ...named };
    if (mode.close !== "skip") {
      const receipt = await f.call("activeCards.settle.v1", { attemptId: input.attemptId, reservationId: input.reservationId, outcome: "child_stopped", threadId: input.childThreadId, operatorClose: true }, GATE);
      sg.settles.push(receipt);
      if (receipt.status === "held") return { status: "held", message: receipt.message, retryable: receipt.retryable };
    }
    if (mode.close === "lose") throw new Error("socket closed before the answer");
    return { status: "closed", ...named };
  });

  const env = { db, store, tracker: f.tracker };
  let holder: string | undefined;
  /** The owner's decision question, on its own card (the one the manager names when installing); calling it again changes the stored question, not the card. */
  const decision = (changes: DecisionChanges = {}) => { holder = insertDecision(env, changes, holder); };
  const holderKey = () => store.tasks.getTask(holder!)!.key;
  const manager = MANAGER;
  /** The manager's install of the grant, as `bb work-board operator-close grant` does it. */
  const install = async (text: string = grantText(), caller: string | null | undefined = manager) => {
    const result = await registerGrant(bb, store, { caller: caller ?? undefined, key: holderKey(), text });
    if (!result.ok) throw new GrantRefusal(result.text);
    return result.text;
  };
  const built = new Map<string, { id: string }>();
  let installed = false;
  const behavior_installs = options.grant !== false;
  const lead = (taskId: string, threadId: string) => seedLead(env, taskId, threadId);
  const journal = (taskId: string, child: string) => seedJournal(env, taskId, child);
  const staffingRow = (taskId: string, attemptId: string, state: string, threadId: string | null = null, role = "executor") => seedStaffingRow(env, taskId, attemptId, state, threadId, role);
  /** One approved card as it stands in the live data: an unknown attempt without a child, the child's three journal records, the lead attached, no staffing record unless the pair has one. */
  async function build(pair: TestPair, options: { journal?: "full" | "none"; staffing?: boolean; lead?: boolean } = {}) {
    const task = store.tasks.createTask({ projectId: anv.id, title: `Card ${pair.key}`, status: "in_progress" });
    db.prepare("UPDATE tasks SET number=? WHERE id=?").run(Number(pair.key.split("-")[1]), task.id);
    seedAttempt(env, anv.id, task.id, pair);
    if (options.lead !== false) lead(task.id, LEAD);
    if (options.journal !== "none") journal(task.id, pair.childThreadId);
    if (options.staffing ?? pair.staffing) staffingRow(task.id, pair.attemptId, "unknown");
    built.set(pair.key, task);
    return task;
  }
  /** The requested card, with the other two approved cards made beside it and the grant installed once (unless the test installs it itself), as the live data has all three. */
  async function card(pair: TestPair, options: { journal?: "full" | "none"; staffing?: boolean; lead?: boolean } = {}) {
    const existing = built.get(pair.key);
    if (existing) return existing as Awaited<ReturnType<typeof build>>;
    const task = await build(pair, options);
    for (const other of PAIRS) if (!built.has(other.key)) await build(other);
    if (behavior_installs && !installed) { installed = true; await install(); }
    return task;
  }
  const tool = (key: string, caller: string | undefined, pair: Partial<TestPair> = {}) => {
    const row = PAIRS.find((entry) => entry.key === key)!;
    return f.harness.callAgentTool(TOOL_NAME, { key, attemptId: row.attemptId, reservationId: row.reservationId, childThreadId: row.childThreadId, ...pair }, (caller ? { threadId: caller } : {}) as never);
  };
  const audit = () => db.prepare<[], { id: number; path: string; actor: string; outcome: string; dedupe: string | null; cause: string; task_key: string | null }>("SELECT id, path, actor, outcome, dedupe, cause, task_key FROM active_card_audit ORDER BY id").all();
  const closeRows = () => audit().filter((row) => row.path === "operator close");
  const attemptOf = (pair: TestPair) => getAttempt(db, pair.attemptId)!;
  const text = (result: unknown) => typeof result === "string" ? result : JSON.stringify(result);
  const refused = (result: unknown) => text(result).includes("isError") || /nothing was (changed|read)/.test(text(result)) || (result as { isError?: boolean })?.isError === true;
  const json = (result: unknown) => JSON.parse(typeof result === "string" ? result : (result as { content: { text: string }[] }).content[0]!.text);
  return { ...f, mode, sg, service, anv, decision, install, holderKey, card, lead, journal, staffingRow, tool, audit, closeRows, attemptOf, text, refused, json };
}

it("accepts the same historical started child only during settlement", async () => {
  const f = await closeFixture({}, { grant: false });
  const pair = PAIRS.find(entry => entry.staffing)!;
  await f.card(pair);
  const attempt = f.attemptOf(pair);
  const binding = { ...pair, taskId: attempt.taskId, workBoardProjectId: attempt.projectId, bbProjectId: attempt.bbProjectId, parentThreadId: attempt.parentThreadId, role: attempt.role };
  f.db.prepare("UPDATE staffing_attempts SET state='started', thread_id=? WHERE attempt_id=?").run(pair.childThreadId, pair.attemptId);
  expect(inFlightBlock(f.db, attempt, binding, "before")).toMatch(/not exactly/);
  expect(inFlightBlock(f.db, attempt, binding, "settling")).toBeNull();
  f.db.prepare("UPDATE staffing_attempts SET thread_id='thr_other' WHERE attempt_id=?").run(pair.attemptId);
  expect(inFlightBlock(f.db, attempt, binding, "settling")).toMatch(/not exactly/);
});

const PAIR_ROWS = PAIRS.map((pair) => [pair.key, pair] as const);
const unchanged = (f: Awaited<ReturnType<typeof closeFixture>>, pair: TestPair) => {
  const row = f.attemptOf(pair);
  expect(row).toMatchObject({ state: "unknown", threadId: null, outcomeCause: null });
  expect(f.closeRows()).toEqual([]);
};

describe("the owner-approved close of an exact attempt", () => {
  describe.each(PAIR_ROWS)("%s", (_key, pair) => {
    it("closes the exact attempt as child_stopped for its historical child, writing the approval, the release and the completion once", async () => {
      const f = await closeFixture();
      f.decision();
      const task = await f.card(pair);
      const result = f.json(await f.tool(pair.key, MANAGER));
      expect(result).toMatchObject({ status: "closed", key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId, operator: MANAGER, decision: { questionId: SYN.decisionId, revision: 2, optionId: SYN.optionId } });
      // The attempt is released as child_stopped with the stored child; the slot is free; nothing attached the child or wrote a no-start.
      expect(f.attemptOf(pair)).toMatchObject({ state: "released", threadId: pair.childThreadId, outcomeCause: "child_stopped" });
      expect(openGateAttemptOf(f.db, task.id)).toBeUndefined();
      expect(listUnresolvedGateAttempts(f.db, f.anv.id).filter((row) => row.attemptId === pair.attemptId)).toEqual([]);
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, pair.childThreadId)).toEqual({ n: 0 });
      expect(f.attemptOf(pair).outcomeCause).not.toBe("no_start");
      // The audit names the decision and the operator on every new row, in order: claim, release, completion.
      const rows = f.audit().filter((row) => row.task_key === pair.key);
      expect(rows.map((row) => `${row.path}/${row.outcome}`)).toEqual(["operator close/held", "operator close/reservation_released", "spawn gate/reservation_released", "operator close/reservation_released"]);
      expect(rows.map((row) => row.dedupe)).toEqual([claimKey(pair.attemptId), releaseKey(pair.attemptId), null, doneKey(pair.attemptId)]);
      for (const row of rows) expect(row.cause).toContain(SYN.decisionId);
      expect(rows[0]!.actor).toBe(MANAGER);
      expect(rows[3]!.actor).toBe(MANAGER);
      expect(rows[2]!.cause).toContain(MANAGER);
      // Spawn Gate was asked to verify, then to close, with the exact immutable binding of the row.
      expect(f.sg.calls.map((call) => call.phase)).toEqual(["verify", "close"]);
      expect(f.sg.calls[1]).toMatchObject({ attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId, taskId: task.id, taskKey: pair.key, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor", operatorThreadId: MANAGER });
    });

    it("answers a finished close from its stored rows, with no write and no call", async () => {
      const f = await closeFixture();
      f.decision();
      await f.card(pair);
      await f.tool(pair.key, MANAGER);
      const before = f.audit();
      const calls = f.sg.calls.length;
      const again = f.json(await f.tool(pair.key, MANAGER));
      expect(again).toMatchObject({ status: "closed", operator: MANAGER });
      // Another authorized session reads the same finished result; nothing is written for it either.
      expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed", operator: MANAGER });
      expect(f.audit()).toEqual(before);
      expect(f.sg.calls.length).toBe(calls);
      expect(f.attemptOf(pair)).toMatchObject({ state: "released", threadId: pair.childThreadId });
    });
  });

  describe("who may close, and which rows", () => {
    it("accepts only the host-attested current manager of the card's project: a card's lead, a former manager, a stranger and a call without a thread are refused with one answer and no write", async () => {
      const f = await closeFixture();
      f.decision();
      const pair = PAIRS[1]!;
      const task = await f.card(pair);
      for (const caller of ["thr_stranger", LEAD, undefined]) expect(f.refused(await f.tool(pair.key, caller))).toBe(true);
      // The answer is the same for a stranger on a real card and for a request outside the grant, so nothing about the card or its attempt is revealed.
      const row = { key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId };
      expect(f.text(await f.harness.callAgentTool(TOOL_NAME, row, { threadId: LEAD } as never))).toBe(f.text(await f.harness.callAgentTool(TOOL_NAME, { ...row, key: "EXA-9" }, { threadId: LEAD } as never)));
      unchanged(f, pair);
      expect(f.sg.calls).toEqual([]);
      // The manager changes before the close: the former manager has no authority any more, the new one has.
      f.db.prepare("UPDATE attention_manager SET manager='thr_manager2' WHERE tracker_id=?").run(f.anv.id);
      expect(f.refused(await f.tool(pair.key, MANAGER))).toBe(true);
      unchanged(f, pair);
      expect(f.json(await f.tool(pair.key, "thr_manager2"))).toMatchObject({ status: "closed", operator: "thr_manager2" });
      void task;
    });

    it.each([
      ["a fourth card", { key: "EXA-1" }],
      ["another attempt id", { attemptId: "00000000-0000-4000-8000-000000000000" }],
      ["another reservation id", { reservationId: "00000000-0000-4000-8000-000000000001" }],
      ["another child", { childThreadId: "thr_other" }],
      ["a child of another row", { childThreadId: PAIRS[0]!.childThreadId }],
    ])("refuses %s: a request names a row of the table and adds nothing to it", async (_label, wrong) => {
      const f = await closeFixture();
      f.decision();
      const pair = PAIRS[1]!;
      await f.card(pair);
      expect(f.refused(await f.tool(pair.key, MANAGER, wrong as Partial<TestPair>))).toBe(true);
      unchanged(f, pair);
      expect(f.sg.calls).toEqual([]);
    });

    it("never takes an operator, a decision or a pair from the request: unknown fields are invalid input", async () => {
      const f = await closeFixture();
      f.decision();
      const pair = PAIRS[1]!;
      await f.card(pair);
      await expect(f.harness.callAgentTool(TOOL_NAME, { key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId, operator: MANAGER, decisionId: "x" }, { threadId: "thr_stranger" } as never)).rejects.toThrow(/Unrecognized keys/);
      unchanged(f, pair);
    });
  });

  describe("the owner's recorded decision", () => {
    it.each([
      ["is not recorded", undefined],
      ["selects another option", { option: SYN.otherOptionId }],
      ["is at another revision", { revision: 3 }],
      ["is withdrawn", { withdrawn: true, answeredBy: null, selected: [] as string[] }],
      ["is replaced", { superseded: true }],
      ["has no answer", { answeredBy: null, selected: [] as string[] }],
      ["is an agent-written answer under the owner's label", { record: "agent-mark" as const }],
      ["has no stored answer record", { record: "missing" as const }],
    ])("writes nothing when it %s", async (_label, changes) => {
      const f = await closeFixture();
      f.decision();
      const pair = PAIRS[0]!;
      await f.card(pair);
      // The question changes after the grant was installed: the close finds it unusable and writes nothing.
      if (changes) f.decision(changes); else f.db.prepare("DELETE FROM task_questions WHERE id=?").run(SYN.decisionId);
      expect(f.refused(await f.tool(pair.key, MANAGER))).toBe(true);
      unchanged(f, pair);
      expect(f.sg.calls).toEqual([]);
    });
  });

  describe("the claim's own compare-and-set, against what changes while Spawn Gate verifies", () => {
    const pair = PAIRS[1]!;
    const gap: [string, (f: Awaited<ReturnType<typeof closeFixture>>, task: { id: string }) => void, RegExp][] = [
      ["the attempt row changes", (f) => { f.db.prepare("UPDATE active_card_gate_attempts SET updated_at='2000-01-03T00:00:00.000Z' WHERE attempt_id=?").run(pair.attemptId); }, /changed while it was checked/],
      ["the operator stops being the manager", (f) => { f.db.prepare("UPDATE attention_manager SET manager='thr_manager2' WHERE tracker_id=?").run(f.anv.id); }, /no longer the project's manager/],
      ["a local launch opens", (f, task) => { f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, thread_id, created_at, updated_at, expires_at) VALUES ('res2', ?, ?, 'manual start', 'thr_lead', 'reserved', NULL, ?, ?, ?)").run(f.anv.id, task.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 60_000).toISOString()); }, /checks changed while they ran/],
      ["a staffing claim opens", (f, task) => f.staffingRow(task.id, "second", "claimed", null, "qa"), /checks changed while they ran/],
      ["the owner's decision is replaced", (f) => f.decision({ superseded: true }), /checks changed while they ran/],
      ["the child's journal changes", (f, task) => { f.store.tasks.createComment({ taskId: task.id, threadId: pair.childThreadId, kind: "system", authorName: "Work Board", body: `Thread attached: @thread:${pair.childThreadId}` }); }, /journal does not fit the dispatch marker/],
    ];
    it.each(gap)("writes no claim when %s", async (_label, change, reason) => {
      const f = await closeFixture();
      f.decision();
      const task = await f.card(pair);
      f.mode.onVerify = () => change(f, task);
      const result = await f.tool(pair.key, MANAGER);
      expect(f.refused(result)).toBe(true);
      expect(f.text(result)).toMatch(reason);
      expect(f.closeRows()).toEqual([]);
      expect(f.audit().filter((row) => row.path === "spawn gate")).toEqual([]);
      expect(f.sg.calls.map((call) => call.phase)).toEqual(["verify"]);
    });
  });

  describe("reads that must all agree before anything is written", () => {
    const refusals: [string, (f: Awaited<ReturnType<typeof closeFixture>>, pair: TestPair, task: { id: string }) => void | Promise<void>, Partial<Behavior> | undefined, RegExp][] = [
      ["the host still shows the child", () => undefined, { child: "live" }, /The host still shows thr_/],
      ["the host cannot be read for the child", () => undefined, { child: "fail" }, /could not be read for thr_/],
      ["the child is in the archived list", () => undefined, { archived: ["thr_childone", "thr_childtwo", "thr_childthree"] }, /archived list/],
      ["the archived list cannot be read", () => undefined, { archived: "fail" }, /archived list could not be read/],
      ["Spawn Gate holds its side", () => undefined, { verify: "held" }, /Spawn Gate sees a live admission/],
      ["Spawn Gate cannot be reached", () => undefined, { verify: "unreachable" }, /could not be reached/],
      ["Spawn Gate verifies another child", () => undefined, { verify: "wrong-child" }, /another attempt or child/],
      ["the original dispatch marker is after the attach (reserve < attach < dispatch)", () => undefined, { dispatchAt: "2999-01-01T00:00:00.000Z" }, /does not fit the dispatch marker: the attach of thr_.* is not strictly after 2999/],
      ["the original dispatch marker equals the attach time", (f: Awaited<ReturnType<typeof closeFixture>>, pair: TestPair, task: { id: string }) => { const at = f.db.prepare<[string, string], { created_at: string }>("SELECT created_at FROM comments WHERE task_id=? AND thread_id=? ORDER BY rowid LIMIT 1").get(task.id, pair.childThreadId)!.created_at; f.mode.dispatchAt = at; }, undefined, /is not strictly after /],
      ["Spawn Gate names no dispatch marker", () => undefined, { dispatchAt: null }, /did not name the original dispatch marker/],
      ["Spawn Gate names an unparseable dispatch marker", () => undefined, { dispatchAt: "not-a-time" }, /did not name the original dispatch marker/],
      ["the journal has no missing detach", (f, _pair, task) => { f.db.prepare("DELETE FROM comments WHERE task_id=? AND body LIKE 'Thread detached (missing)%'").run(task.id); }, undefined, /journal for thr_.* has 2 records/],
      ["the journal has no completed turn", (f, _pair, task) => { f.db.prepare("DELETE FROM comments WHERE task_id=? AND body LIKE '%completed — final message posted%'").run(task.id); }, undefined, /journal for thr_.* has 2 records/],
      ["the journal has a later record of the child", (f, pair, task) => { f.store.tasks.createComment({ taskId: task.id, threadId: pair.childThreadId, kind: "system", authorName: "Work Board", body: `Thread attached: @thread:${pair.childThreadId}` }); }, undefined, /journal for thr_.* has 4 records/],
      ["the journal's attach is not after the attempt's admission", (f) => { f.db.prepare("UPDATE active_card_gate_attempts SET created_at='2999-01-01T00:00:00.000Z'").run(); }, undefined, /attach of thr_.* is not strictly after 2999/],
      ["the child is still linked to the card", (f, pair, task) => { f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: pair.childThreadId, presetName: "Worker", title: "Worker", liveStatus: "idle", role: "executor" } as never); }, undefined, /is still linked to the card/],
      ["a local launch reservation is open", (f, _pair, task) => { f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, thread_id, created_at, updated_at, expires_at) VALUES ('res1', ?, ?, 'manual start', 'thr_lead', 'reserved', NULL, ?, ?, ?)").run(f.anv.id, task.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 60_000).toISOString()); }, undefined, /launch of this card is reserved/],
      ["a schedule start is launching", (f, _pair, task) => { f.db.prepare("INSERT INTO scheduled_starts(id, task_id, project_id, start_at, mode, setter, state, launch_id, parent_thread_id, created_at, updated_at) VALUES ('s1', ?, ?, ?, 'spawn_gate', 'thr_lead', 'launching', 'launch_other', 'thr_parent', ?, ?)").run(task.id, f.anv.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString()); }, undefined, /start of this card is launching/],
      ["a scheduled start that matches the attempt's own launch is launching", (f, pair, task) => { f.db.prepare("UPDATE active_card_gate_attempts SET launch_id='launch_same' WHERE attempt_id=?").run(pair.attemptId); f.db.prepare("INSERT INTO scheduled_starts(id, task_id, project_id, start_at, mode, setter, state, launch_id, parent_thread_id, created_at, updated_at) VALUES ('s2', ?, ?, ?, 'spawn_gate', 'thr_lead', 'launching', 'launch_same', 'thr_parent', ?, ?)").run(task.id, f.anv.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString()); }, undefined, /start of this card is launching/],
      ["a scheduled start that matches the attempt's own launch is unknown", (f, pair, task) => { f.db.prepare("UPDATE active_card_gate_attempts SET launch_id='launch_same' WHERE attempt_id=?").run(pair.attemptId); f.db.prepare("INSERT INTO scheduled_starts(id, task_id, project_id, start_at, mode, setter, state, launch_id, parent_thread_id, created_at, updated_at) VALUES ('s3', ?, ?, ?, 'spawn_gate', 'thr_lead', 'unknown', 'launch_same', 'thr_parent', ?, ?)").run(task.id, f.anv.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString()); }, undefined, /start of this card is unknown/],
      ["a queue start is sending", (f, _pair, task) => { f.db.prepare("INSERT INTO queue_starts(id, task_id, project_id, stay, thread_id, state, marker, actor, attempted_at, created_at, updated_at) VALUES ('q1', ?, ?, 'stay1', 'thr_lead', 'sending', 'm', 'thr_lead', ?, ?, ?)").run(task.id, f.anv.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString()); }, undefined, /queue start of this card is sending/],
      ["the attempt is no longer unknown", (f, pair) => { f.db.prepare("UPDATE active_card_gate_attempts SET state='reserved' WHERE attempt_id=?").run(pair.attemptId); }, undefined, /not an unknown one without a bound child/],
      ["the attempt already has a bound child", (f, pair) => { f.db.prepare("UPDATE active_card_gate_attempts SET thread_id='thr_bound' WHERE attempt_id=?").run(pair.attemptId); }, undefined, /not an unknown one without a bound child/],
    ];
    it.each(refusals)("writes nothing when %s", async (_label, change, behavior, reason) => {
      const f = await closeFixture(behavior);
      f.decision();
      const pair = PAIRS[0]!;
      const task = await f.card(pair);
      await change(f, pair, task);
      const state = JSON.stringify(f.attemptOf(pair));
      const result = await f.tool(pair.key, MANAGER);
      expect(f.refused(result)).toBe(true);
      expect(f.text(result)).toMatch(reason);
      expect(f.closeRows()).toEqual([]);
      expect(f.audit().filter((row) => row.path === "spawn gate")).toEqual([]);
      expect(JSON.stringify(f.attemptOf(pair))).toBe(state);
      // Only a verify can have reached Spawn Gate; a close never did, and no approval was spent.
      expect(f.sg.calls.every((call) => call.phase === "verify")).toBe(true);
    });

    it("counts a staffing claim of the card as in flight for the two cards without a staffing record of their own", async () => {
      for (const pair of [PAIRS[0]!, PAIRS[2]!]) {
        const f = await closeFixture();
        f.decision();
        const task = await f.card(pair);
        f.staffingRow(task.id, "other-attempt", "claimed");
        expect(f.refused(await f.tool(pair.key, MANAGER))).toBe(true);
        unchanged(f, pair);
      }
    });

    it("expects exactly the attempt's own historical unknown staffing record on the staffing pair, and nothing else", async () => {
      const pair = PAIRS[1]!;
      for (const setup of [
        (f: Awaited<ReturnType<typeof closeFixture>>, task: { id: string }) => f.staffingRow(task.id, "second", "claimed", null, "qa"),
        (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE staffing_attempts SET state='in_progress'").run(),
        (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("DELETE FROM staffing_attempts").run(),
        (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE staffing_attempts SET thread_id='thr_other'").run(),
      ]) {
        const f = await closeFixture();
        f.decision();
        const task = await f.card(pair);
        setup(f, task);
        expect(f.refused(await f.tool(pair.key, MANAGER))).toBe(true);
        unchanged(f, pair);
      }
    });

    it("lets an already recorded staffing started record of another attempt stand beside it", async () => {
      const pair = PAIRS[1]!;
      const f = await closeFixture();
      f.decision();
      const task = await f.card(pair);
      f.staffingRow(task.id, "earlier", "started", "thr_earlier", "qa");
      expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
    });
  });
});

describe("convergence between the two plugins", () => {
  const pair = PAIRS[1]!;
  /** Spawn Gate's settlement inside the close: tagged `operatorClose` for the child_stopped of its child, as the close sends it; `tagged: false` is the ordinary report. */
  const settle = (f: Awaited<ReturnType<typeof closeFixture>>, p: TestPair, outcome = "child_stopped", threadId: string | null = p.childThreadId, reservationId = p.reservationId, tagged = true) =>
    f.call("activeCards.settle.v1", { attemptId: p.attemptId, reservationId, outcome, ...(threadId ? { threadId } : {}), ...(tagged && outcome === "child_stopped" && threadId ? { operatorClose: true } : {}) }, GATE);
  /** A close whose claim is written and whose Spawn Gate close then fails: the approval is spent, the old attempt still holds the slot. */
  async function claimed(behavior: Partial<Behavior> = { close: "held" }) {
    const f = await closeFixture(behavior);
    f.decision();
    const task = await f.card(pair);
    const first = f.json(await f.tool(pair.key, MANAGER));
    return { f, task, first };
  }

  it("keeps the old attempt held through a partly finished close, then finishes it from the claim without spending again", async () => {
    const { f, task, first } = await claimed();
    expect(first).toMatchObject({ status: "claimed", reason: { source: "spawn_gate", message: "Spawn Gate is not ready", retryable: true }, message: expect.stringContaining("nothing is settled"), nextStep: expect.stringContaining("approval is not spent") });
    expect(f.closeRows().map((row) => `${row.outcome}/${row.dedupe}`)).toEqual([`held/${claimKey(pair.attemptId)}`]);
    expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    // The paired fence: the old attempt still blocks any new admission of the card.
    expect(openGateAttemptOf(f.db, task.id)?.attemptId).toBe(pair.attemptId);
    expect(await f.call("activeCards.reserve.v1", { attemptId: "att_new", taskId: task.id, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor" }, GATE)).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    f.mode.close = "ok";
    const done = f.json(await f.tool(pair.key, MANAGER));
    expect(done).toMatchObject({ status: "closed" });
    // The retry went straight to Spawn Gate's close: one verify in all, two closes, one claim, one release, one completion.
    expect(f.sg.calls.map((call) => call.phase)).toEqual(["verify", "close", "close"]);
    expect(f.audit().filter((row) => row.task_key === pair.key).map((row) => `${row.path}/${row.outcome}`)).toEqual(["operator close/held", "operator close/reservation_released", "spawn gate/reservation_released", "operator close/reservation_released"]);
  });

  it("parks the claim, with the exact reason, when Spawn Gate's re-check fails after a good verify: nothing settles, the approval is unspent and the retry reuses the claim", async () => {
    const f = await closeFixture();
    f.decision();
    const task = await f.card(pair);
    const originalClose = f.mode.close;
    void originalClose;
    f.mode.close = "held";
    const first = f.json(await f.tool(pair.key, MANAGER));
    expect(first).toMatchObject({ status: "claimed", reason: { source: "spawn_gate", message: "Spawn Gate is not ready", retryable: true } });
    expect(first.closedAt).toBeUndefined();
    // 1. Nothing settled or released on either side. 2. Both fences hold; the approval is unspent (no release row, no completion).
    expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null, outcomeCause: null });
    expect(f.audit().filter((row) => row.path === "spawn gate")).toEqual([]);
    expect(f.closeRows().map((row) => row.outcome)).toEqual(["held"]);
    // No attach, no child published on the card, no session link or role written by the failed close.
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, pair.childThreadId)).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM comments WHERE task_id=?").get(task.id)).toEqual({ n: 3 });
    expect(openGateAttemptOf(f.db, task.id)?.attemptId).toBe(pair.attemptId);
    expect(await f.call("activeCards.reserve.v1", { attemptId: "att_new", taskId: task.id, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor" }, GATE)).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    // 3. The readback says claimed, not settled, with that exact reason. 4. The same call reuses the one claim and closes.
    const claim = f.closeRows()[0]!;
    f.mode.close = "ok";
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
    expect(f.closeRows().filter((row) => row.dedupe === claimKey(pair.attemptId)).map((row) => row.id)).toEqual([claim.id]);
    expect(f.audit().filter((row) => row.path === "spawn gate")).toHaveLength(1);
  });

  it("reports a definite re-check refusal from Spawn Gate as claimed and not retryable, and still reuses the claim afterwards", async () => {
    const { f } = await claimed({ close: "refused" });
    const again = f.json(await f.tool(pair.key, MANAGER));
    expect(again).toMatchObject({ status: "claimed", reason: { source: "spawn_gate", message: "state_changed: the row changed", retryable: false }, nextStep: expect.stringContaining("repeating the call will not change it") });
    expect(again.nextStep).not.toContain("Call this tool again");
    // The claim stays visible as not settled, and a real ordinary path is open: the host now shows the child archived, the child is bound and the ordinary child_stopped releases it.
    expect(f.audit().filter((row) => row.path === "spawn gate")).toEqual([]);
    f.mode.child = "archived";
    expect(await f.call("activeCards.settle.v1", { attemptId: pair.attemptId, reservationId: pair.reservationId, outcome: "unknown", threadId: pair.childThreadId }, GATE)).toMatchObject({ status: "unknown", threadId: pair.childThreadId });
    expect(await f.call("activeCards.settle.v1", { attemptId: pair.attemptId, reservationId: pair.reservationId, outcome: "child_stopped", threadId: pair.childThreadId }, GATE)).toMatchObject({ status: "released" });
    expect(f.text(await f.tool(pair.key, MANAGER))).toMatch(/settled by another path or changed since the claim/);
    expect(f.sg.calls.filter((call) => call.phase === "close")).toHaveLength(2);
    expect(f.closeRows()).toHaveLength(1);
    // That release is the ordinary one, not this close's: no release marker, the row is not spent, and no new launch stays fenced.
    expect(f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId))).toEqual([]);
    expect(openGateAttemptOf(f.db, f.store.tasks.getTaskByKey(pair.key)!.id)).toBeUndefined();
  });

  it("sends Spawn Gate the project, the real journal times of the child and the exact binding, on verify and on close", async () => {
    const f = await closeFixture();
    f.decision();
    const task = await f.card(pair);
    await f.tool(pair.key, MANAGER);
    const times = f.db.prepare<[string], { created_at: string }>("SELECT created_at FROM comments WHERE task_id=? AND thread_id IS NOT NULL ORDER BY rowid").all(task.id).map((row) => row.created_at);
    for (const call of f.sg.calls) {
      expect(call).toMatchObject({ workBoardProjectId: f.anv.id, taskId: task.id, taskKey: pair.key, facts: {
        attachedAt: { at: times[0], source: "wb-journal:title-attach" }, finalMessageAt: { at: times[1], source: "wb-journal:final-message" }, detachedMissingAt: { at: times[2], source: "wb-journal:detach-missing" } } });
      for (const fact of Object.values(call.facts as Record<string, { at: string }>)) expect(Date.parse(fact.at)).not.toBeNaN();
    }
  });

  it("finishes only the missing side after a lost reply that came after both writes of Spawn Gate's close", async () => {
    const { f, first } = await claimed({ close: "lose" });
    // The readback reports the stage it really is at: Work Board's release is committed and the approval is spent; only Spawn Gate's confirmation is pending.
    expect(first).toMatchObject({ status: "released", message: expect.stringContaining("release is committed and the approval is spent"), nextStep: expect.stringContaining("nothing new is spent") });
    expect(first.message).not.toContain("nothing is settled");
    // Work Board's attempt is already released by the settlement, but nothing says closed yet.
    expect(f.attemptOf(pair)).toMatchObject({ state: "released", threadId: pair.childThreadId, outcomeCause: "child_stopped" });
    expect(f.closeRows().map((row) => row.dedupe)).toEqual([claimKey(pair.attemptId), releaseKey(pair.attemptId)]);
    const releases = f.audit().filter((row) => row.path === "spawn gate").length;
    f.mode.close = "ok";
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
    expect(f.audit().filter((row) => row.path === "spawn gate").length).toBe(releases);
    expect(f.closeRows().map((row) => row.dedupe)).toEqual([claimKey(pair.attemptId), releaseKey(pair.attemptId), doneKey(pair.attemptId)]);
    expect(f.attemptOf(pair)).toMatchObject({ state: "released", threadId: pair.childThreadId });
  });

  describe("capacity through the matching completion", () => {
    const reserveFor = (f: Awaited<ReturnType<typeof closeFixture>>, taskId: string, attemptId: string) =>
      f.call("activeCards.reserve.v1", { attemptId, taskId, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor" }, GATE);
    const capAt = (f: Awaited<ReturnType<typeof closeFixture>>, limit: number) => { writeLimit(f.db, f.anv.id, limit, getLimit(f.db, f.anv.id).revision); };

    it("counts the released-but-incomplete attempt against capacity for a different eligible card: held after the release with the reply lost, admitted after the exact completion", async () => {
      const f = await closeFixture({ close: "lose" });
      f.decision();
      await f.card(pair, { lead: false });
      const other = f.store.tasks.createTask({ projectId: f.anv.id, title: "A different eligible card", status: "in_progress" });
      // The three approved attempts hold three slots; the project is at its cap.
      capAt(f, 3);
      expect(await reserveFor(f, other.id, "att_other_1")).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
      // Work Board's release commits and the reply to the close is lost: the attempt is released, the completion row is not written.
      expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "released" });
      expect(f.attemptOf(pair).state).toBe("released");
      expect(f.closeRows().map((row) => row.dedupe)).toEqual([claimKey(pair.attemptId), releaseKey(pair.attemptId)]);
      expect(computeOccupancy(f.db, f.anv.id).count).toBe(3);
      expect(await reserveFor(f, other.id, "att_other_2")).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
      // The exact completion writes its row: the slot is free for the other card.
      f.mode.close = "ok";
      expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
      expect(computeOccupancy(f.db, f.anv.id).count).toBe(2);
      // The omitted sessions belong to cards already counted by the other two attempts:
      // their unreadable individual state cannot add another card to the count.
      expect(await reserveFor(f, other.id, "att_other_3")).toMatchObject({ status: "reserved", slot: "new" });
      expect(computeOccupancy(f.db, f.anv.id).count).toBe(3);
    });

    it("never counts a card twice: a card that also holds a slot through its lead stays one holder through the incomplete close", async () => {
      const { f } = await claimed({ close: "lose" });
      expect(f.attemptOf(pair).state).toBe("released");
      const occupancy = computeOccupancy(f.db, f.anv.id);
      const holders = occupancy.holders.filter((holder) => holder.key === pair.key);
      expect(holders).toHaveLength(1);
      expect(holders[0]!.reasons).toEqual(expect.arrayContaining(["reservation", "lead"]));
      expect(occupancy.count).toBe(new Set(occupancy.holders.map((holder) => holder.taskId)).size);
      f.mode.close = "ok";
      expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
      expect(computeOccupancy(f.db, f.anv.id).holders.filter((holder) => holder.key === pair.key).map((holder) => holder.reasons)).toEqual([["lead"]]);
    });

    it("does not count an ordinary released child_stopped attempt or an exempt one", async () => {
      const { f } = await claimed({ close: "lose" });
      // Without Work Board's release marker the same row is an ordinary release and frees the slot.
      f.db.prepare("DELETE FROM active_card_audit WHERE dedupe=?").run(releaseKey(pair.attemptId));
      expect(computeOccupancy(f.db, f.anv.id).holders.find((holder) => holder.key === pair.key)?.reasons).not.toContain("reservation");
    });
  });

  it("converges after a lost reply even when the child's journal drifts after the release: the stored snapshot's facts are sent again, nothing is released or spent twice", async () => {
    const { f, task } = await claimed({ close: "lose" });
    expect(f.attemptOf(pair).state).toBe("released");
    const holds = () => computeOccupancy(f.db, f.anv.id).holders.find((holder) => holder.key === pair.key)?.reasons ?? [];
    expect(holds()).toContain("reservation");
    const sent = (f.sg.calls.filter((call) => call.phase === "close")[0] as { facts: unknown }).facts;
    const releases = f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId)).length;
    const spawnGate = f.audit().filter((row) => row.path === "spawn gate").length;
    // The live journal moves: a later record of the child, and the detach record is gone.
    f.store.tasks.createComment({ taskId: task.id, threadId: pair.childThreadId, kind: "system", authorName: "Work Board", body: `Thread attached: @thread:${pair.childThreadId} (again)` });
    f.db.prepare("DELETE FROM comments WHERE task_id=? AND body LIKE 'Thread detached (missing)%'").run(task.id);
    // The capacity stays held through the drift, until the close converges.
    expect(holds()).toContain("reservation");
    f.mode.close = "ok";
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
    const closes = f.sg.calls.filter((call) => call.phase === "close") as { facts: unknown }[];
    expect(closes).toHaveLength(2);
    expect(closes[1]!.facts).toEqual(sent);
    // The completion freed the capacity the incomplete close was holding.
    expect(holds()).not.toContain("reservation");
    expect(f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId))).toHaveLength(releases);
    expect(f.audit().filter((row) => row.path === "spawn gate")).toHaveLength(spawnGate);
    expect(f.closeRows().map((row) => row.dedupe)).toEqual([claimKey(pair.attemptId), releaseKey(pair.attemptId), doneKey(pair.attemptId)]);
    // A finished close answers from its rows, with no write and no call.
    const rows = f.audit();
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
    expect(f.audit()).toEqual(rows);
    expect(f.sg.calls.filter((call) => call.phase === "close")).toHaveLength(2);
  });

  it("holds, with the reason, when the release marker carries no readable snapshot, never reading the live journal instead", async () => {
    const { f } = await claimed({ close: "lose" });
    f.db.prepare("UPDATE active_card_audit SET cause='release without snapshot' WHERE dedupe=?").run(releaseKey(pair.attemptId));
    f.mode.close = "ok";
    const result = f.json(await f.tool(pair.key, MANAGER));
    expect(result).toMatchObject({ status: "released", reason: { source: "work_board", retryable: false } });
    expect(f.sg.calls.filter((call) => call.phase === "close")).toHaveLength(1);
    expect(f.closeRows().map((row) => row.dedupe)).not.toContain(doneKey(pair.attemptId));
  });

  it("keeps new launches fenced after Work Board released the attempt and before the close completed, then lets them through", async () => {
    // Spawn Gate settled with Work Board and then its answer was lost: Work Board's attempt is released, the completion is not written, Spawn Gate's side may still be open.
    const { f, task } = await claimed({ close: "lose" });
    expect(f.attemptOf(pair).state).toBe("released");
    expect(f.closeRows().map((row) => row.dedupe)).toEqual([claimKey(pair.attemptId), releaseKey(pair.attemptId)]);
    // Spawn Gate's own admission, a local manual start and an automatic start all stay held; the attempt still counts against the project's capacity until the completion row.
    expect(await f.call("activeCards.reserve.v1", { attemptId: "att_new", taskId: task.id, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor" }, GATE)).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(() => admit(f.db, { taskId: task.id, path: "manual start", actor: LEAD })).toThrow(LaunchUnresolvedRefusal);
    expect(automatedHold(f.db, { taskId: task.id, path: "queue start", actor: "Work Board" })).toContain("project_active_card_launch_unresolved");
    expect(listUnresolvedGateAttempts(f.db, f.anv.id).filter((row) => row.attemptId === pair.attemptId)).toEqual([]);
    // The same call finishes the missing side; then an otherwise eligible local start goes through.
    f.mode.close = "ok";
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
    expect(() => admit(f.db, { taskId: task.id, path: "manual start", actor: LEAD })).not.toThrow();
    expect(automatedHold(f.db, { taskId: task.id, path: "queue start", actor: "Work Board" })).toBeNull();
  });

  it("refuses an ordinary child bind after Work Board's release and before the completion, so the two sides never end matched and inconsistent", async () => {
    const { f, task } = await claimed({ close: "lose" });
    expect(f.attemptOf(pair)).toMatchObject({ state: "released", outcomeCause: "child_stopped" });
    // Spawn Gate's side may still be open; a bind of the same child arrives through the ordinary settlement. Work Board's release is final: conflict, nothing attached.
    f.mode.child = "live";
    expect(await settle(f, pair, "child_confirmed")).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    expect(f.attemptOf(pair)).toMatchObject({ state: "released", outcomeCause: "child_stopped", threadId: pair.childThreadId });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, pair.childThreadId)).toEqual({ n: 0 });
    // The same call then finishes with Spawn Gate once the host no longer shows the child.
    f.mode.child = "gone";
    f.mode.close = "ok";
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
  });

  it("does not fence anything for an attempt released by another path, claim or no claim", async () => {
    const f = await closeFixture();
    f.decision();
    const task = await f.card(pair);
    f.db.prepare("UPDATE active_card_gate_attempts SET state='released', outcome_cause='child_stopped', thread_id=? WHERE attempt_id=?").run(pair.childThreadId, pair.attemptId);
    expect(openGateAttemptOf(f.db, task.id)).toBeUndefined();
    expect(() => admit(f.db, { taskId: task.id, path: "manual start", actor: LEAD })).not.toThrow();
  });

  it("does not answer closed when Spawn Gate says closed but Work Board's attempt is not released, and writes no completion", async () => {
    const { f, first } = await claimed({ close: "skip" });
    expect(first).toMatchObject({ status: "claimed", reason: { source: "work_board", message: expect.stringContaining("not released") } });
    expect(f.closeRows().map((row) => row.outcome)).toEqual(["held"]);
    expect(f.attemptOf(pair).state).toBe("unknown");
  });

  it("waits, keeping the claim, when Spawn Gate cannot be reached for the close", async () => {
    const { f, first } = await claimed({ close: "unreachable" });
    expect(first).toMatchObject({ status: "claimed", reason: { source: "transport", message: expect.stringContaining("could not be reached") } });
    expect(f.closeRows()).toHaveLength(1);
    expect(f.attemptOf(pair).state).toBe("unknown");
  });

  it("carries on after a restart from the stored claim alone, with a fresh service and the same operator", async () => {
    const { f, task } = await claimed();
    f.mode.close = "ok";
    const restarted = closeService(f.bb, f.store);
    const result = await restarted.close(MANAGER, { key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId });
    expect(result).toMatchObject({ status: "closed", operator: MANAGER });
    expect(f.closeRows().map((row) => row.dedupe)).toEqual([claimKey(pair.attemptId), releaseKey(pair.attemptId), doneKey(pair.attemptId)]);
    expect(openGateAttemptOf(f.db, task.id)).toBeUndefined();
  });

  it("spends the approval once when the same call arrives twice at once", async () => {
    const f = await closeFixture();
    f.decision();
    await f.card(pair);
    const results = await Promise.all([f.tool(pair.key, MANAGER), f.tool(pair.key, MANAGER)]);
    expect(results.map((result) => f.json(result).status)).toEqual(["closed", "closed"]);
    expect(f.audit().filter((row) => row.dedupe === claimKey(pair.attemptId))).toHaveLength(1);
    expect(f.audit().filter((row) => row.dedupe === doneKey(pair.attemptId))).toHaveLength(1);
    expect(f.audit().filter((row) => row.path === "spawn gate")).toHaveLength(1);
  });

  it("keeps a parked claim with its claimant before Work Board's release: another current manager cannot take it over, and the former manager has no standing", async () => {
    const { f } = await claimed();
    f.db.prepare("UPDATE attention_manager SET manager='thr_manager2' WHERE tracker_id=?").run(f.anv.id);
    f.mode.close = "ok";
    // Neither the former claimant (no longer the manager) nor the new manager can carry the parked claim: no pre-release handoff.
    expect(f.refused(await f.tool(pair.key, MANAGER))).toBe(true);
    const handoff = await f.tool(pair.key, "thr_manager2");
    expect(f.refused(handoff)).toBe(true);
    expect(f.text(handoff)).toMatch(/only that manager can carry it on before Work Board's release/);
    expect(f.audit().filter((row) => row.dedupe === `close-resume:${pair.attemptId}`)).toEqual([]);
    expect(f.attemptOf(pair).state).toBe("unknown");
    expect(f.sg.calls.filter((call) => call.phase === "close")).toHaveLength(1);
  });

  it("finishes a close whose answer was lost after Work Board's release when the manager changed: the new manager completes it, the claimant stays the stored operator", async () => {
    const { f, task, first } = await claimed({ close: "lose" });
    expect(first).toMatchObject({ status: "released" });
    f.db.prepare("UPDATE attention_manager SET manager='thr_manager2' WHERE tracker_id=?").run(f.anv.id);
    // The paired fence holds for new launches until the same close completes; the former manager and the lead have no standing.
    expect(openGateAttemptOf(f.db, task.id)).toBeDefined();
    expect(f.refused(await f.tool(pair.key, MANAGER))).toBe(true);
    f.mode.close = "ok";
    expect(f.refused(await f.tool(pair.key, LEAD))).toBe(true);
    const done = f.json(await f.tool(pair.key, "thr_manager2"));
    expect(done).toMatchObject({ status: "closed", operator: MANAGER, resumedBy: "thr_manager2" });
    expect(f.sg.calls.filter((call) => call.phase === "close").at(-1)).toMatchObject({ operatorThreadId: MANAGER, resumedBy: "thr_manager2" });
    expect(openGateAttemptOf(f.db, task.id)).toBeUndefined();
    expect(f.audit().filter((row) => row.dedupe === claimKey(pair.attemptId))).toHaveLength(1);
    expect(f.audit().filter((row) => row.dedupe === `close-resume:${pair.attemptId}`).map((row) => row.actor)).toEqual(["thr_manager2"]);
    expect(f.audit().filter((row) => row.dedupe === doneKey(pair.attemptId)).map((row) => row.actor)).toEqual(["thr_manager2"]);
    // A terminal replay by the current manager writes nothing.
    const rows = f.audit().length;
    expect(f.json(await f.tool(pair.key, "thr_manager2"))).toMatchObject({ status: "closed" });
    expect(f.audit().length).toBe(rows);
  });

  it("does not let a resumer widen or change the close: another pair, child or decision is refused, and the claimant's decision must still be the installed one", async () => {
    const { f } = await claimed({ close: "lose" });
    f.db.prepare("UPDATE attention_manager SET manager='thr_manager2' WHERE tracker_id=?").run(f.anv.id);
    const other = PAIRS[0]!;
    expect(f.refused(await f.tool(pair.key, "thr_manager2", { childThreadId: other.childThreadId }))).toBe(true);
    expect(f.refused(await f.tool(pair.key, "thr_manager2", { attemptId: other.attemptId }))).toBe(true);
    expect(f.closeRows().filter((row) => row.dedupe?.startsWith("close-resume:"))).toEqual([]);
    expect(f.sg.calls.filter((call) => call.phase === "close")).toHaveLength(1);
  });

  it("sends Spawn Gate the original dispatch marker it named at verify, and Spawn Gate refuses a different one", async () => {
    const { f } = await claimed();
    expect(f.sg.calls.map((call) => call.expectedDispatchAt)).toEqual([undefined, "2000-01-01T00:00:05.000Z"]);
    f.mode.dispatchAt = "2000-01-01T00:00:06.000Z";
    const again = f.json(await f.tool(pair.key, MANAGER));
    expect(again).toMatchObject({ status: "claimed", reason: { source: "spawn_gate", message: expect.stringContaining("binding_changed"), retryable: false } });
    expect(f.attemptOf(pair).state).toBe("unknown");
  });

  it("settles callbacks of one attempt one at a time, so a refusal proves no earlier callback is pending, and brands it", async () => {
    const { f } = await claimed();
    let open!: () => void;
    f.mode.childGate = new Promise<void>((resolve) => { open = resolve; });
    // First callback: the host still shows the child (a refusal). Second, overlapping: the host no longer does.
    f.mode.childNext = ["live", "gone"];
    const order: string[] = [];
    const first = settle(f, pair).then((answer) => { order.push("first"); return answer; });
    const second = settle(f, pair).then((answer) => { order.push("second"); return answer; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual([]);
    open();
    const [a, b] = await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    // The refusal came first and is branded; only then did the second callback read the host and commit the one release.
    expect(a).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true, message: expect.stringMatching(/^close_refused: /) });
    expect(b).toMatchObject({ status: "released", threadId: pair.childThreadId });
    expect(f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId))).toHaveLength(1);
    expect(f.audit().filter((row) => row.path === "spawn gate")).toHaveLength(1);
  });

  it("answers overlapping identical callbacks that both pass with the one stored release, and never a refusal after a commit", async () => {
    const { f } = await claimed();
    let open!: () => void;
    f.mode.childGate = new Promise<void>((resolve) => { open = resolve; });
    const calls = [settle(f, pair), settle(f, pair), settle(f, pair)];
    await new Promise((resolve) => setTimeout(resolve, 5));
    open();
    const answers = await Promise.all(calls);
    expect(answers.map((answer) => answer.status)).toEqual(["released", "released", "released"]);
    expect(f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId))).toHaveLength(1);
    expect(f.audit().filter((row) => row.path === "spawn gate")).toHaveLength(1);
  });

  it("answers the stored release, never a brand, to a callback that queued with a stale row while an earlier one committed (the first reply is lost, the second host read fails)", async () => {
    const { f } = await claimed();
    let open!: () => void;
    f.mode.childGate = new Promise<void>((resolve) => { open = resolve; });
    // The first callback's host read says gone and it commits; the second was queued before that commit, with the attempt it read as still unknown, and its own host read fails.
    f.mode.childNext = ["gone", "fail"];
    const first = settle(f, pair);
    const second = settle(f, pair);
    await new Promise((resolve) => setTimeout(resolve, 5));
    open();
    await first; // Spawn Gate never sees this reply: only the stored release can answer the retry.
    const answer = await second;
    expect(answer).toMatchObject({ status: "released", threadId: pair.childThreadId });
    expect(JSON.stringify(answer)).not.toMatch(/close_refused/);
    expect(f.attemptOf(pair)).toMatchObject({ state: "released", outcomeCause: "child_stopped", threadId: pair.childThreadId });
    expect(f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId))).toHaveLength(1);
    // A third report after the commit with the host unreadable is the same stored answer.
    f.mode.child = "fail";
    expect(await settle(f, pair)).toMatchObject({ status: "released" });
  });

  it.each([
    ["another revision of the question", { revision: SYN.decisionRevision + 1 }],
    ["a cleared answer", { answeredBy: null, selected: [] as string[] }],
    ["a changed answer (another option at the same revision)", { option: SYN.otherOptionId }],
    ["a withdrawn question", { withdrawn: true, answeredBy: null, selected: [] as string[] }],
    ["an answer whose stored record carries an agent marker", { record: "agent-mark" as const }],
  ])("refuses the release inside its transaction on %s: held, nothing written, the claim parked and the approval unspent", async (_label, changes) => {
    const { f } = await claimed();
    const claimRows = f.closeRows();
    const before = f.audit();
    f.decision(changes);
    const answer = await settle(f, pair);
    expect(answer).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^close_refused: .*owner's recorded decision no longer stands/) });
    expect(f.audit()).toEqual(before);
    expect(f.closeRows()).toEqual(claimRows);
    expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    f.decision();
    expect(await settle(f, pair)).toMatchObject({ status: "released", threadId: pair.childThreadId });
  });

  describe("the exact-ID list reads: any nonempty answer leaves the child unverified", () => {
    const answers: [string, { archived?: string[]; unarchived?: string[] }][] = [
      ["another thread in the archived answer (the filter ignored)", { archived: ["thr_someone_else"] }],
      ["another thread in the unarchived answer (the filter ignored)", { unarchived: ["thr_someone_else"] }],
      ["the child itself in the unarchived answer", { unarchived: [pair.childThreadId] }],
      ["the child itself in the archived answer", { archived: [pair.childThreadId] }],
      ["several threads in an answer", { unarchived: ["thr_a_one", "thr_a_two"] }],
    ];
    it.each(answers)("refuses before the claim with %s, writing nothing", async (_label, raw) => {
      const f = await closeFixture();
      f.decision();
      await f.card(pair);
      f.mode.listRaw = raw;
      const before = f.audit();
      const result = await f.tool(pair.key, MANAGER);
      expect(f.refused(result)).toBe(true);
      expect(f.text(result)).toMatch(/was not empty/);
      expect(f.audit()).toEqual(before);
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    });
    it.each(answers)("refuses the release with %s: held, nothing written, the claim parked", async (_label, raw) => {
      const { f } = await claimed();
      const before = f.audit();
      f.mode.listRaw = raw;
      const answer = await settle(f, pair);
      expect(answer).toMatchObject({ status: "held", message: expect.stringMatching(/^close_refused: .*was not empty/) });
      expect(f.audit()).toEqual(before);
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
      f.mode.listRaw = undefined;
      expect(await settle(f, pair)).toMatchObject({ status: "released", threadId: pair.childThreadId });
    });
  });

  it("answers the tagged replay of an exact operator release with the stored receipt and writes nothing, and the receipt has the ordinary receipt's shape", async () => {
    const { f } = await claimed();
    const released = await settle(f, pair) as Record<string, unknown>;
    expect(released).toMatchObject({ status: "released", threadId: pair.childThreadId });
    const before = f.audit();
    expect(await settle(f, pair)).toEqual(released);
    expect(await settle(f, pair)).toEqual(released);
    expect(f.audit()).toEqual(before);
    // The ordinary receipt of a released attempt carries the same fields, in the same order.
    const other = f.store.tasks.createTask({ projectId: f.anv.id, title: "Ordinary" });
    insertAttempt(f.db, { attemptId: "att_shape", taskId: other.id, taskKey: "EXA-91", projectId: f.anv.id, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor", launchId: null, slot: "new" });
    f.db.prepare("UPDATE active_card_gate_attempts SET reservation_id='res_shape', state='unknown' WHERE attempt_id='att_shape'").run();
    const ordinary = await f.call("activeCards.settle.v1", { attemptId: "att_shape", reservationId: "res_shape", outcome: "no_start" }, GATE) as Record<string, unknown>;
    expect(Object.keys(released)).toEqual(Object.keys(ordinary));
  });

  it("never answers an operator release when an ordinary release of the same child wins after the close was sent and before the tagged callback", async () => {
    const { f } = await claimed();
    const ordinary = { state: "released", thread: pair.childThreadId };
    f.mode.onClose = () => { f.db.prepare("UPDATE active_card_gate_attempts SET state=?, thread_id=?, outcome_cause='child_stopped', updated_at='2000-01-06T00:00:00.000Z' WHERE attempt_id=?").run(ordinary.state, ordinary.thread, pair.attemptId); };
    f.mode.close = "ok";
    const before = f.audit();
    const out = f.json(await f.tool(pair.key, MANAGER));
    // Spawn Gate's tagged callback got an unbranded held, so it could not commit; no receipt, no operator marker, no completion, no spend.
    expect(f.sg.settles).toHaveLength(1);
    expect(f.sg.settles[0]).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
    expect(JSON.stringify(f.sg.settles[0])).not.toMatch(/close_refused/);
    expect(out.status).not.toBe("closed");
    expect(f.audit()).toEqual(before);
    expect(f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId) || row.dedupe === doneKey(pair.attemptId))).toEqual([]);
    // The ordinary untagged replay of that same release is the stored receipt as before.
    expect(await settle(f, pair, "child_stopped", pair.childThreadId, pair.reservationId, false)).toMatchObject({ status: "released", threadId: pair.childThreadId });
  });

  it("fails safe on mixed or ambiguous markers: a duplicated marker beside a released attempt, and a marker beside an unresolved one, are never answered as an operator release", async () => {
    const mark = (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) SELECT project_id, task_id, task_key, at, 'operator close', actor, 'reservation_released', NULL, NULL, 'marker', ? FROM active_card_audit WHERE dedupe=?").run(releaseKey(pair.attemptId), claimKey(pair.attemptId));
    {
      const { f } = await claimed();
      mark(f); mark(f);
      f.db.prepare("UPDATE active_card_gate_attempts SET state='released', thread_id=?, outcome_cause='child_stopped' WHERE attempt_id=?").run(pair.childThreadId, pair.attemptId);
      const answer = await settle(f, pair) as { status: string; message: string };
      expect(answer.status).toBe("held");
      expect(answer.message).not.toMatch(/close_refused/);
    }
    {
      const { f } = await claimed();
      mark(f);
      const answer = await settle(f, pair) as { status: string; message: string };
      expect(answer.status).toBe("held");
      expect(answer.message).not.toMatch(/close_refused/);
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    }
  });

  it("never brands a refusal when the attempt turned terminal without this close's marker while the callback was queued, even beside a matching unresolved scheduled start", async () => {
    const { f } = await claimed();
    let open!: () => void;
    f.mode.childGate = new Promise<void>((resolve) => { open = resolve; });
    const answer = settle(f, pair);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // While the callback waits on the host, the row becomes a released child_stopped of the same child with no marker of this close (nothing says who wrote it), and the card carries a
    // scheduled start with the attempt's own launch id that is still launching.
    f.db.prepare("UPDATE active_card_gate_attempts SET state='released', thread_id=?, outcome_cause='child_stopped', launch_id='launch_same', updated_at='2000-01-05T00:00:00.000Z' WHERE attempt_id=?").run(pair.childThreadId, pair.attemptId);
    const task = f.db.prepare("SELECT task_id AS id FROM active_card_gate_attempts WHERE attempt_id=?").get(pair.attemptId) as { id: string };
    f.db.prepare("INSERT INTO scheduled_starts(id, task_id, project_id, start_at, mode, setter, state, launch_id, parent_thread_id, created_at, updated_at) VALUES ('s9', ?, ?, ?, 'spawn_gate', 'thr_lead', 'launching', 'launch_same', 'thr_parent', ?, ?)").run(task.id, f.anv.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    const before = f.audit();
    open();
    const result = await answer;
    expect(result).toMatchObject({ status: "held", retryable: true });
    expect((result as { message: string }).message).not.toMatch(/close_refused/);
    expect(f.audit()).toEqual(before);
    // The same row with this close's marker and its exact claim is the proven, stored release.
    f.db.prepare("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) SELECT project_id, task_id, task_key, at, 'operator close', actor, 'reservation_released', NULL, NULL, 'marker', ? FROM active_card_audit WHERE dedupe=?").run(releaseKey(pair.attemptId), claimKey(pair.attemptId));
    expect(await settle(f, pair)).toMatchObject({ status: "released", threadId: pair.childThreadId });
  });

  it("never brands a refusal when the release marker cannot be read exactly", async () => {
    const { f } = await claimed();
    f.mode.child = "fail";
    expect(f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId))).toHaveLength(0);
    // Two release markers for one attempt (never written by this code): the row cannot be told apart, so nothing proves that no earlier release happened.
    const insert = f.db.prepare("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) SELECT project_id, task_id, task_key, at, 'operator close', actor, 'reservation_released', NULL, NULL, 'duplicate marker', ? FROM active_card_audit WHERE dedupe=?");
    const claim = f.db.prepare("SELECT dedupe FROM active_card_audit WHERE dedupe LIKE 'close-claim:%'").get() as { dedupe: string };
    insert.run(releaseKey(pair.attemptId), claim.dedupe);
    insert.run(releaseKey(pair.attemptId), claim.dedupe);
    const answer = await settle(f, pair);
    expect(answer).toMatchObject({ status: "held", retryable: true });
    expect((answer as { message: string }).message).not.toMatch(/close_refused/);
    expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
  });

  it("refuses the release, writing nothing and leaving the claim unspent, when the owner re-answers the question after the claim was parked", async () => {
    const { f } = await claimed();
    const claimRows = f.closeRows();
    const before = f.audit();
    // The owner answers the same question again (a later revision): the installed grant is unchanged, but its decision no longer stands at the release.
    f.decision({ revision: SYN.decisionRevision + 1, option: SYN.otherOptionId });
    const answer = await settle(f, pair);
    expect(answer).toMatchObject({ status: "held", reasonCode: "attempt_conflict", retryable: false, message: expect.stringMatching(/^close_refused: .*owner's recorded decision no longer stands/) });
    expect(f.audit()).toEqual(before);
    expect(f.closeRows()).toEqual(claimRows);
    expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    // Restoring the recorded answer makes the same parked claim usable again: the approval was never spent.
    f.decision();
    expect(await settle(f, pair)).toMatchObject({ status: "released", threadId: pair.childThreadId });
  });

  it("brands only the refusals of the approved close; the ordinary refusals keep their own text", async () => {
    const { f } = await claimed();
    f.mode.child = "fail";
    expect(await settle(f, pair)).toMatchObject({ status: "held", message: expect.stringMatching(/^close_refused: /) });
    f.db.prepare("UPDATE active_card_gate_attempts SET updated_at='2000-01-02T00:00:00.000Z' WHERE attempt_id=?").run(pair.attemptId);
    f.mode.child = "gone";
    expect(await settle(f, pair)).toMatchObject({ status: "held", reasonCode: "attempt_conflict", message: expect.stringMatching(/^close_refused: .*changed after it was approved/) });
    // An attempt with no claim answers the ordinary refusal, unbranded.
    const ordinary = PAIRS[0]!;
    await f.card(ordinary);
    expect((await settle(f, ordinary) as { message: string }).message).not.toMatch(/close_refused/);
  });

  describe("the settlement Spawn Gate sends", () => {
    it("has no generic path: without a claim, child_stopped for an attempt with no bound child is the ordinary refusal and writes nothing", async () => {
      const f = await closeFixture();
      f.decision();
      await f.card(pair);
      const before = f.audit();
      expect(await settle(f, pair, "child_stopped", pair.childThreadId, pair.reservationId, false)).toMatchObject({ status: "held", reasonCode: "attempt_conflict", message: expect.stringContaining("previously verified bound child") });
      // The tagged settlement of a close with no claim proves nothing: an unbranded held, nothing written.
      const tagged = await settle(f, pair) as { status: string; message: string };
      expect(tagged.status).toBe("held");
      expect(tagged.message).not.toMatch(/close_refused/);
      expect(f.audit()).toEqual(before);
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    });

    it("never releases on an untagged settlement, even beside the exact parked claim of the same attempt", async () => {
      const { f } = await claimed();
      const before = f.audit();
      expect(await settle(f, pair, "child_stopped", pair.childThreadId, pair.reservationId, false)).toMatchObject({ status: "held", reasonCode: "attempt_conflict", message: expect.stringContaining("previously verified bound child") });
      expect(f.audit()).toEqual(before);
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    });

    it("accepts the tag only on child_stopped with its child", async () => {
      const f = await closeFixture();
      f.decision();
      await f.card(pair);
      const base = { attemptId: pair.attemptId, reservationId: pair.reservationId };
      for (const input of [{ outcome: "unknown", threadId: pair.childThreadId }, { outcome: "no_start" }, { outcome: "child_confirmed", threadId: pair.childThreadId }, { outcome: "child_stopped" }])
        await expect(f.call("activeCards.settle.v1", { ...base, ...input, operatorClose: true }, GATE)).rejects.toThrow();
      await expect(f.call("activeCards.settle.v1", { ...base, outcome: "child_stopped", threadId: pair.childThreadId, operatorClose: false }, GATE)).rejects.toThrow();
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    });

    it("accepts only the exact claimed child, reservation and pair", async () => {
      const { f } = await claimed();
      const other = PAIRS[0]!;
      await f.card(other);
      const before = f.audit();
      // Another child for this attempt, a wrong reservation, and an attempt that has no claim of its own.
      expect(await settle(f, pair, "child_stopped", other.childThreadId)).toMatchObject({ status: "held" });
      expect(await settle(f, pair, "child_stopped", pair.childThreadId, other.reservationId)).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
      expect(await settle(f, other)).toMatchObject({ status: "held" });
      expect(f.audit()).toEqual(before);
      expect(f.attemptOf(pair).state).toBe("unknown");
      expect(f.attemptOf(other).state).toBe("unknown");
    });

    it("never lets a childless no-start falsify an attempt of the grant, claimed or not, while the ordinary paths with the child stay open", async () => {
      const { f } = await claimed();
      const before = f.audit().length;
      expect(await settle(f, pair, "no_start", null)).toMatchObject({ status: "held", reasonCode: "attempt_conflict", message: expect.stringContaining("would falsify it") });
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", outcomeCause: null });
      expect(f.audit().length).toBe(before);
      // An attempt that is not in the grant still takes an ordinary no-start.
      const other = f.store.tasks.createTask({ projectId: f.anv.id, title: "Ordinary" });
      insertAttempt(f.db, { attemptId: "att_ordinary_nostart", taskId: other.id, taskKey: "EXA-90", projectId: f.anv.id, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor", launchId: null, slot: "new" });
      f.db.prepare("UPDATE active_card_gate_attempts SET reservation_id='res_ordinary_nostart', state='unknown' WHERE attempt_id='att_ordinary_nostart'").run();
      expect(await f.call("activeCards.settle.v1", { attemptId: "att_ordinary_nostart", reservationId: "res_ordinary_nostart", outcome: "no_start" }, GATE)).toMatchObject({ status: "released" });
      // The real ordinary resolution of the grant's attempt: the host shows the child archived, it is bound, and the ordinary child_stopped releases it; the parked claim is then not used.
      f.mode.child = "archived";
      expect(await settle(f, pair, "unknown")).toMatchObject({ status: "unknown", threadId: pair.childThreadId });
      const ordinary = await settle(f, pair, "child_stopped", pair.childThreadId, pair.reservationId, false);
      expect(ordinary).toMatchObject({ status: "released", threadId: pair.childThreadId });
      expect(f.attemptOf(pair)).toMatchObject({ state: "released", outcomeCause: "child_stopped", threadId: pair.childThreadId });
      expect(f.audit().filter((row) => row.dedupe === releaseKey(pair.attemptId))).toEqual([]);
      // The same parked grant attempt: the ordinary untagged replay of that ordinary release is unchanged, byte for byte, and the tagged one is not answered as an operator release.
      expect(await settle(f, pair, "child_stopped", pair.childThreadId, pair.reservationId, false)).toEqual(ordinary);
      const tagged = await settle(f, pair) as { status: string; message: string };
      expect(tagged).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
      expect(tagged.message).not.toMatch(/close_refused/);
      const rows = f.audit().length;
      const result = await f.tool(pair.key, MANAGER);
      expect(f.refused(result)).toBe(true);
      expect(f.text(result)).toMatch(/settled by another path or changed since the claim/);
      expect(f.audit().length).toBe(rows);
      expect(f.closeRows().map((row) => row.outcome)).toEqual(["held"]);
    });

    it("with no grant row at all, a childless no-start is the ordinary one", async () => {
      const f = await closeFixture({}, { grant: false });
      f.decision();
      await f.card(pair);
      const before = f.audit();
      expect(await settle(f, pair, "no_start", null)).toMatchObject({ status: "released" });
      expect(f.attemptOf(pair)).toMatchObject({ state: "released", outcomeCause: "no_start" });
      expect(f.audit().length).toBe(before.length + 1);
    });

    it("fails closed on a grant row that cannot be read exactly: every childless no-start is held, retryable and unbranded, nothing is written, and the ordinary one resumes once it reads", async () => {
      const f = await closeFixture();
      f.decision();
      await f.card(pair);
      const ordinary = f.store.tasks.createTask({ projectId: f.anv.id, title: "Ordinary" });
      insertAttempt(f.db, { attemptId: "att_plain", taskId: ordinary.id, taskKey: "EXA-92", projectId: f.anv.id, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor", launchId: null, slot: "new" });
      f.db.prepare("UPDATE active_card_gate_attempts SET reservation_id='res_plain', state='unknown' WHERE attempt_id='att_plain'").run();
      const good = (f.db.prepare("SELECT cause FROM active_card_audit WHERE dedupe='close-grant'").get() as { cause: string }).cause;
      f.db.prepare("UPDATE active_card_audit SET cause='partial record' WHERE dedupe='close-grant'").run();
      const warn = vi.spyOn(f.bb.log, "warn");
      const before = f.audit();
      for (const input of [{ attemptId: pair.attemptId, reservationId: pair.reservationId }, { attemptId: "att_plain", reservationId: "res_plain" }]) {
        const answer = await f.call("activeCards.settle.v1", { ...input, outcome: "no_start" }, GATE) as { status: string; reasonCode: string; retryable: boolean; message: string };
        expect(answer).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
        expect(answer.message).not.toMatch(/close_refused/);
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot be read exactly"));
      expect(f.audit()).toEqual(before);
      expect(f.attemptOf(pair).state).toBe("unknown");
      expect(f.db.prepare("SELECT state FROM active_card_gate_attempts WHERE attempt_id='att_plain'").get()).toEqual({ state: "unknown" });
      // The grant reads exactly again: the ordinary no-start resumes, and the grant attempt's stays refused as before.
      f.db.prepare("UPDATE active_card_audit SET cause=? WHERE dedupe='close-grant'").run(good);
      expect(await f.call("activeCards.settle.v1", { attemptId: "att_plain", reservationId: "res_plain", outcome: "no_start" }, GATE)).toMatchObject({ status: "released" });
      expect(await settle(f, pair, "no_start", null)).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    });

    it("refuses the childless no-start for a grant attempt that has no claim either", async () => {
      const f = await closeFixture();
      f.decision();
      await f.card(pair);
      expect(await settle(f, pair, "no_start", null)).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null, outcomeCause: null });
    });

    it("answers a settlement after the close as it always did: a no-start is a conflict", async () => {
      const { f } = await claimed();
      f.mode.close = "ok";
      await f.tool(pair.key, MANAGER);
      expect(await settle(f, pair, "no_start", null)).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
      expect(f.attemptOf(pair)).toMatchObject({ state: "released", outcomeCause: "child_stopped" });
    });

    it.each([
      ["the operator is no longer the manager", (f: Awaited<ReturnType<typeof closeFixture>>) => { f.db.prepare("UPDATE attention_manager SET manager='thr_manager2' WHERE tracker_id=?").run(f.anv.id); }, /no longer the project's manager/],
      ["the child's journal changed", (f: Awaited<ReturnType<typeof closeFixture>>, task: { id: string }) => { f.store.tasks.createComment({ taskId: task.id, threadId: pair.childThreadId, kind: "system", authorName: "Work Board", body: `Thread attached: @thread:${pair.childThreadId}` }); }, /journal/],
      ["a local launch is in flight", (f: Awaited<ReturnType<typeof closeFixture>>, task: { id: string }) => { f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, thread_id, created_at, updated_at, expires_at) VALUES ('res1', ?, ?, 'manual start', 'thr_lead', 'reserved', NULL, ?, ?, ?)").run(f.anv.id, task.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 60_000).toISOString()); }, /in flight/],
      ["a staffing claim opened", (f: Awaited<ReturnType<typeof closeFixture>>, task: { id: string }) => f.staffingRow(task.id, "second", "claimed", null, "qa"), /in flight/],
    ])("holds the settlement, retryable and with the approval kept, when %s after the claim", async (_label, change, reason) => {
      const { f, task } = await claimed();
      await change(f, task);
      const answer = await settle(f, pair);
      expect(answer).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true, message: expect.stringMatching(reason) });
      expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
      expect(f.closeRows()).toHaveLength(1);
    });

    it("holds the settlement, retryable, while the host shows the child or its archived list cannot be read", async () => {
      for (const behavior of [{ child: "live" }, { child: "fail" }, { archived: ["thr_childtwo"] }, { archived: "fail" }] as Partial<Behavior>[]) {
        const { f } = await claimed();
        Object.assign(f.mode, behavior);
        expect(await settle(f, pair)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
        expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
      }
    });

    it("refuses a settlement over an attempt row that changed after the approval", async () => {
      const { f } = await claimed();
      f.db.prepare("UPDATE active_card_gate_attempts SET updated_at='2000-01-02T00:00:00.000Z' WHERE attempt_id=?").run(pair.attemptId);
      expect(await settle(f, pair)).toMatchObject({ status: "held", reasonCode: "attempt_conflict", message: expect.stringContaining("changed after it was approved") });
      expect(f.attemptOf(pair).state).toBe("unknown");
    });

    it("answers a repeated settlement with the stored receipt and no write", async () => {
      const { f } = await claimed();
      const first = await settle(f, pair);
      expect(first).toMatchObject({ status: "released", threadId: pair.childThreadId });
      const before = f.audit();
      expect(await settle(f, pair)).toEqual(first);
      expect(await settle(f, pair, "unknown")).toEqual(first);
      expect(f.audit()).toEqual(before);
    });

    it("leaves the ordinary child_stopped of a bound, host-confirmed child as it was", async () => {
      const f = await closeFixture();
      f.decision();
      const task = await f.card(PAIRS[0]!);
      // A different attempt of another card, with a bound child the host shows archived: the ordinary rule releases it, and no claim is involved.
      const ordinary = store_attempt(f, task.id);
      f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => threadId === PARENT
        ? makeThreadResponse({ id: PARENT, projectId: BB_PROJECT, parentThreadId: null, status: "idle" } as never)
        : makeThreadResponse({ id: threadId, projectId: BB_PROJECT, parentThreadId: PARENT, status: "idle", archivedAt: 1 } as never));
      expect(await f.call("activeCards.settle.v1", { attemptId: ordinary, reservationId: "res_ordinary", outcome: "child_stopped", threadId: "thr_ordinary" }, GATE)).toMatchObject({ status: "released", threadId: "thr_ordinary" });
      expect(f.closeRows()).toEqual([]);
    });
  });
});

function store_attempt(f: Awaited<ReturnType<typeof closeFixture>>, taskId: string): string {
  const other = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Ordinary", status: "in_progress" });
  void taskId;
  insertAttempt(f.db, { attemptId: "att_ordinary", taskId: other.id, taskKey: "ATT-9", projectId: f.tracker.id, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor", launchId: null, slot: "new" });
  f.db.prepare("UPDATE active_card_gate_attempts SET reservation_id='res_ordinary', state='unknown', thread_id='thr_ordinary' WHERE attempt_id='att_ordinary'").run();
  return "att_ordinary";
}

describe("the audit rows the close keeps its approval in", () => {
  const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "dist" ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });

  it("are never deleted by any code of the plugin, so a spent approval cannot be spent again", () => {
    const hits = sources(join(__dirname, "..", "..")).filter((path) => /DELETE\s+FROM\s+active_card_audit/i.test(readFileSync(path, "utf8")));
    expect(hits).toEqual([]);
  });

  it("still read back, in order and by their exact keys, after the card itself is deleted", async () => {
    const f = await closeFixture();
    f.decision();
    const pair = PAIRS[2]!;
    const task = await f.card(pair);
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
    const before = f.closeRows();
    f.store.tasks.deleteTask(task.id);
    const claim = readOne(f.db, claimKey(pair.attemptId));
    const done = readOne(f.db, doneKey(pair.attemptId));
    expect(claim).toMatchObject({ actor: MANAGER, outcome: "held", taskId: null });
    expect(done).toMatchObject({ actor: MANAGER, outcome: "reservation_released", taskId: null });
    expect((claim as { id: number }).id).toBeLessThan((done as { id: number }).id);
    expect(f.closeRows().map((row) => row.id)).toEqual(before.map((row) => row.id));
    // The attempt's own record is a snapshot with no foreign key, so the pair's rows still agree.
    expect(f.attemptOf(pair)).toMatchObject({ state: "released", outcomeCause: "child_stopped" });
  });

  it("read as ambiguous, and refuse to go on, when an approval is somehow recorded twice", async () => {
    const f = await closeFixture({ close: "held" });
    f.decision();
    const pair = PAIRS[0]!;
    await f.card(pair);
    await f.tool(pair.key, MANAGER);
    const claim = f.closeRows()[0]!;
    f.db.prepare("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) SELECT project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe FROM active_card_audit WHERE id=?").run(claim.id);
    expect(readOne(f.db, claimKey(pair.attemptId))).toBe("ambiguous");
    f.mode.close = "ok";
    expect(f.text(await f.tool(pair.key, MANAGER))).toContain("recorded more than once");
    expect(f.attemptOf(pair).state).toBe("unknown");
    expect(await f.call("activeCards.settle.v1", { attemptId: pair.attemptId, reservationId: pair.reservationId, outcome: "child_stopped", threadId: pair.childThreadId }, GATE)).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    expect(f.attemptOf(pair).state).toBe("unknown");
  });
});

describe("the owner-approved grant: install, readback and the peer read", () => {
  const pair = PAIRS[1]!;
  const settle = (f: Awaited<ReturnType<typeof closeFixture>>, outcome = "child_stopped", threadId: string | null = pair.childThreadId, tagged = true) =>
    f.call("activeCards.settle.v1", { attemptId: pair.attemptId, reservationId: pair.reservationId, outcome, ...(threadId ? { threadId } : {}), ...(tagged && outcome === "child_stopped" && threadId ? { operatorClose: true } : {}) }, GATE);
  /** Cards and attempts exist, the owner's answer is recorded, nothing is installed yet. */
  async function ready(behavior: Partial<Behavior> = {}) {
    const f = await closeFixture(behavior, { grant: false });
    f.decision();
    await f.card(PAIRS[0]!);
    return f;
  }
  const grantRows = (f: Awaited<ReturnType<typeof closeFixture>>) => f.audit().filter((row) => row.path === "operator close grant");
  /** Work Board's own record of the grant (one row), apart from Spawn Gate's stored answers and the refusals. */
  const recordRows = (f: Awaited<ReturnType<typeof closeFixture>>) => grantRows(f).filter((row) => row.dedupe === "close-grant");
  const refusalRows = (f: Awaited<ReturnType<typeof closeFixture>>) => grantRows(f).filter((row) => row.outcome === "refused");

  it("is inert before an install: every close is refused before any read, and nothing is written or asked of Spawn Gate", async () => {
    const f = await ready();
    const result = await f.tool(pair.key, MANAGER);
    expect(f.refused(result)).toBe(true);
    expect(f.text(result)).toMatch(/no owner-approved close is installed/);
    unchanged(f, pair);
    expect(grantRows(f)).toEqual([]);
    expect(f.sg.calls).toEqual([]);
  });

  it("installs once for the BP manager from the exact pinned grant, in any order and spacing, with the derived binding stored", async () => {
    const f = await ready();
    const object = JSON.parse(grantText());
    const shuffled = JSON.stringify({ pairs: [...object.pairs].reverse().map((entry: Record<string, string>) => ({ childThreadId: entry.childThreadId, reservationId: entry.reservationId, attemptId: entry.attemptId, key: entry.key })), optionId: object.optionId, decisionRevision: object.decisionRevision, decisionId: object.decisionId }, null, 4);
    const text = await f.install(shuffled);
    expect(text).toContain(syntheticPin());
    const rows = recordRows(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: MANAGER, outcome: "held", dedupe: "close-grant", task_key: null });
    expect(grantRows(f).filter((row) => row.dedupe === "close-grant-sg")).toHaveLength(1);
    // The readback names the installed grant, its verified hash and every row as unspent; nothing was closed.
    const shown = await f.harness.runCli(["operator-close", "show", f.holderKey()]);
    expect(shown.stdout).toContain(`verified hash ${syntheticPin()}`);
    for (const entry of PAIRS) expect(shown.stdout).toMatch(new RegExp(`${entry.key}\\s+${entry.attemptId}.*unspent`));
    expect(f.attemptOf(pair).state).toBe("unknown");
    expect(f.closeRows()).toEqual([]);
  });

  it("installs through the agent tool, whose caller is the host's thread: the manager installs once, anyone else or no thread is refused, and the CLI only reads back", async () => {
    const f = await ready();
    const input = (change: Record<string, unknown> = {}) => ({ key: f.holderKey(), ...JSON.parse(grantText()), ...change });
    const call = (threadId: string | undefined, body: Record<string, unknown> = input()) => f.harness.callAgentTool(REGISTER_GRANT_TOOL, body, (threadId ? { threadId } : {}) as never);
    for (const caller of ["thr_stranger", LEAD, undefined]) expect(f.refused(await call(caller))).toBe(true);
    expect(grantRows(f)).toEqual([]);
    // A caller-chosen actor is not an argument.
    await expect(call(MANAGER, { ...input(), actor: MANAGER })).rejects.toThrow(/Unrecognized key/);
    // The pinned content only: any other grant is refused and audited, writing no grant.
    expect(f.text(await call(MANAGER, input({ decisionRevision: 9 })))).toMatch(/not the approved grant/);
    expect(recordRows(f)).toEqual([]);
    expect(refusalRows(f)).toHaveLength(1);
    const done = await call(MANAGER);
    expect(f.text(done)).toContain(syntheticPin());
    expect(recordRows(f)).toHaveLength(1);
    // The exact repeat reads back; a CLI has no way to write: `grant` is not a command, `show` reads.
    expect(f.text(await call(MANAGER))).toMatch(/Already registered; nothing was written/);
    expect(recordRows(f)).toHaveLength(1);
    expect((await f.harness.runCli(["operator-close", "grant", f.holderKey(), "--file", "/nonexistent"], { threadId: MANAGER })).exitCode).not.toBe(0);
    expect(recordRows(f)).toHaveLength(1);
    expect((await f.harness.runCli(["operator-close", "show", f.holderKey()])).stdout).toContain(`verified hash ${syntheticPin()}`);
  });

  it("installs once: the exact same grant again only reads back with no write, anything different is refused and audited, and nothing replaces, edits or extends it", async () => {
    const f = await ready();
    await f.install();
    const rows = f.audit().length;
    expect(await f.install()).toMatch(/Already registered; nothing was written/);
    expect(f.audit().length).toBe(rows);
    await expect(f.install(grantText({ decisionRevision: 3 }))).rejects.toThrow(GrantRefusal);
    expect(recordRows(f)).toHaveLength(1);
    expect(grantRows(f).filter((row) => row.outcome === "refused")).toHaveLength(1);
    expect(f.closeRows()).toEqual([]);
  });

  it("reads back, for a machine, the decision, the three pairs with their children and derived binding, and each row's state", async () => {
    const f = await ready();
    expect(JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout)).toMatchObject({ installed: false });
    await f.install();
    const view = JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout);
    expect(view).toMatchObject({ installed: true, hash: syntheticPin(), decisionId: SYN.decisionId, decisionRevision: 2, optionId: SYN.optionId, installedBy: MANAGER });
    expect(view.pairs.map((entry: { key: string; childThreadId: string; state: string }) => [entry.key, entry.childThreadId, entry.state])).toEqual(PAIRS.map((entry) => [entry.key, entry.childThreadId, "unspent"]));
  });

  it.each([
    ["a changed tuple", (o: { pairs: Record<string, string>[] }) => { o.pairs[0]!.reservationId = "reservation-other"; }],
    ["a swapped child", (o: { pairs: Record<string, string>[] }) => { [o.pairs[0]!.childThreadId, o.pairs[1]!.childThreadId] = [o.pairs[1]!.childThreadId!, o.pairs[0]!.childThreadId!]; }],
    ["an altered decision", (o: Record<string, unknown>) => { o.decisionRevision = 3; }],
    ["another option", (o: Record<string, unknown>) => { o.optionId = SYN.otherOptionId; }],
    ["an extra pair", (o: { pairs: Record<string, string>[] }) => { o.pairs.push({ key: "EXA-44", attemptId: "attempt-dddd-0004", reservationId: "reservation-dddd-0004", childThreadId: "thr_childfour" }); }],
    ["a missing pair", (o: { pairs: Record<string, string>[] }) => { o.pairs.pop(); }],
    ["an unknown field", (o: Record<string, unknown>) => { o.extra = true; }],
    ["a repeated card", (o: { pairs: Record<string, string>[] }) => { o.pairs[1] = { ...o.pairs[0]! }; }],
  ])("refuses %s with no grant written and an audit row that does not echo the rejected text", async (_label, change) => {
    const f = await ready();
    const object = JSON.parse(grantText());
    (change as (o: unknown) => void)(object);
    const text = JSON.stringify(object);
    await expect(f.install(text)).rejects.toThrow(/nothing was installed/);
    expect(recordRows(f)).toEqual([]);
    const rows = refusalRows(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe(MANAGER);
    for (const value of ["reservation-other", "attempt-dddd-0004", "thr_childfour", PAIRS[0]!.attemptId, SYN.decisionId]) expect(rows[0]!.cause).not.toContain(value);
    // The same rejected text again adds nothing new.
    await expect(f.install(text)).rejects.toThrow();
    expect(refusalRows(f)).toHaveLength(1);
    expect(f.closeRows()).toEqual([]);
    expect(f.attemptOf(pair).state).toBe("unknown");
    expect(f.text(await f.tool(pair.key, MANAGER))).toMatch(/no owner-approved close is installed/);
  });

  it("carries the production pin by default, which no synthetic grant matches", async () => {
    const f = await ready();
    const fresh = setup();
    open.push(fresh);
    expect(pinFor(fresh.bb)).toBe(GRANT_PIN);
    expect(GRANT_PIN).toMatch(/^[a-f0-9]{64}$/);
    expect(syntheticPin()).not.toBe(GRANT_PIN);
    expect(f.audit().filter((row) => row.path === "operator close grant")).toEqual([]);
  });

  it("refuses text that is not JSON, and the production pin for synthetic input: nothing is installed", async () => {
    const f = await ready();
    await expect(f.install("not json")).rejects.toThrow(/not valid JSON/);
    usePin(f.bb, "0".repeat(64));
    await expect(f.install()).rejects.toThrow(/does not match this release/);
    expect(recordRows(f)).toEqual([]);
  });

  it("is installed only by the current manager of the card's project, with one answer and no write for anyone else", async () => {
    const f = await ready();
    for (const caller of [LEAD, "thr_stranger", null]) await expect(f.install(grantText(), caller)).rejects.toThrow(/Only the current manager/);
    expect(grantRows(f)).toEqual([]);
        expect(grantRows(f)).toEqual([]);
  });

  it("installs on the stored answer-record shape the owner app writes (revision 2, the approved option, no agent marker), and the same fixture with an agent marker is refused", async () => {
    const f = await closeFixture({}, { grant: false });
    f.decision();
    await f.card(PAIRS[0]!);
    // The stored shape, read back from the database: the question at revision 2 with the one approved option under the owner's label, and exactly one system comment of the answer.
    const stored = JSON.parse((f.db.prepare("SELECT payload FROM task_questions WHERE id=?").get(SYN.decisionId) as { payload: string }).payload);
    expect(stored).toMatchObject({ revision: 2, answeredBy: "You", selectedOptionIds: [SYN.optionId] });
    const records = f.db.prepare("SELECT author_name AS author, thread_id AS thread, kind, body FROM comments WHERE body LIKE ?").all(`%Question ID: ${SYN.decisionId}; revision: 2`) as { author: string; thread: string | null; kind: string; body: string }[];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ author: "You", thread: null, kind: "system" });
    expect(records[0]!.body).not.toMatch(/Answer source: agent|Answered by @thread:|Owner request:/);
    await expect(f.install()).resolves.toContain("installed");
    // The registration's audit record names what the check does and does not prove, as text and as a field.
    const grantRow = f.db.prepare("SELECT cause FROM active_card_audit WHERE dedupe='close-grant'").get() as { cause: string };
    expect(grantRow.cause).toContain(RESIDUAL);
    expect(JSON.parse(grantRow.cause.slice(grantRow.cause.lastIndexOf("\n") + 1))).toMatchObject({ residual: RESIDUAL });
    expect(RESIDUAL).toMatch(/no cryptographic or host-attested proof that the owner answered/);
    // The same record with the agent marker is the negative case.
    const g = await closeFixture({}, { grant: false });
    g.decision({ record: "agent-mark" });
    await g.card(PAIRS[0]!);
    await expect(g.install()).rejects.toThrow(/made by an agent/);
  });

  it.each([
    ["is not recorded", () => undefined, /not recorded/],
    ["is answered by an agent for the owner", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ answeredBy: "agent (thr_manager) for the owner" }), /not answered by the owner app/],
    ["is at another revision", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ revision: 3 }), /revision 3/],
    ["selects another option", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ option: SYN.otherOptionId }), /approved option/],
    ["is withdrawn", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ withdrawn: true, answeredBy: null, selected: [] }), /withdrawn/],
    ["was written by an agent that renders the owner's own author label", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ record: "agent-mark" }), /made by an agent/],
    ["was written for the owner by a session under the owner's label", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ record: "for-owner" }), /made by an agent/],
    ["was answered by Oracle (a threadless record that carries the server's marker)", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ answeredBy: "Oracle", record: "oracle" }), /made by Oracle, not by the owner/],
    ["carries the Oracle marker under the owner's own label", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ record: "oracle" }), /made by Oracle, not by the owner/],
    ["was recorded by a session", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ record: "session" }), /by a session, not by the owner app/],
    ["has no stored answer record", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ record: "missing" }), /record of the owner's answer is missing/],
    ["has two stored answer records", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ record: "twice" }), /ambiguous/],
    ["has a stored record under another author", (f: Awaited<ReturnType<typeof closeFixture>>) => f.decision({ record: "other-author" }), /another author/],
  ])("does not install when the owner's decision %s", async (_label, change, reason) => {
    const f = await closeFixture({}, { grant: false });
    f.decision();
    await f.card(PAIRS[0]!);
    if (_label === "is not recorded") f.db.prepare("DELETE FROM task_questions WHERE id=?").run(SYN.decisionId); else (change as (f: unknown) => void)(f);
    await expect(f.install()).rejects.toThrow(reason);
    expect(recordRows(f)).toEqual([]);
  });

  it("refuses the pinned grant whose decision was written by a host-attested Oracle session, and writes nothing to the peer", async () => {
    const f = await closeFixture({}, { grant: false });
    const ORACLE = "thr_oracle";
    f.db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id, mode) VALUES (?, ?, ?, 'autonomous')").run(f.anv.id, BB_PROJECT, ORACLE);
    f.harness.sdk.stub("threads.send", async () => undefined);
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === ORACLE) return makeThreadResponse({ id: ORACLE, projectId: BB_PROJECT, status: "idle" } as never);
      throw rpcError("thread_not_found", "no such thread");
    });
    const structured = registerOracleAnswerTool(f.bb, f.store);
    const holder = f.store.tasks.createTask({ projectId: f.anv.id, title: "Decision card" });
    const { question } = await structured.handlers.createQuestion({ taskId: holder.id, kind: "decision", askedByThread: null, prompt: "Close the three attempts?", mode: "single", options: ["Close them", "Keep them"] } as never);
    await vi.waitFor(() => expect(f.db.prepare("SELECT delivery FROM oracle_routes WHERE question_id=?").get(question.id)).toEqual({ delivery: "accepted" }));
    // The answer is written through the registered native tool with the host's thread and project, not inserted.
    const written = await f.harness.callAgentTool(ORACLE_ANSWER_TOOL, { cardId: holder.id, questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] }, { threadId: ORACLE, projectId: BB_PROJECT } as never);
    expect(f.json(written)).toEqual({ questionId: question.id, revision: 2 });
    // A valid pinned grant for exactly that decision, revision and option, with the three approved cards in place.
    const change = { decisionId: question.id, decisionRevision: 2, optionId: question.options[0]!.id };
    usePin(f.bb, syntheticPin(change));
    await f.card(PAIRS[0]!);
    await expect(registerGrant(f.bb, f.store, { caller: MANAGER, key: holder.key, text: grantText(change) })).rejects.toThrow(/made by Oracle, not by the owner/);
    expect(f.sg.grantCalls).toEqual([]);
    expect(recordRows(f)).toEqual([]);
    // The same answer is refused through the tool path of the grant too.
    expect(f.refused(await f.harness.callAgentTool(REGISTER_GRANT_TOOL, { key: holder.key, ...change, pairs: PAIRS.map((pair) => ({ key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId })) }, { threadId: MANAGER } as never))).toBe(true);
    expect(f.sg.grantCalls).toEqual([]);
  });

  it("does not install when an attempt is not the unknown, child-less one on its card, or the card is not the grant's", async () => {
    for (const change of [
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE active_card_gate_attempts SET state='reserved' WHERE attempt_id=?").run(PAIRS[2]!.attemptId),
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE active_card_gate_attempts SET thread_id='thr_bound' WHERE attempt_id=?").run(PAIRS[2]!.attemptId),
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE active_card_gate_attempts SET reservation_id='reservation-changed' WHERE attempt_id=?").run(PAIRS[0]!.attemptId),
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("DELETE FROM active_card_gate_attempts WHERE attempt_id=?").run(PAIRS[1]!.attemptId),
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE active_card_gate_attempts SET task_key='EXA-99' WHERE attempt_id=?").run(PAIRS[0]!.attemptId),
    ]) {
      const f = await ready();
      change(f);
      await expect(f.install()).rejects.toThrow(/nothing was installed/);
      expect(recordRows(f)).toEqual([]);
    }
  });

  it("binds the derived card, tracker, bb project, parent and role: a close refuses an attempt that no longer matches them", async () => {
    for (const change of [
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE active_card_gate_attempts SET role='designer' WHERE attempt_id=?").run(pair.attemptId),
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE active_card_gate_attempts SET parent_thread_id='thr_elsewhere' WHERE attempt_id=?").run(pair.attemptId),
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("UPDATE active_card_gate_attempts SET bb_project_id='proj_elsewhere' WHERE attempt_id=?").run(pair.attemptId),
      (f: Awaited<ReturnType<typeof closeFixture>>) => f.db.prepare("DELETE FROM staffing_attempts WHERE attempt_id=?").run(pair.attemptId),
    ]) {
      const f = await ready();
      await f.card(pair);
      await f.install();
      change(f);
      const result = await f.tool(pair.key, MANAGER);
      expect(f.refused(result)).toBe(true);
      expect(f.closeRows()).toEqual([]);
      expect(f.sg.calls).toEqual([]);
    }
  });

  it("registers Spawn Gate's own copy in the same operation, once, with the same content and the verified manager, and stores its answer", async () => {
    const f = await ready();
    await f.install();
    expect(f.sg.grantCalls).toHaveLength(1);
    const task = f.store.tasks.getTaskByKey(pair.key)!;
    expect(f.sg.grantCalls[0]).toMatchObject({ decisionId: SYN.decisionId, decisionRevision: 2, optionId: SYN.optionId, operatorThreadId: MANAGER });
    expect((f.sg.grantCalls[0] as { pairs: unknown[] }).pairs).toContainEqual({ taskKey: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId, workBoardProjectId: f.anv.id });
    expect(task.projectId).toBe(f.anv.id);
    const view = JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout);
    expect(view).toMatchObject({ installed: true, ready: true, spawnGate: { status: "installed" } });
    // Ready: the exact repeat only reads back, with no second Spawn Gate call and no write.
    const rows = f.audit().length;
    expect(await f.install()).toMatch(/Already registered/);
    expect(f.sg.grantCalls).toHaveLength(1);
    expect(f.audit().length).toBe(rows);
  });

  it("never takes a confirmed Spawn Gate state back: a delayed held answer arriving after present or installed is only an audit event", async () => {
    let release!: () => void;
    const f = await closeFixture({ grant: "delayed-held", hold: new Promise<void>((resolve) => { release = resolve; }) }, { grant: false });
    f.decision();
    await f.card(PAIRS[0]!);
    const first = f.install();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The exact retry while the first answer is still on its way: Spawn Gate confirms it.
    const second = await f.install();
    expect(second).toMatch(/Spawn Gate answered (installed|present)/);
    expect(JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout)).toMatchObject({ ready: true, spawnGate: { status: expect.stringMatching(/installed|present/) } });
    release();
    await first;
    const view = JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout);
    expect(view).toMatchObject({ ready: true, spawnGate: { status: expect.stringMatching(/installed|present/) } });
    expect(grantRows(f).filter((row) => row.dedupe === "close-grant-sg-late")).toHaveLength(1);
    expect(grantRows(f).filter((row) => row.dedupe === "close-grant-sg").map((row) => row.cause.includes("installed") || row.cause.includes("present"))).toEqual([true]);
    // Closes stay allowed, and a further exact retry only reads back.
    const rows = f.audit().length;
    expect(await f.install()).toMatch(/Already registered/);
    expect(f.audit().length).toBe(rows);
    expect(f.sg.grantCalls).toHaveLength(2);
  });

  it.each([["held", /held/], ["unreachable", /refused or could not be reached/]] as const)("keeps every close refused while Spawn Gate's copy is %s, and an exact repeat that gets installed makes it ready", async (grantMode, reason) => {
    const f = await closeFixture({ grant: grantMode }, { grant: false });
    f.decision();
    await f.card(PAIRS[0]!);
    await expect(f.install()).rejects.toThrow(reason);
    // Work Board's record exists, not ready; nothing else was written and no close can run.
    expect(recordRows(f)).toHaveLength(1);
    expect(JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout)).toMatchObject({ installed: true, ready: false, spawnGate: { status: "held" } });
    expect((await f.harness.runCli(["operator-close", "show", f.holderKey()])).stdout).toMatch(/NOT ready: every close is refused/);
    const result = await f.tool(pair.key, MANAGER);
    expect(f.refused(result)).toBe(true);
    expect(f.text(result)).toMatch(/Spawn Gate has not confirmed its copy/);
    unchanged(f, pair);
    expect(f.sg.calls).toEqual([]);
    // A different grant is still refused and audited; only the exact repeat is allowed to complete it.
    await expect(f.install(grantText({ decisionRevision: 4 }))).rejects.toThrow(/not the approved grant/);
    expect(f.sg.grantCalls).toHaveLength(1);
    f.mode.grant = "installed-again";
    expect(await f.install()).toMatch(/Spawn Gate answered installed/);
    expect(recordRows(f)).toHaveLength(1);
    expect(JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout)).toMatchObject({ ready: true, spawnGate: { status: "installed" } });
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
  });

  describe("a retry that completes a held Spawn Gate copy takes its authority from the stored registration only", () => {
    const held = async () => {
      const f = await closeFixture({ grant: "held" }, { grant: false });
      f.decision();
      await f.card(PAIRS[0]!);
      await expect(f.install()).rejects.toThrow(/held/);
      return f;
    };
    it("refuses a retry that names another card, with no write and no call to Spawn Gate", async () => {
      const f = await held();
      f.mode.grant = "installed-again";
      const before = f.audit();
      const calls = f.sg.grantCalls.length;
      for (const other of PAIRS) await expect(registerGrant(f.bb, f.store, { caller: MANAGER, key: other.key, text: grantText() })).rejects.toThrow(/different card than the stored registration/);
      await expect(registerGrant(f.bb, f.store, { caller: MANAGER, key: "EXA-999", text: grantText() })).rejects.toThrow(/different card than the stored registration/);
      expect(f.audit()).toEqual(before);
      expect(f.sg.grantCalls).toHaveLength(calls);
    });
    it("refuses a retry after the owner re-answers the stored question, with no write and no call to Spawn Gate", async () => {
      const f = await held();
      f.mode.grant = "installed-again";
      f.decision({ revision: SYN.decisionRevision + 1 });
      const before = f.audit();
      const calls = f.sg.grantCalls.length;
      await expect(f.install()).rejects.toThrow(/owner's approval is not usable/);
      expect(f.audit()).toEqual(before);
      expect(f.sg.grantCalls).toHaveLength(calls);
      // The stored registration itself is unchanged and the mirror is still not confirmed.
      expect(JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout)).toMatchObject({ installed: true, ready: false, decisionRevision: SYN.decisionRevision });
    });
    it("refuses a retry by anyone but the manager configured now, and one that supplies a different grant, without writing", async () => {
      const f = await held();
      f.mode.grant = "installed-again";
      const before = f.audit();
      for (const caller of [LEAD, "thr_stranger", null]) await expect(f.install(grantText(), caller)).rejects.toThrow(/Only the current manager/);
      expect(f.audit()).toEqual(before);
      expect(f.sg.grantCalls).toHaveLength(1);
    });
    it("lets the exact retry by the current manager complete the mirror, sending Spawn Gate exactly the stored content", async () => {
      const f = await held();
      const first = f.sg.grantCalls[0];
      f.mode.grant = "installed-again";
      expect(await f.install()).toMatch(/Spawn Gate answered installed/);
      expect(f.sg.grantCalls).toHaveLength(2);
      expect(f.sg.grantCalls[1]).toEqual(first);
      expect(recordRows(f)).toHaveLength(1);
      expect(JSON.parse((await f.harness.runCli(["operator-close", "show", f.holderKey(), "--json"])).stdout)).toMatchObject({ ready: true, spawnGate: { status: "installed" } });
    });
    it("takes the manager from the stored card's tracker as configured at the call: a former manager is refused, the new one completes", async () => {
      const f = await held();
      f.mode.grant = "installed-again";
      // The decision card lives in the harness's own tracker; its manager is what counts, not the approved cards' tracker.
      f.db.prepare("UPDATE attention_manager SET manager='thr_manager2' WHERE tracker_id=?").run(f.tracker.id);
      await expect(f.install()).rejects.toThrow(/Only the current manager/);
      expect(await f.install(grantText(), "thr_manager2")).toMatch(/Spawn Gate answered installed/);
    });
  });

  it("stops a parked claim from releasing when the stored grant stops matching this release's pin, and fails childless no-starts closed while the grant does not read", async () => {
    const f = await closeFixture({ close: "held" });
    f.decision();
    await f.card(pair);
    await f.tool(pair.key, MANAGER);
    expect(f.closeRows()).toHaveLength(1);
    usePin(f.bb, "1".repeat(64));
    expect(await settle(f)).toMatchObject({ status: "held" });
    expect(f.attemptOf(pair)).toMatchObject({ state: "unknown", threadId: null });
    f.mode.close = "ok";
    expect(f.refused(await f.tool(pair.key, MANAGER))).toBe(true);
    expect(f.attemptOf(pair).state).toBe("unknown");
    // A grant row that no longer reads exactly fails the childless no-start closed (held, retryable, nothing written); it resumes as soon as the grant reads again.
    const before = f.audit();
    expect(await settle(f, "no_start", null)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
    expect(f.audit()).toEqual(before);
    usePin(f.bb, syntheticPin());
    expect(await settle(f, "no_start", null)).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
  });

  it("is read by the same settlement a replay uses: a terminal replay writes nothing", async () => {
    const f = await closeFixture();
    f.decision();
    await f.card(pair);
    await f.tool(pair.key, MANAGER);
    const before = f.audit();
    expect(f.json(await f.tool(pair.key, MANAGER))).toMatchObject({ status: "closed" });
    expect(await settle(f)).toMatchObject({ status: "released", threadId: pair.childThreadId });
    expect(f.audit()).toEqual(before);
  });
});
