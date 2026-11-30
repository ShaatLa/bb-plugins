import { afterEach, describe, expect, it, vi } from "vitest";
import { endPauses, startManualPause } from "../pause/store";
import { goLive, setup } from "./fixtures";
import { scanTracker, touchAttention } from "./ledger";
import { PR_READ_GRACE_MS } from "./observe";

const fixtures: ReturnType<typeof setup>[] = [];
const make = async () => {
  const f = setup();
  fixtures.push(f);
  await goLive(f);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now());
  return f;
};
afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type Fixture = Awaited<ReturnType<typeof make>>;
const MIN = 60_000;
const tick = (f: Fixture, ms: number) => { vi.setSystemTime(Date.now() + ms); scanTracker(f.db, f.tracker.id); };
const flags = (f: Fixture, taskId: string, all = true) => f.occurrences(all).filter((o) => o.task_id === taskId && o.signal === "pr_state_unavailable");
const episode = (f: Fixture, taskId: string) => f.db.prepare("SELECT * FROM pr_read_episodes WHERE task_id=?").get(taskId) as { started_at: string; flagged_at: string | null } | undefined;
const review = (f: Fixture) => f.card("Review", "in_review");

describe("a PR read failure is flagged once per episode", () => {
  it("raises nothing during the grace for a first-ever failed read, and one flag after it", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "failed");
    expect(episode(f, task.id)).toBeDefined();
    tick(f, PR_READ_GRACE_MS - MIN);
    expect(flags(f, task.id)).toHaveLength(0);
    tick(f, 2 * MIN);
    expect(flags(f, task.id, false)).toHaveLength(1);
    expect(episode(f, task.id)?.flagged_at).not.toBeNull();
  });

  it("neither flags nor starts an episode for an unread PR, then allows the full grace from its first recorded failure", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "missing");
    f.db.prepare("INSERT INTO git_pr_snapshots(project_id, identity, last_attempt_at) VALUES (?, 'owner/repo#2', ?)").run(f.tracker.id, Date.now());
    f.db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?, 'owner/repo#2', ?)").run(task.id, JSON.stringify({ taskId: task.id }));
    tick(f, 3 * PR_READ_GRACE_MS);
    expect(flags(f, task.id)).toHaveLength(0);
    expect(episode(f, task.id)).toBeUndefined();
    f.linkPr(task.id, 1, "failed");
    tick(f, PR_READ_GRACE_MS - MIN);
    expect(flags(f, task.id)).toHaveLength(0);
    tick(f, 2 * MIN);
    expect(flags(f, task.id)).toHaveLength(1);
  });

  it("keeps an unread PR from ever being a failure when it is then read", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "missing");
    tick(f, 3 * PR_READ_GRACE_MS);
    f.linkPr(task.id, 1, "open");
    tick(f, 3 * PR_READ_GRACE_MS);
    expect(flags(f, task.id)).toHaveLength(0);
    expect(episode(f, task.id)).toBeUndefined();
  });

  it("raises nothing when the read recovers inside the grace", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "failed");
    tick(f, 5 * MIN);
    f.linkPr(task.id, 1, "open");
    tick(f, 3 * PR_READ_GRACE_MS);
    expect(flags(f, task.id)).toHaveLength(0);
    expect(episode(f, task.id)).toBeUndefined();
  });

  it("does not raise a second flag when a pause is ended by a turn start and the card recomputes", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "failed");
    tick(f, PR_READ_GRACE_MS + MIN);
    expect(flags(f, task.id, false)).toHaveLength(1);
    startManualPause(f.db, task.id, "Waiting", 60 * MIN, "thr_example");
    scanTracker(f.db, f.tracker.id);
    expect(flags(f, task.id, false)).toHaveLength(0);
    endPauses(f.db, task.id, "turn_started", "thr_example");
    tick(f, MIN);
    tick(f, MIN);
    expect(flags(f, task.id)).toHaveLength(1);
    expect(flags(f, task.id, false)).toHaveLength(0);
  });

  it("keeps staggered failures of several PRs one episode and starts a new one after all recover", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "failed");
    tick(f, PR_READ_GRACE_MS + MIN);
    const started = episode(f, task.id)!.started_at;
    f.linkPr(task.id, 2, "failed");
    tick(f, 5 * MIN);
    expect(episode(f, task.id)!.started_at).toBe(started);
    expect(flags(f, task.id)).toHaveLength(1);
    f.linkPr(task.id, 1, "open");
    expect(episode(f, task.id)).toBeDefined();
    f.linkPr(task.id, 2, "open");
    expect(episode(f, task.id)).toBeUndefined();
    tick(f, PR_READ_GRACE_MS);
    f.linkPr(task.id, 1, "failed");
    f.linkPr(task.id, 2, "missing");
    tick(f, PR_READ_GRACE_MS + MIN);
    expect(flags(f, task.id)).toHaveLength(2);
  });

  it("ends the episode when the only failed PR is unlinked and starts a new one when it is linked again", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "failed");
    const first = episode(f, task.id)!.started_at;
    tick(f, 10 * MIN);
    const set = (excluded: boolean) => { f.db.prepare("UPDATE task_pr_links SET payload=? WHERE task_id=?").run(JSON.stringify({ taskId: task.id, excluded }), task.id); touchAttention(f.db, [task.id]); };
    set(true);
    expect(episode(f, task.id)).toBeUndefined();
    set(false);
    expect(episode(f, task.id)!.started_at).not.toBe(first);
    tick(f, PR_READ_GRACE_MS - MIN);
    expect(flags(f, task.id)).toHaveLength(0);
    tick(f, 2 * MIN);
    expect(flags(f, task.id)).toHaveLength(1);
  });

  it("keeps one open flag across recomputes, does not replace it after a scope round trip, and flags a new episode normally", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "failed");
    tick(f, PR_READ_GRACE_MS + MIN);
    const [first] = flags(f, task.id, false);
    tick(f, MIN);
    tick(f, MIN);
    expect(flags(f, task.id, false).map((o) => o.id)).toEqual([first.id]);
    f.store.tasks.updateTask(task.id, { status: "todo" });
    expect(flags(f, task.id, false)).toHaveLength(0);
    f.store.tasks.updateTask(task.id, { status: "in_review" });
    tick(f, MIN);
    expect(flags(f, task.id)).toHaveLength(1);
    f.linkPr(task.id, 1, "open");
    f.linkPr(task.id, 1, "failed");
    tick(f, PR_READ_GRACE_MS + MIN);
    expect(flags(f, task.id, false)).toHaveLength(1);
    expect(flags(f, task.id)).toHaveLength(2);
  });

  it("starts an episode at the first recompute for a failed row stored before the table existed", async () => {
    const f = await make();
    const task = review(f);
    f.linkPr(task.id, 1, "failed");
    f.db.prepare("DELETE FROM pr_read_episodes").run();
    scanTracker(f.db, f.tracker.id);
    expect(episode(f, task.id)).toBeDefined();
  });
});
