import { afterEach, describe, expect, it } from "vitest";
import type { StaffingView } from "../shared/staffing";
import { captureStaffingProject, restoreStaffing, staffingRecordProblem } from "./archive";
import { fixture, fixtures, INPUTS, LEAD, MANAGER, PLANNER, rpcError } from "./fixture";
import { supersedeForScope } from "./store";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });
type Fixture = ReturnType<typeof fixture>;
const REASON = "The matching session is gone and the role is free";
const MISMATCH = /not confirmed to run the agreed variant/;

/** What the host says about each thread: live unless named. */
const host = (f: Fixture, states: Record<string, "archived" | "missing" | "error">, onRead?: (threadId: string) => void) =>
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    onRead?.(threadId);
    if (states[threadId] === "error") throw rpcError("handler_error", "host down");
    if (states[threadId] === "missing") throw rpcError("thread_not_found", "gone");
    return { id: threadId, status: "idle", archivedAt: states[threadId] === "archived" ? 1 : null, deletedAt: null, parentThreadId: null, projectId: "proj_example", title: "t" } as never;
  });
const role = async (f: Fixture) => (await f.call("getStaffing", { taskId: f.task.id }) as StaffingView).rounds[0]!.roles[0]!;
const roundRevision = (f: Fixture) => f.db.prepare<[], { revision: number }>("SELECT revision FROM staffing_rounds WHERE state='open'").get()!.revision;
const detach = (f: Fixture, thread: string) => f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(thread);
/** Attempts of the open round only: a start of an earlier round is not the new launch. */
const newAttempts = (f: Fixture) => f.attempts().filter((attempt) => attempt.round_id === f.db.prepare<[], { id: string }>("SELECT id FROM staffing_rounds WHERE state='open'").get()!.id);
const noticeStates = (f: Fixture) => f.db.prepare<[], { state: string }>("SELECT state FROM staffing_notices WHERE kind='holder_variant' ORDER BY created_at").all().map((row) => row.state);
const states = (f: Fixture) => f.attempts().map((attempt) => attempt.state);
const retry = (f: Fixture, caller = LEAD) => f.act(caller, { action: "retry", key: f.task.key, role: "executor", reason: REASON });
const toLead = (f: Fixture) => f.threads.requests.filter((request) => request.threadId === LEAD && MISMATCH.test(request.text));
const due = (f: Fixture) => f.db.prepare("UPDATE staffing_notices SET next_at='2000-01-01T00:00:00.000Z' WHERE state='pending'").run();

/** Round 1 started `thr_child` as `profile` and left it attached; a scope change then opens round 2, agreed on `next` (no session of its own yet). */
async function twoRounds(profile: string, next: string, opts: { attachment?: "pending" | "unconfirmed"; tamper?: (f: Fixture) => void } = {}) {
  const f = fixture();
  await f.ready();
  f.world.answer = (attemptId) => f.started(attemptId, "thr_child", { attachment: opts.attachment ?? "confirmed" });
  await f.agreeOn(profile);
  await f.sweep();
  f.attach("thr_child", "executor");
  supersedeForScope(f.db, f.task.id);
  opts.tamper?.(f);
  f.world.answer = (attemptId) => f.started(attemptId, "thr_second");
  await f.agreeOn(next);
  await f.sweep();
  return f;
}
/** What an older version wrote: the role counted as fulfilled with only the message of the first holder. */
function oldMark(f: Fixture, detail = "thr_child already holds the executor role on this card.") {
  const round = f.db.prepare<[], { id: string }>("SELECT id FROM staffing_rounds WHERE state='open'").get()!;
  f.db.prepare("UPDATE staffing_roles SET state='fulfilled' WHERE round_id=?").run(round.id);
  f.db.prepare("DELETE FROM staffing_events WHERE kind='fulfilled_elsewhere'").run();
  f.db.prepare("INSERT INTO staffing_events(task_id, round_id, role, kind, actor, data, created_at) VALUES (?, ?, 'executor', 'fulfilled_elsewhere', 'Work Board', ?, ?)")
    .run(f.task.id, round.id, JSON.stringify({ detail }), new Date().toISOString());
  return round.id;
}
const launchRow = (f: Fixture, attemptId: string, thread: string, profile: string | null, attachment = "confirmed") => {
  f.db.prepare("INSERT INTO staffing_launches(attempt_id, task_id, round_id, role, kind, profile_key, thread_id, tier, provider_id, model_id, effort, attachment, created_at) VALUES (?, ?, ?, 'executor', 'automatic', ?, ?, 'medium', 'codex', 'model-a', 'high', ?, ?)")
    .run(attemptId, f.task.id, "round_earlier", profile, thread, attachment, new Date().toISOString());
};

describe("a session of an earlier round fulfils a role only with the agreed variant", () => {
  it("counts a holder that ran the agreed profile, starts nothing, and keeps the structured refs local", async () => {
    const f = await twoRounds("standard", "standard");
    expect(states(f)).toEqual(["started"]);
    expect((await role(f)).state).toBe("fulfilled");
    expect(f.events("fulfilled_elsewhere")).toEqual([expect.objectContaining({ data: expect.objectContaining({ holders: ["thr_child"] }) })]);
    const history = captureStaffingProject(f.db, f.project.id).get(f.task.id)!;
    expect(staffingRecordProblem(history)).toBeUndefined();
    expect(history.events.filter((event) => event.kind === "fulfilled_elsewhere").map((event) => event.data)).toEqual([{}]);
    expect(JSON.stringify(history)).not.toMatch(/thr_child already|holders/);
  });

  it("leaves the role agreed for another profile, says what ran and what was agreed, reminds the lead once, and changes nothing on a repeat", async () => {
    const f = await twoRounds("standard", "strong");
    expect(states(f)).toEqual(["started"]);
    const view = await role(f);
    expect(view.state).toBe("agreed");
    expect(view.hold).toMatchObject({ code: "role_filled" });
    expect(view.hold!.message).toMatch(/thr_child was launched as profile standard\. Agreed: strong\. Finish the handover/);
    const revision = view.revision, round = roundRevision(f);
    await f.sweep(); due(f); await f.sweep(); await f.sweep();
    expect(toLead(f)).toHaveLength(1);
    expect(toLead(f)[0]!.text).toContain("profile standard");
    expect([(await role(f)).revision, roundRevision(f)]).toEqual([revision, round]);
    // The holder leaving voids a reminder that was not sent yet, and the agreed variant starts once.
    detach(f, "thr_child");
    await f.sweep();
    expect(states(f)).toEqual(["started", "started"]);
    expect((await role(f)).launch).toMatchObject({ threadId: "thr_second", profileKey: "strong" });
  });

  it("starts the agreed variant after the mismatching holder is archived while its row stays", async () => {
    const f = await twoRounds("standard", "strong");
    f.db.prepare("UPDATE task_threads SET live_status='completed' WHERE thread_id='thr_child'").run();
    await f.sweep(); await f.sweep();
    expect(states(f)).toEqual(["started", "started"]);
  });

  it("does not count a manual holder without a receipt, and starts after it leaves", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => f.started(attemptId, "thr_second");
    f.attach("thr_manual", "executor");
    await f.agreeOn("standard");
    await f.sweep();
    const view = await role(f);
    expect(view.state).toBe("agreed");
    expect(view.hold!.message).toMatch(/thr_manual has an unknown variant: no launch receipt for this card and role/);
    expect(f.attempts()).toHaveLength(0);
    detach(f, "thr_manual");
    await f.sweep();
    expect(states(f)).toEqual(["started"]);
  });

  it("needs every holder to match, in either order of rows", async () => {
    for (const order of [["thr_a", "thr_b"], ["thr_b", "thr_a"]]) {
      const f = fixture();
      await f.ready();
      launchRow(f, "att_a", "thr_a", "standard");
      launchRow(f, "att_b", "thr_b", "light");
      for (const thread of order) f.attach(thread, "executor");
      await f.agreeOn("standard");
      await f.sweep();
      const view = await role(f);
      expect(view.state).toBe("agreed");
      expect(view.hold!.message).toMatch(/thr_b was launched as profile light/);
      expect(view.hold!.message).not.toMatch(/thr_a was/);
      f.db.prepare("UPDATE staffing_launches SET profile_key='standard' WHERE attempt_id='att_b'").run();
      await f.sweep();
      expect((await role(f)).state).toBe("fulfilled");
      expect(f.events("fulfilled_elsewhere")[0]!.data).toMatchObject({ holders: ["thr_a", "thr_b"] });
    }
  });
});

describe("existing fulfilled records", () => {
  it("returns a provably wrong mark to agreed, keeping the choice and inputs, and starts once after the holder left", async () => {
    const f = await twoRounds("standard", "strong");
    detach(f, "thr_child");
    const before = await role(f);
    const round = roundRevision(f);
    oldMark(f);
    f.db.prepare("DELETE FROM staffing_attempts WHERE round_id=(SELECT id FROM staffing_rounds WHERE state='open')").run();
    await f.sweep();
    const reopened = f.events("fulfillment_reopened");
    expect(reopened).toHaveLength(1);
    expect(reopened[0]!.data).toMatchObject({ holders: ["thr_child"] });
    expect(String(reopened[0]!.data.detail)).toContain("profile standard");
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
    const view = await role(f);
    expect(view).toMatchObject({ state: "started", effective: { profile: "strong" }, inputs: INPUTS, launch: { threadId: "thr_second", profileKey: "strong" } });
    expect(view.revision).toBeGreaterThan(before.revision);
    expect(roundRevision(f)).toBeGreaterThan(round);
    await f.sweep(); await f.sweep();
    expect(f.events("fulfillment_reopened")).toHaveLength(1);
    expect(newAttempts(f)).toHaveLength(1);
  });

  it("reopens a wrong mark whose link was removed or archived, and keeps the role while a wrong holder is still live", async () => {
    const live = await twoRounds("standard", "strong");
    oldMark(live);
    await live.sweep();
    expect(live.events("fulfillment_reopened")).toHaveLength(1);
    expect(await role(live)).toMatchObject({ state: "agreed", hold: { code: "role_filled" } });
    expect(states(live)).toEqual(["started"]);
    live.db.prepare("UPDATE task_threads SET live_status='completed' WHERE thread_id='thr_child'").run();
    await live.sweep();
    expect(states(live)).toEqual(["started", "started"]);
  });

  it("treats an unconfirmed receipt as no proof: nothing is reopened or started until trustworthy evidence exists, then it recovers once", async () => {
    const f = await twoRounds("standard", "strong", { attachment: "unconfirmed" });
    detach(f, "thr_child");
    oldMark(f);
    await f.sweep(); await f.sweep();
    expect(f.events("fulfillment_reopened")).toEqual([]);
    expect(await role(f)).toMatchObject({ state: "fulfilled", hold: { code: "fulfillment_unverified" } });
    expect(newAttempts(f)).toEqual([]);
    // The reconciliation confirms the attachment: the receipt now proves the other variant, the mark is reopened and the agreed variant starts once.
    f.db.prepare("UPDATE staffing_launches SET attachment='confirmed' WHERE thread_id='thr_child'").run();
    await f.sweep(); await f.sweep();
    expect(f.events("fulfillment_reopened")).toHaveLength(1);
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
  });

  it("lets only the explicit retry reopen an unconfirmed legacy mark, once the host showed the predecessor gone", async () => {
    const f = await twoRounds("standard", "strong", { attachment: "unconfirmed" });
    detach(f, "thr_child");
    oldMark(f);
    expect((await retry(f)).text).toMatch(/^\[role_unresolved\]/);
    host(f, { thr_child: "archived" });
    await f.sweep();
    expect(f.events("fulfillment_reopened")).toEqual([]);
    expect((await retry(f)).refused).toBe(false);
    await f.sweep(); await f.sweep();
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
  });

  it("keeps a mark that proves nothing, explains it, and lets only an explicit retry reopen it once the role is free", async () => {
    const f = await twoRounds("standard", "standard");
    oldMark(f, "an unreadable note");
    detach(f, "thr_child");
    await f.sweep(); await f.sweep();
    expect(f.events("fulfillment_reopened")).toHaveLength(0);
    const view = await role(f);
    expect(view).toMatchObject({ state: "fulfilled", hold: { code: "fulfillment_unverified" } });
    expect(view.hold!.message).toMatch(/not confirmed.*retry/);
    expect(states(f)).toEqual(["started"]);
    // A live holder blocks the retry with a code and changes nothing.
    f.attach("thr_manual", "executor");
    const blocked = await retry(f);
    expect(blocked).toMatchObject({ refused: true });
    expect(blocked.text).toMatch(/^\[role_held\]/);
    expect((await role(f)).state).toBe("fulfilled");
    detach(f, "thr_manual");
    expect((await retry(f, MANAGER)).refused).toBe(false);
    await f.sweep();
    expect(states(f)).toEqual(["started", "started"]);
  });
});

describe("the explicit start after a matching holder left", () => {
  it("never starts by itself, refuses a successor with the working path, and starts once on the lead's retry", async () => {
    const f = await twoRounds("standard", "standard");
    detach(f, "thr_child");
    await f.sweep(); await f.sweep();
    expect(newAttempts(f)).toEqual([]);
    const asked = await f.act(LEAD, { action: "successor", key: f.task.key, role: "executor", reason: REASON, expectedRevision: (await role(f)).revision, previousAttemptId: "x", inputs: INPUTS });
    expect(asked).toMatchObject({ refused: true });
    expect(asked.text).toMatch(/^\[role_not_started\].*fulfilled.*call retry with a reason/);
    expect((await f.act(OTHER_THREAD, { action: "retry", key: f.task.key, role: "executor", reason: REASON })).text).toMatch(/^\[not_authorized\]/);
    const before = roundRevision(f);
    expect((await retry(f)).refused).toBe(false);
    expect(f.events("fulfilled_retry_requested")).toEqual([expect.objectContaining({ actor: LEAD, data: expect.objectContaining({ reason: REASON, released: [] }) })]);
    expect(roundRevision(f)).toBeGreaterThan(before);
    await f.sweep(); await f.sweep();
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
    expect((await role(f)).launch).toMatchObject({ threadId: "thr_second" });
    expect((await retry(f)).refused).toBe(true);
    expect(newAttempts(f)).toHaveLength(1);
  });

  it("dispatches exactly once after the host confirms a still-attached matching holder archived, and never reverts to fulfilled", async () => {
    const f = await twoRounds("standard", "standard");
    expect(f.events("fulfilled_elsewhere")).toHaveLength(1);
    host(f, { thr_child: "archived" });
    expect((await retry(f)).refused).toBe(false);
    expect(f.events("fulfilled_retry_requested")[0]!.data).toMatchObject({ released: [expect.objectContaining({ threadId: "thr_child" })] });
    await f.sweep(); await f.sweep(); await f.sweep();
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
    expect(await role(f)).toMatchObject({ state: "started", launch: { threadId: "thr_second" } });
    expect(f.events("fulfilled_elsewhere")).toHaveLength(1);
  });

  it("reads the host for a marked holder still attached in any status, and refuses a live or unverified one with a code", async () => {
    for (const status of ["idle", "completed", "failed"]) {
      const f = await twoRounds("standard", "standard");
      f.db.prepare("UPDATE task_threads SET live_status=? WHERE thread_id='thr_child'").run(status);
      const live = await retry(f);
      expect(live.text).toMatch(/^\[previous_session_live\]/);
      host(f, { thr_child: "error" });
      expect((await retry(f)).text).toMatch(/^\[host_unknown\]/);
      expect(f.events("fulfilled_retry_requested")).toEqual([]);
      expect((await role(f)).state).toBe("fulfilled");
      host(f, { thr_child: "missing" });
      expect((await retry(f)).refused).toBe(false);
      await f.sweep();
      expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
    }
  });

  it("checks the role occupancy on its own: a plan hold neither blocks the retry of a free role nor hides a live holder", async () => {
    const f = await twoRounds("standard", "standard");
    detach(f, "thr_child");
    f.attach("thr_manual", "executor");
    f.db.prepare("UPDATE task_plans SET state='draft'").run();
    expect((await retry(f)).text).toMatch(/^\[role_held\]/);
    expect((await role(f)).state).toBe("fulfilled");
    detach(f, "thr_manual");
    expect((await retry(f)).refused).toBe(false);
    await f.sweep();
    expect(newAttempts(f)).toEqual([]);
    expect(await role(f)).toMatchObject({ state: "agreed", hold: { code: "plan_not_approved" } });
    f.plan();
    await f.sweep(); await f.sweep();
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
  });

  it("refuses a conflict, an unresolved child and a launch in flight, each with its code", async () => {
    const f = await twoRounds("standard", "standard");
    detach(f, "thr_child");
    launchRow(f, "att_unresolved", "thr_unresolved", "standard", "pending");
    expect((await retry(f)).text).toMatch(/^\[role_unresolved\]/);
    f.db.prepare("UPDATE staffing_launches SET fence_released_at='2026-01-01T00:00:00.000Z' WHERE attempt_id='att_unresolved'").run();
    const round = f.db.prepare<[], { id: string; scope_epoch: number }>("SELECT id, scope_epoch FROM staffing_rounds WHERE state='open'").get()!;
    f.db.prepare("INSERT INTO staffing_attempts(attempt_id, task_id, round_id, role, kind, role_revision, scope_epoch, binding, state, created_at, updated_at) VALUES ('att_flight', ?, ?, 'executor', 'automatic', 1, ?, '{}', 'claimed', ?, ?)")
      .run(f.task.id, round.id, round.scope_epoch, new Date().toISOString(), new Date().toISOString());
    expect((await retry(f)).text).toMatch(/^\[launch_in_flight\]/);
    f.db.prepare("DELETE FROM staffing_attempts WHERE attempt_id='att_flight'").run();
    f.db.prepare("INSERT INTO staffing_attempts(attempt_id, task_id, round_id, role, kind, role_revision, scope_epoch, binding, state, reason_code, created_at, updated_at) VALUES ('att_conflict', ?, ?, 'executor', 'automatic', 1, ?, '{}', 'superseded', 'receipt_conflict', ?, ?)")
      .run(f.task.id, round.id, round.scope_epoch, new Date().toISOString(), new Date().toISOString());
    expect((await retry(f)).text).toMatch(/^\[role_unresolved\]/);
    expect(f.events("fulfilled_retry_requested")).toEqual([]);
  });

  it("refuses when the marked holder is attached again, or another session takes the role, while the host is read", async () => {
    const reattached = await twoRounds("standard", "standard");
    host(reattached, { thr_child: "archived" }, () => reattached.db.prepare("UPDATE task_threads SET attached_at='2099-01-01T00:00:00.000Z' WHERE thread_id='thr_child'").run());
    expect((await retry(reattached)).text).toMatch(/^\[reattached\]/);
    const taken = await twoRounds("standard", "standard");
    detach(taken, "thr_child");
    taken.attach("thr_other_marked", "executor");
    expect((await retry(taken)).text).toMatch(/^\[role_held\]/);
    expect((await role(taken)).state).toBe("fulfilled");
  });

  it("keeps a valid reattachment: a holder attached again after the retry holds the role anew and nothing starts", async () => {
    const f = await twoRounds("standard", "standard");
    host(f, { thr_child: "archived", [LEAD]: "missing" });
    expect((await retry(f)).refused).toBe(false);
    await f.sweep();
    // The lead is unreachable, so nothing was dispatched; the old session is attached again as a new row.
    expect(newAttempts(f)).toEqual([]);
    f.db.prepare("UPDATE task_threads SET attached_at='2099-01-01T00:00:00.000Z' WHERE thread_id='thr_child'").run();
    host(f, {});
    await f.sweep(); await f.sweep();
    expect(newAttempts(f)).toEqual([]);
    expect((await role(f)).state).toBe("fulfilled");
  });

  it("refuses a reason that carries a secret with its code, while an ordinary retry answers as before", async () => {
    const f = await twoRounds("standard", "standard");
    detach(f, "thr_child");
    const bad = await f.act(LEAD, { action: "retry", key: f.task.key, role: "executor", reason: "key AKIAABCDEFGHIJKLMNOP" });
    expect(bad.text).toMatch(/^\[invalid_reason\]/);
    const agreed = await twoRounds("standard", "strong");
    const ordinary = await retry(agreed);
    expect(ordinary).toMatchObject({ refused: true });
    expect(ordinary.text).not.toMatch(/^\[/);
  });
});

describe("what the lead and the card show", () => {
  it("voids an unsent reminder when the holder leaves or the agreement changes, and sends nothing", async () => {
    const left = await twoRounds("standard", "strong");
    expect(noticeStates(left)).toEqual(["pending"]);
    detach(left, "thr_child");
    await left.sweep();
    expect(noticeStates(left)).toEqual(["canceled"]);
    due(left); await left.sweep();
    expect(toLead(left)).toEqual([]);

    const changed = await twoRounds("standard", "strong");
    expect(noticeStates(changed)).toEqual(["pending"]);
    await changed.ok(LEAD, { action: "override", key: changed.task.key, role: "executor", profile: "standard", reason: "Keep the running session", expectedRevision: (await role(changed)).revision });
    await changed.sweep();
    expect(noticeStates(changed)).toEqual(["canceled"]);
    due(changed); await changed.sweep();
    expect(toLead(changed)).toEqual([]);
    expect((await role(changed)).state).toBe("fulfilled");
  });

  it("prints the diagnosis in human staffing show for a mismatching holder and for an unverified mark", async () => {
    const f = await twoRounds("standard", "strong");
    const mismatch = (await f.run(["staffing", "show", f.task.key])).stdout;
    expect(mismatch).toMatch(/held: role_filled/);
    expect(mismatch).toMatch(/thr_child was launched as profile standard\. Agreed: strong\. Finish the handover/);
    const unverified = await twoRounds("standard", "standard");
    oldMark(unverified, "an unreadable note");
    const text = (await unverified.run(["staffing", "show", unverified.task.key])).stdout;
    expect(text).toMatch(/held: fulfillment_unverified/);
    expect(text).toMatch(/not confirmed.*retry with a reason/);
  });

  it("does not reopen a mark on a closed card, and does not write a mark into a round that ended", async () => {
    const closed = await twoRounds("standard", "strong");
    oldMark(closed);
    closed.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(closed.task.id);
    await closed.sweep();
    expect(closed.events("fulfillment_reopened")).toEqual([]);

    const ended = await twoRounds("standard", "standard");
    // The mark of a round the card has left is never written: undo it, end the round, and let the pass run.
    ended.db.prepare("UPDATE staffing_roles SET state='agreed' WHERE state='fulfilled'").run();
    ended.db.prepare("DELETE FROM staffing_events WHERE kind='fulfilled_elsewhere'").run();
    supersedeForScope(ended.db, ended.task.id);
    await ended.sweep();
    expect(ended.events("fulfilled_elsewhere")).toEqual([]);
  });

  it("keeps the two fulfilment events out of an export and out of a restore", async () => {
    const reopened = await twoRounds("standard", "strong");
    detach(reopened, "thr_child");
    oldMark(reopened);
    await reopened.sweep();
    expect(reopened.events("fulfillment_reopened")).toHaveLength(1);
    const retried = await twoRounds("standard", "standard");
    detach(retried, "thr_child");
    expect((await retry(retried)).refused).toBe(false);
    await retried.sweep();
    expect(retried.events("fulfilled_retry_requested")).toHaveLength(1);
    for (const source of [reopened, retried]) {
      const history = captureStaffingProject(source.db, source.project.id).get(source.task.id)!;
      expect(staffingRecordProblem(history)).toBeUndefined();
      expect(JSON.stringify(history)).not.toMatch(/fulfillment_reopened|fulfilled_retry_requested|released|linkId/);
      const target = fixture();
      expect(restoreStaffing(target.db, target.task.id, history)).toBe(true);
      await target.sweep();
      expect(target.events("fulfillment_reopened")).toEqual([]);
      expect(target.events("fulfilled_retry_requested")).toEqual([]);
      expect(target.attempts()).toEqual([]);
    }
  });
});

describe("evidence that proves nothing", () => {
  const cases: [string, { attachment?: "pending" | "unconfirmed"; tamper?: (f: Fixture) => void }][] = [
    ["a pending attachment", { attachment: "pending" }],
    ["an unconfirmed attachment", { attachment: "unconfirmed" }],
    ["a receipt conflict", { tamper: (f) => f.db.prepare("UPDATE staffing_attempts SET reason_code='receipt_conflict'").run() }],
    ["two launches of the same session for the role", { tamper: (f) => launchRow(f, "att_again", "thr_child", "light") }],
  ];
  for (const [name, opts] of cases) {
    it(`does not count a holder on ${name}, and does not reopen a legacy mark on it`, async () => {
      const counted = await twoRounds("standard", "standard", opts);
      expect(await role(counted)).toMatchObject({ state: "agreed" });
      expect(counted.events("fulfilled_elsewhere")).toEqual([]);
      expect(newAttempts(counted)).toEqual([]);
      // The receipt would read as another variant if it were trusted, yet a mark made for it is left alone.
      const legacy = await twoRounds("standard", "strong", opts);
      detach(legacy, "thr_child");
      oldMark(legacy);
      await legacy.sweep(); await legacy.sweep();
      expect(legacy.events("fulfillment_reopened")).toEqual([]);
      expect((await role(legacy)).state).toBe("fulfilled");
      expect(newAttempts(legacy)).toEqual([]);
    });
  }

  it("lets a former holder that is attached in another role leave the retry alone, while one attached in this role needs the host", async () => {
    const f = await twoRounds("standard", "standard");
    f.db.prepare("UPDATE task_threads SET role='designer' WHERE thread_id='thr_child'").run();
    expect((await retry(f)).refused).toBe(false);
    await f.sweep(); await f.sweep();
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
    const same = await twoRounds("standard", "standard");
    same.db.prepare("UPDATE task_threads SET live_status='failed' WHERE thread_id='thr_child'").run();
    expect((await retry(same)).text).toMatch(/^\[previous_session_live\]/);
  });
});

describe("the role message and the reminder follow what admission would do", () => {
  it("says detaching alone cannot free an unconfirmed attachment, shows the fence that remains, and starts only once the host shows the session gone", async () => {
    const f = await twoRounds("standard", "strong", { attachment: "unconfirmed" });
    const view = await role(f);
    expect(view.hold!.message).toMatch(/thr_child has an unknown variant: launch attachment unconfirmed/);
    expect(view.hold!.message).toMatch(/detaching alone does not release the role: archive the session/);
    expect(view.hold!.message).toMatch(/only makes the agreed variant eligible/);
    expect(noticeStates(f)).toEqual(["pending"]);
    detach(f, "thr_child");
    await f.sweep(); await f.sweep();
    expect(newAttempts(f)).toEqual([]);
    expect((await role(f)).hold).toMatchObject({ code: "role_filled", message: expect.stringMatching(/thr_child was started for the executor role and is not attached yet/) });
    expect(noticeStates(f)).toEqual(["canceled"]);
    host(f, { thr_child: "archived" });
    await f.sweep(); await f.sweep();
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
  });

  it("names an independent gate beside the holder, withdraws the reminder while that gate decides, and asks again when it is the holder that does", async () => {
    const f = await twoRounds("standard", "strong");
    expect(noticeStates(f)).toEqual(["pending"]);
    f.db.prepare("UPDATE task_plans SET state='draft'").run();
    await f.sweep();
    expect(noticeStates(f)).toEqual(["canceled"]);
    const hold = (await role(f)).hold!;
    expect(hold.code).toBe("plan_not_approved");
    expect(hold.message).toMatch(/thr_child was launched as profile standard\. Agreed: strong\./);
    expect(hold.message).toMatch(/Also in the way: plan_not_approved:/);
    expect(f.db.prepare("SELECT reason FROM staffing_reminder_decisions WHERE kind='holder_variant'").all()).toEqual([{ reason: "suppressed_plan_not_approved" }]);
    f.plan();
    await f.sweep();
    expect(noticeStates(f)).toEqual(["pending"]);
    detach(f, "thr_child");
    await f.sweep(); await f.sweep();
    expect(newAttempts(f).map((attempt) => attempt.state)).toEqual(["started"]);
  });

  it("shows a child that is not attached yet as a fence the release alone would not clear", async () => {
    const f = await twoRounds("standard", "strong");
    launchRow(f, "att_waiting", "thr_waiting", "standard", "pending");
    await f.sweep();
    expect((await role(f)).hold!.message).toMatch(/Also in the way: thr_waiting was started for this role and is not attached yet/);
    detach(f, "thr_child");
    await f.sweep(); await f.sweep();
    expect(newAttempts(f)).toEqual([]);
  });
});

describe("version 2 compares strength and effort", () => {
  async function v2Rounds(next: { strength: string; effort: string }) {
    const f = fixture();
    await f.ready();
    f.world.v2 = true;
    f.world.profiles = [];
    f.world.catalogV2 = { ...f.world.catalogV2, choices: [{ role: "executor", strength: "strong", efforts: ["low", "medium", "high"] }, { role: "executor", strength: "mid", efforts: ["high"] }] };
    await f.harness.callRpc("activateStaffingV2", { projectId: f.project.id, archiveV39Ready: true });
    const agree = async (pair: { strength: string; effort: string }) => {
      await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }] });
      await f.ok(LEAD, { action: "propose", key: f.task.key, role: "executor", pair, reason: "Fits", inputs: INPUTS });
      await f.ok(PLANNER, { action: "propose", key: f.task.key, role: "executor", pair, reason: "Matches" });
    };
    await agree({ strength: "strong", effort: "high" });
    await f.sweep();
    f.attach("thr_child", "executor");
    expect(states(f)).toEqual(["started"]);
    // The v2 outcome reports the attachment as pending; the reconciliation pass confirms it.
    f.db.prepare("UPDATE staffing_launches SET attachment='confirmed'").run();
    supersedeForScope(f.db, f.task.id);
    await agree(next);
    await f.sweep();
    return f;
  }

  it("counts the same pair", async () => {
    const f = await v2Rounds({ strength: "strong", effort: "high" });
    expect((await role(f)).state).toBe("fulfilled");
    expect(states(f)).toEqual(["started"]);
  });

  it("does not count another effort or another strength, and names both pairs", async () => {
    for (const next of [{ strength: "strong", effort: "medium" }, { strength: "mid", effort: "high" }]) {
      const f = await v2Rounds(next);
      const view = await role(f);
      expect(view.state).toBe("agreed");
      expect(view.hold!.message).toContain(`thr_child was launched as strong/high, tier strong, effort high. Agreed: ${next.strength}/${next.effort}.`);
      expect(states(f)).toEqual(["started"]);
    }
  });

  it("does not count a launch whose actual effort differs from the accepted pair", async () => {
    const f = await v2Rounds({ strength: "strong", effort: "high" });
    // Undo the counted mark, then let the receipt say another actual effort.
    f.db.prepare("UPDATE staffing_roles SET state='agreed' WHERE state='fulfilled'").run();
    f.db.prepare("UPDATE staffing_launches SET effort='low'").run();
    f.db.prepare("DELETE FROM staffing_events WHERE kind='fulfilled_elsewhere'").run();
    await f.sweep();
    expect(await role(f)).toMatchObject({ state: "agreed", hold: { code: "role_filled" } });
  });
});

const OTHER_THREAD = "thr_other";
