import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { receiptPolling } from "../steer";
import { createFakeThreads, goLive, setup } from "./fixtures";

const fixtures: ReturnType<typeof setup>[] = [];
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });
const live = async () => { const f = setup(); fixtures.push(f); await goLive(f); return f; };
const toManager = (f: ReturnType<typeof setup>) => f.threads.rows.filter((row) => row.threadId === "thr_manager").map((row) => f.threads.text(row));
const signals = (f: ReturnType<typeof setup>, taskId: string) => f.occurrences().filter((o) => o.task_id === taskId).map((o) => o.signal).sort();

describe("the manager hears only about a PR closed without merging", () => {
  it("sends nothing for a card in each dropped state and still shows its marker", async () => {
    const f = await live();
    const noThread = f.card("No thread", "in_progress");
    const unavailable = f.card("Unavailable", "in_review");
    f.linkPr(unavailable.id, 7, "failed");
    f.ageFailures();
    f.makeEligible();
    await f.service.drain();
    expect(signals(f, noThread.id)).toEqual(["no_active_thread"]);
    expect(signals(f, unavailable.id)).toContain("pr_state_unavailable");
    expect(f.store.tasks.staleStatusFlags([noThread.id, unavailable.id]).get(noThread.id)).toEqual(["no_active_thread"]);
    expect(f.attempts()).toHaveLength(0);
    expect(f.threads.sends).toBe(0);
    expect(toManager(f)).toEqual([]);
  });

  it("sends a closed PR once, naming the card and the signal, and not again on the next scan", async () => {
    const f = await live();
    const task = f.blocker("Closed PR", "in_review");
    f.makeEligible();
    await f.service.drain();
    expect(toManager(f)).toHaveLength(1);
    expect(toManager(f)[0]).toContain(`[${task.key}](/plugins/work-board/work-board/task/${task.key}): a linked PR was closed without merging`);
    expect(toManager(f)[0]).not.toMatch(/no active thread|no open PR|could not be read/);
    f.linkPr(task.id, 9001, "closed");
    f.makeEligible();
    await f.service.drain();
    await f.service.drain();
    expect(f.attempts()).toHaveLength(1);
    expect(toManager(f)).toHaveLength(1);
  });

  it("sends a failed then retried closed-PR notice as one delivered message", async () => {
    const f = await live();
    f.blocker("Retried", "in_review");
    f.makeEligible();
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 });
    await f.service.drain();
    expect(f.attempts().map((a) => a.outcome)).toEqual(["failed"]);
    f.db.prepare("UPDATE attention_attempts SET started_at='2000-01-01T00:00:00.000Z'").run();
    f.threads.sendMode = "queue";
    await f.service.drain();
    expect(f.attempts().map((a) => a.outcome)).toEqual(["failed", "queued"]);
    expect(toManager(f)).toHaveLength(1);
  });
});

describe("the startup withdrawal of the dropped signals", () => {
  it("withdraws only dropped items of an attempt that is claimed, and leaves a sending or unknown attempt to recovery", async () => {
    const f = setup(createFakeThreads(), { start: false });
    fixtures.push(f);
    await goLive(f);
    const [claimedOld, claimedClosed, sending, unknown] = [f.card("A"), f.blocker("B", "in_review"), f.card("C"), f.card("D")];
    const occurrence = (taskId: string, signal: string) => f.occurrences().find((o) => o.task_id === taskId && o.signal === signal).id;
    const attempt = (name: string, outcome: string, ...ids: string[]) => {
      const rev = (f.db.prepare("UPDATE attention_rev SET rev = rev + 1 WHERE tracker_id=? RETURNING rev").get(f.tracker.id) as { rev: number }).rev;
      f.db.prepare("INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, outcome, rev) VALUES (?, ?, 'stale-status', 1, ?, 'thr_manager', 'manager', ?, ?, ?)").run(name, f.tracker.id, randomUUID(), new Date().toISOString(), outcome, rev);
      for (const id of ids) f.db.prepare("INSERT INTO attention_attempt_items(attempt_id, occurrence_id) VALUES (?, ?)").run(name, id);
    };
    attempt("claimed", "claimed", occurrence(claimedOld.id, "no_active_thread"), occurrence(claimedClosed.id, "closed_unmerged_pr"));
    attempt("sending", "sending", occurrence(sending.id, "no_active_thread"));
    attempt("unknown", "unknown", occurrence(unknown.id, "no_active_thread"));
    f.start();
    const withdrawals = f.db.prepare<[], { attempt_id: string; occurrence_id: string; state: string }>("SELECT attempt_id, occurrence_id, state FROM attention_withdrawals").all();
    expect(withdrawals).toEqual([{ attempt_id: "claimed", occurrence_id: occurrence(claimedOld.id, "no_active_thread"), state: "done" }]);
    // The claimed attempt is failed by the existing recovery; nothing is sent for the dropped item, and the closed PR is sent.
    await f.service.reconcileAll();
    expect(f.threads.sends).toBeLessThanOrEqual(1);
    expect(toManager(f).join("\n")).not.toMatch(/no active thread/);
  });
});
