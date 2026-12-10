import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { BB_PROJECT } from "../../attention/fixtures";
import { fixture, fixtures, INPUTS, LEAD, rpcError } from "../../staffing/fixture";
import { registerActiveCardGate } from "../gate-rpc";
import { getAttempt, openGateAttemptOf } from "../gate-store";
import { grantText, insertDecision, PAIRS, PARENT, seedAttempt, seedJournal, syntheticPin } from "./close-support";
import { usePin } from "./grant";
import { registerGrant } from "./install";
import { closeService } from "./service";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });
const GATE = { kind: "plugin" as const, pluginId: "spawn-gate" };
const pair = PAIRS[1]!;
const REASON = "The earlier executor never reported; the owner approved its close";

/**
 * the staffing pair end to end on the installed staffing path, with no staffing code changed: an executor attempt left `unknown`, the owner-approved close, Spawn Gate's recovered `started`
 * receipt (attachment pending) read through the installed `staffing.outcome.v1`, the fence sweep, and then the lead's ordinary `successor`.
 */
async function afterTheClose(options: { recoverReceipt: boolean; beforeSettle?: boolean }) {
  const f = fixture();
  await f.ready();
  f.world.answer = (attemptId) => ({ attemptId, status: "unknown", message: "The host did not answer." }) as never;
  await f.agreeOn("standard");
  await f.sweep();
  expect(f.attempts().map((attempt) => attempt.state)).toEqual(["unknown"]);
  // The live record as it is: this tracker is EXA and the card is 22, with the attempt the owner approved.
  const first = f.attempts()[0]!.attempt_id;
  f.db.prepare("UPDATE staffing_attempts SET attempt_id=? WHERE attempt_id=?").run(pair.attemptId, first);
  f.db.prepare("UPDATE projects SET prefix='EXA' WHERE id=?").run(f.project.id);
  f.db.prepare("UPDATE tasks SET number=22 WHERE id=?").run(f.task.id);
  usePin(f.bb, syntheticPin());
  const env = { db: f.db, store: f.store, tracker: f.tracker };
  const holder = insertDecision(env);
  seedAttempt(env, f.project.id, f.task.id, pair);
  seedJournal(env, f.task.id, pair.childThreadId);
  // The other two approved attempts sit on their own cards; the grant is installed once by the project's manager, as the live one will be.
  for (const other of PAIRS.filter((entry) => entry !== pair)) {
    const card = f.store.tasks.createTask({ projectId: f.project.id, title: `Card ${other.key}` });
    f.db.prepare("UPDATE tasks SET number=? WHERE id=?").run(Number(other.key.split("-")[1]), card.id);
    seedAttempt(env, f.project.id, card.id, other);
  }
  registerActiveCardGate(f.bb, f.store);
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === pair.childThreadId) throw rpcError("thread_not_found", "gone");
    return makeThreadResponse({ id: threadId, projectId: BB_PROJECT, parentThreadId: threadId === PARENT ? null : PARENT, status: "idle" } as never);
  });
  f.harness.sdk.stub("threads.list", async () => []);
  // Spawn Gate at its one new method: verify, then close through the existing settlement, then (as it will) recover the started receipt of the original attempt.
  f.world.peer = async (args) => {
    if (args.method === "activeCards.operatorCloseGrant.v1") return { status: "installed", pairs: (args.input as { pairs: unknown[] }).pairs.length };
    if (args.method !== "activeCards.operatorClose.v1") return undefined;
    const input = args.input as { phase: string; attemptId: string; reservationId: string; childThreadId: string };
    const named = { attemptId: input.attemptId, reservationId: input.reservationId, childThreadId: input.childThreadId };
    if (input.phase === "verify") return { status: "verified", ...named, dispatchAt: "2000-01-01T00:00:05.000Z" };
    if (options.beforeSettle) {
      // Spawn Gate recovers the receipt first and the installed pass projects it before the settlement arrives.
      f.world.outcomes.set(pair.attemptId, f.started(pair.attemptId, pair.childThreadId, { attachment: "pending" }));
      await f.sweep();
    }
    const receipt = await f.harness.callRpc("activeCards.settle.v1", { attemptId: input.attemptId, reservationId: input.reservationId, outcome: "child_stopped", threadId: input.childThreadId, operatorClose: true }, { experimental_caller: GATE } as never) as { status: string };
    if (receipt.status !== "released") return { status: "held", message: "not released", retryable: true };
    if (options.recoverReceipt && !options.beforeSettle) f.world.outcomes.set(pair.attemptId, f.started(pair.attemptId, pair.childThreadId, { attachment: "pending" }));
    return { status: "closed", ...named };
  };
  await registerGrant(f.bb, f.store, { caller: f.MANAGER, key: f.store.tasks.getTask(holder)!.key, text: grantText() });
  const result = await closeService(f.bb, f.store).close(f.MANAGER, { key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId });
  return { f, result };
}
const executor = (f: Awaited<ReturnType<typeof afterTheClose>>["f"]) => f.service.view(f.task.id).rounds.flatMap((round) => round.roles).filter((role) => role.role === "executor").at(-1)!;
const successor = (f: Awaited<ReturnType<typeof afterTheClose>>["f"]) =>
  f.act(LEAD, { action: "successor", key: pair.key, role: "executor", reason: REASON, expectedRevision: executor(f).revision, previousAttemptId: pair.attemptId, inputs: { ...INPUTS, task: "Continue the earlier work" } });
const BARRIERS = /role_not_started|previous_attachment_unconfirmed|previous_session_live|not started/;

describe("the staffing pair after the owner-approved close, on the installed staffing path", () => {
  it("releases the slot, projects Spawn Gate's recovered started receipt, clears the fence by the ordinary pass, and lets successor start", async () => {
    const { f, result } = await afterTheClose({ recoverReceipt: true });
    expect(result).toMatchObject({ status: "closed" });
    expect(getAttempt(f.db, pair.attemptId)).toMatchObject({ state: "released", threadId: pair.childThreadId, outcomeCause: "child_stopped" });
    expect(openGateAttemptOf(f.db, f.task.id)).toBeUndefined();
    // Before any pass, the role is still not started: the close itself changed nothing in staffing.
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["unknown"]);
    // The installed pass reads the receipt: the attempt starts with the original child, attachment still pending.
    await f.sweep();
    expect(f.attempts()).toMatchObject([{ state: "started", thread_id: pair.childThreadId, attachment: "pending" }]);
    // The child is gone from the host, so the ordinary fence pass lets the successor through; a second pass changes nothing.
    await f.sweep();
    f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
    const answer = await successor(f);
    expect(answer.text).not.toMatch(BARRIERS);
    expect(answer.refused).toBe(false);
    expect(f.world.calls.map((call) => call.method)).toContain("staffing.emergency.start.v1");
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["started", "started"]);
  });

  it("settles just as well when Spawn Gate recovers the receipt first and the installed pass has already projected it", async () => {
    const { f, result } = await afterTheClose({ recoverReceipt: true, beforeSettle: true });
    expect(result).toMatchObject({ status: "closed" });
    expect(getAttempt(f.db, pair.attemptId)).toMatchObject({ state: "released", outcomeCause: "child_stopped" });
    expect(f.attempts()).toMatchObject([{ state: "started", thread_id: pair.childThreadId }]);
    await f.sweep();
    f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
    expect((await successor(f)).text).not.toMatch(BARRIERS);
  });

  it("without the recovered receipt the role stays not started and successor says so: the close alone is not the restart", async () => {
    const { f, result } = await afterTheClose({ recoverReceipt: false });
    expect(result).toMatchObject({ status: "closed" });
    await f.sweep();
    const answer = await successor(f);
    expect(answer.refused).toBe(true);
    expect(answer.text).toMatch(/role_not_started/);
    expect(f.world.calls.filter((call) => call.method === "staffing.emergency.start.v1")).toEqual([]);
  });
});
