import { expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { goLive, setup } from "../attention/fixtures";
import { setPauseMode } from "./store";

it("delivers to the executor before allowing a manager claim", async () => {
  const f = setup();
  await goLive(f);
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_example", title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: "thr_example", status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } }]);
  setPauseMode(f.db, f.tracker.id, "on");
  f.makeEligible();
  expect(f.occurrences()[0].executor_state).toBe("pending");
  await f.service.drain();
  expect(f.attempts()).toHaveLength(0);
  expect(f.occurrences()[0]).toMatchObject({ executor_state: "sent" });
  expect(Date.parse(f.occurrences()[0].eligible_at) - Date.now()).toBeGreaterThan(590_000);
  expect(f.threads.rows.some(row => row.threadId === "thr_example")).toBe(true);
  setPauseMode(f.db, f.tracker.id, "off");
  await f.dispose();
});

it("clears pending on mode exit and protects sending from a late result", async () => {
  const f = setup();
  await goLive(f);
  const task = f.card("Example");
  setPauseMode(f.db, f.tracker.id, "on");
  expect(f.occurrences()[0].executor_state).toBe("pending");
  setPauseMode(f.db, f.tracker.id, "off");
  expect(f.occurrences()[0].executor_state).toBe(null);
  setPauseMode(f.db, f.tracker.id, "on");
  f.db.prepare("UPDATE manager_attention SET executor_state='sending' WHERE task_id=?").run(task.id);
  setPauseMode(f.db, f.tracker.id, "off");
  expect(f.occurrences()[0].executor_state).toBe("unknown");
  expect(Date.parse(f.occurrences()[0].eligible_at) - Date.now()).toBeGreaterThan(590_000);
  await f.dispose();
});

it("keeps an uncertain send after switching off during delivery", async () => {
  const f = setup();
  await goLive(f);
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_example", title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: "thr_example", status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } }]);
  setPauseMode(f.db, f.tracker.id, "on");
  f.makeEligible();
  let release!: () => void;
  f.threads.sendGate = new Promise<void>(resolve => { release = resolve; });
  const pending = f.service.drain();
  await vi.waitFor(() => expect(f.occurrences()[0].executor_state).toBe("sending"));
  setPauseMode(f.db, f.tracker.id, "off");
  expect(f.occurrences()[0].executor_state).toBe("unknown");
  release();
  await pending;
  expect(f.occurrences()[0].executor_state).toBe("unknown");
  expect(f.attempts()).toHaveLength(0);
  await f.dispose();
});

it("recovers an interrupted executor send without resending", async () => {
  const f = setup(undefined, { start: false });
  await goLive(f);
  f.card("Example");
  setPauseMode(f.db, f.tracker.id, "on");
  f.db.prepare("UPDATE manager_attention SET executor_state='sending'").run();
  f.start();
  expect(f.occurrences()[0].executor_state).toBe("unknown");
  expect(Date.parse(f.occurrences()[0].eligible_at) - Date.now()).toBeGreaterThan(590_000);
  await f.dispose();
});

it("retires pending occurrences when attention leaves live mode", async () => {
  const f = setup();
  await goLive(f);
  f.card("Example");
  setPauseMode(f.db, f.tracker.id, "on");
  expect(f.occurrences()[0].executor_state).toBe("pending");
  await f.setMode("off");
  expect(f.occurrences()).toHaveLength(0);
  expect(f.occurrences(true)[0].retired_reason).toBe("mode off");
  await f.dispose();
});

/** An attempt an older version left for the card's first occurrence, in the given outcome. */
function leftAttempt(f: ReturnType<typeof setup>, occurrenceId: string, outcome: "claimed" | "sending" | "unknown") {
  const attempt = `a_${outcome}`;
  const rev = (f.db.prepare("UPDATE attention_rev SET rev = rev + 1 WHERE tracker_id=? RETURNING rev").get(f.tracker.id) as { rev: number }).rev;
  f.db.prepare("INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, outcome, rev) VALUES (?, ?, 'stale-status', 1, ?, 'thr_manager', 'manager', ?, ?, ?)").run(attempt, f.tracker.id, `b_${outcome}`, new Date().toISOString(), outcome, rev);
  f.db.prepare("INSERT INTO attention_attempt_items(attempt_id, occurrence_id) VALUES (?, ?)").run(attempt, occurrenceId);
  return attempt;
}

it("releases the executor gate of an occurrence in an attempt the startup withdrew, and keeps an unknown attempt's gated", async () => {
  const f = setup(undefined, { start: false });
  await goLive(f);
  const [claimed, uncertain] = [f.card("Claimed"), f.card("Uncertain")];
  const occurrenceOf = (taskId: string) => f.occurrences().find(o => o.task_id === taskId && o.signal === "no_active_thread");
  leftAttempt(f, occurrenceOf(claimed.id).id, "claimed");
  leftAttempt(f, occurrenceOf(uncertain.id).id, "unknown");
  f.start(); // the startup withdraws the claimed attempt's item
  expect(f.db.prepare("SELECT state, reason FROM attention_withdrawals").all()).toEqual([{ state: "done", reason: "only a PR closed without merging reaches the manager" }]);
  setPauseMode(f.db, f.tracker.id, "on");
  expect(occurrenceOf(claimed.id).executor_state).toBe("pending");
  expect(occurrenceOf(uncertain.id).executor_state).toBeNull();
  // Once the uncertain attempt is withdrawn too, the occurrence is eligible at the next transition.
  f.db.prepare("INSERT INTO attention_withdrawals VALUES (?,?,'done',?,'resolved')").run("a_unknown", occurrenceOf(uncertain.id).id, new Date().toISOString());
  setPauseMode(f.db, f.tracker.id, "off");
  setPauseMode(f.db, f.tracker.id, "on");
  expect(occurrenceOf(uncertain.id).executor_state).toBe("pending");
  await f.dispose();
});
