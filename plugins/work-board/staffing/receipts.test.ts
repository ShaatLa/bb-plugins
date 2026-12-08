import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, fixtures, INPUTS, LEAD, rpcError } from "./fixture";
import { supersedeForScope } from "./store";

afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });
const states = (f: ReturnType<typeof fixture>) => f.attempts().map((attempt) => attempt.state);
/** The started sessions the Staffing tab lists for the card: one per role that has a launch. */
const launches = (f: ReturnType<typeof fixture>) => f.service.view(f.task.id).rounds.flatMap((round) => round.roles).flatMap((role) => role.launch ? [{ attempt_id: role.launch.attemptId, thread_id: role.launch.threadId, attachment: role.launch.attachment }] : []);
const roleStates = (f: ReturnType<typeof fixture>) => f.service.view(f.task.id).rounds.flatMap((round) => round.roles).map((role) => role.state);
const lost = () => { throw rpcError("transport_error", "lost"); };

/** An agreed role whose start answer is lost: the attempt is in progress and Spawn Gate may or may not know it. */
async function inFlight(options: { attachment?: "pending" | "confirmed" | "unconfirmed" } = {}) {
  const f = fixture();
  await f.ready();
  f.world.answer = lost;
  await f.agreeOn("standard");
  await f.sweep();
  expect(states(f)).toEqual(["in_progress"]);
  return { f, attempt: f.attempts()[0], started: (threadId = "thr_child", attachment = options.attachment ?? "confirmed") => f.started(f.attempts()[0].attempt_id, threadId, { attachment }) };
}

describe("dispatch has a single winner", () => {
  it("never reads a live emergency dispatch as missing, and sends it once", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => ({ attemptId, status: "refused", reasonCode: "gate_refused", message: "no" }) as never;
    await f.agreeOn("standard");
    await f.sweep();
    expect(states(f)).toEqual(["refused"]);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered: () => void = () => {};
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    f.world.answer = async (attemptId) => { entered(); await gate; return f.started(attemptId, "thr_manual"); };
    const request = f.act(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "Start it by hand", profile: "light", inputs: INPUTS });
    await reached;
    // The live dispatch is inside Spawn Gate and its outcome is still missing there: a sweep must neither read nor replay it.
    await f.sweep(); await f.sweep();
    expect(f.world.calls.filter((call) => call.method === "staffing.emergency.start.v1")).toHaveLength(1);
    release();
    expect((await request).refused).toBe(false);
    expect(states(f)).toEqual(["refused", "started"]);
    expect(f.world.calls.filter((call) => call.method === "staffing.emergency.start.v1")).toHaveLength(1);
  });

  it("replays a lost answer only while the claim is still ready, and ends it once the claim is revoked", async () => {
    const { f, attempt } = await inFlight();
    // A held gate is neither a replay nor an end.
    const before = f.world.calls.length;
    f.plan("in_review");
    f.world.answer = undefined;
    await f.sweep();
    expect(states(f)).toEqual(["in_progress"]);
    expect(f.world.calls).toHaveLength(before);
    // A changed choice revokes the claim: Spawn Gate never had it, so it is superseded without another call.
    f.plan();
    f.db.prepare("UPDATE staffing_roles SET revision=revision+1").run();
    await f.sweep();
    // The first attempt ends without another call; the new revision of the choice then gets an attempt of its own.
    expect(f.attempts()[0]).toMatchObject({ attempt_id: attempt.attempt_id, state: "superseded" });
    expect(f.world.calls.slice(before).every((call) => call.attemptId !== attempt.attempt_id)).toBe(true);
  });

  it("does not replay an unknown attempt, and does not act on a read that went stale", async () => {
    const { f } = await inFlight();
    f.db.prepare("UPDATE staffing_attempts SET state='unknown'").run();
    const before = f.world.calls.length;
    await f.sweep(); await f.sweep();
    expect(f.world.calls).toHaveLength(before);
    expect(states(f)).toEqual(["unknown"]);
  });
});

describe("settlement re-reads the attempt and checks the answer", () => {
  it("treats an answer for another attempt id as unverified, for the start and for the outcome read", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => f.started(`${attemptId}-other`, "thr_child");
    await f.agreeOn("standard");
    await f.sweep();
    expect(states(f)).toEqual(["unknown"]);
    expect(launches(f)).toEqual([]);

    const { f: g, attempt, started } = await inFlight();
    g.world.outcomes.set(attempt.attempt_id, g.started(`${attempt.attempt_id}-other`) );
    await g.sweep();
    expect(states(g)).toEqual(["unknown"]);
    expect(launches(g)).toEqual([]);
    expect(started()).toMatchObject({ status: "started" });
  });

  it("rejects a different child after the first was confirmed, and keeps the first", async () => {
    const { f, attempt, started } = await inFlight();
    f.world.outcomes.set(attempt.attempt_id, started("thr_first"));
    await f.sweep();
    expect(launches(f)).toEqual([{ attempt_id: attempt.attempt_id, thread_id: "thr_first", attachment: "confirmed" }]);
    f.service.settleOutcome(attempt.attempt_id, started("thr_second"));
    expect(launches(f).map((row) => row.thread_id)).toEqual(["thr_first"]);
    expect(f.attempts().map((row) => row.thread_id)).toEqual(["thr_first"]);
    await f.sweep();
    expect(f.sentTo(f.MANAGER).filter((text) => /second child/.test(text))).toHaveLength(1);
  });

  it("is idempotent for a repeated confirmed receipt and never moves an attachment backwards", async () => {
    const { f, attempt, started } = await inFlight();
    f.service.settleOutcome(attempt.attempt_id, started("thr_child", "pending"));
    f.service.settleOutcome(attempt.attempt_id, started("thr_child", "pending"));
    expect(launches(f)).toHaveLength(1);
    expect(f.events("started")).toHaveLength(1);
    f.service.settleOutcome(attempt.attempt_id, started("thr_child", "confirmed"));
    f.service.settleOutcome(attempt.attempt_id, started("thr_child", "unconfirmed"));
    f.service.settleOutcome(attempt.attempt_id, started("thr_child", "pending"));
    expect(launches(f)[0]!.attachment).toBe("confirmed");
    expect(f.events("attachment").map((event) => event.data.attachment)).toEqual(["confirmed"]);
    expect(f.store.tasks.listComments(f.task.id).filter((comment) => comment.body.startsWith("Staffing:"))).toHaveLength(1);
  });

  it("does not revive a settled attempt from a late cap, progress or refusal answer", async () => {
    const cap = (id: string) => ({ attemptId: id, status: "held", reasonCode: "project_active_card_limit", message: "full" }) as never;
    const progress = (id: string) => ({ attemptId: id, status: "in_progress" }) as never;
    const refused = (id: string) => ({ attemptId: id, status: "refused", reasonCode: "gate_refused", message: "no" }) as never;
    for (const state of ["superseded", "refused", "reason_held", "offline_held"]) {
      const { f, attempt } = await inFlight();
      f.db.prepare("UPDATE staffing_attempts SET state=?").run(state);
      for (const answer of [cap, progress, refused]) f.service.settleOutcome(attempt.attempt_id, answer(attempt.attempt_id));
      expect(states(f), state).toEqual([state]);
      expect(f.events("hold").length + f.events("refusal").length, state).toBe(0);
    }
    const { f, attempt, started } = await inFlight();
    f.service.settleOutcome(attempt.attempt_id, started());
    for (const answer of [cap, progress, refused]) f.service.settleOutcome(attempt.attempt_id, answer(attempt.attempt_id));
    expect(states(f)).toEqual(["started"]);
  });

  it("records a confirmed child of a launch already in flight even after the round was superseded, and the role stays fenced", async () => {
    const { f, attempt, started } = await inFlight();
    f.db.transaction(() => supersedeForScope(f.db, f.task.id))();
    expect(states(f)).toEqual(["in_progress"]);
    f.world.outcomes.set(attempt.attempt_id, started("thr_child", "pending"));
    await f.sweep();
    expect(states(f)).toEqual(["started"]);
    expect(launches(f)).toHaveLength(1);
    expect(roleStates(f)).toEqual(["started"]);
    // A new round for the same role cannot start a second child while the first is not attached.
    f.world.answer = undefined;
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Again" }] });
    await f.ok(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "Fits", inputs: INPUTS });
    await f.ok("thr_planner", { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "Matches" });
    await f.sweep();
    expect(f.attempts()).toHaveLength(1);
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles[0].hold).toMatchObject({ code: "role_filled" });
  });
});

describe("a started child that is not attached fences new rounds until it is resolved", () => {
  const second = async (f: ReturnType<typeof fixture>) => {
    f.db.transaction(() => supersedeForScope(f.db, f.task.id))();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Again" }] });
    await f.ok(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "Fits", inputs: INPUTS });
    await f.ok("thr_planner", { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "Matches" });
  };

  it.each(["pending", "unconfirmed"] as const)("holds the next round while the attachment is %s, in the claim, the sweep and a manual start", async (attachment) => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => f.started(attemptId, "thr_child", { attachment });
    await f.agreeOn("standard");
    await f.sweep();
    expect(launches(f)[0]!.attachment).toBe(attachment);
    f.world.calls.length = 0;
    await second(f);
    await f.sweep();
    expect(f.world.calls).toEqual([]);
    expect(f.attempts()).toHaveLength(1);
    f.db.prepare("UPDATE staffing_attempts SET state='refused' WHERE attempt_id=(SELECT attempt_id FROM staffing_attempts LIMIT 1)").run();
    expect((await f.act(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "By hand", profile: "light", inputs: INPUTS })).text).toMatch(/role_filled/);
  });

  it("releases the fence when the attachment is confirmed, or when the child is gone from the host", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => f.started(attemptId, "thr_child", { attachment: "pending" });
    await f.agreeOn("standard");
    await f.sweep();
    await second(f);
    f.world.answer = undefined;
    await f.sweep();
    expect(f.attempts()).toHaveLength(1);
    // The host reports the child archived: the fence ends and the new round starts its own child.
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_child") return { id: threadId, status: "idle", archivedAt: 1, deletedAt: null, parentThreadId: null, projectId: "proj_example", title: "t" } as never;
      return { id: threadId, status: "idle", archivedAt: null, deletedAt: null, parentThreadId: null, projectId: "proj_example", title: "t" } as never;
    });
    await f.sweep();
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["started", "started"]);

    const g = fixture();
    await g.ready();
    g.world.answer = (attemptId) => g.started(attemptId, "thr_child", { attachment: "pending" });
    await g.agreeOn("standard");
    await g.sweep();
    await second(g);
    g.world.answer = undefined;
    g.world.outcomes.set(g.attempts()[0].attempt_id, g.started(g.attempts()[0].attempt_id, "thr_child", { attachment: "confirmed" }));
    await g.sweep();
    expect(g.attempts().map((attempt) => attempt.state)).toEqual(["started", "started"]);
  });
});
