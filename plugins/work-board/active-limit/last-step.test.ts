import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { returnQueue } from "../pause/returners";
import { startManualPause } from "../pause/store";
import { LEAD_A, LEAD_B, MANAGER, autoFixture, resetAuto, restoreAuto, type AutoFixture } from "../queue/auto-fixture";
import { resetReminderMemory } from "../queue/idle-reminder";
import { fixtures } from "../schedule/fixture";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { lastStepFacts } from "./last-step";
import { listAudit } from "./store";

const MINUTE = 60_000, HOLDER = "thr_holder", CHECKER = "thr_checker";
const HEAD = "abc1234".padEnd(40, "0"), MERGE = "def5678".padEnd(40, "0");
const FACT = "approved abc1234, release def5678";

beforeEach(() => { resetAuto(); resetReminderMemory(); vi.useFakeTimers({ toFake: ["Date"] }); });
afterEach(async () => {
  vi.useRealTimers();
  restoreAuto();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

type F = AutoFixture;
type Card = ReturnType<F["card"]>;
type Evidence = NonNullable<Parameters<F["store"]["tasks"]["createComment"]>[0]["evidence"]>;

/** Every record gets a later time than the one before it. */
const tick = () => vi.setSystemTime(Date.now() + MINUTE);
const now = () => new Date().toISOString();
const active = (f: F, title: string, thread: string) => { f.hosts.set(thread, { parent: null }); return f.active(title, thread); };
function record(f: F, task: Card, evidence: Evidence) {
  tick();
  f.store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Agent", body: "Record", evidence });
}
const review = (f: F, task: Card, verdict: "approve" | "changes" = "approve") => record(f, task, { kind: "review", head: HEAD, verdict, thread: "thr_reviewer" });
const deploy = (f: F, task: Card) => record(f, task, { kind: "deploy", merge: MERGE, run: "release 1", env: "production" });
const merge = (f: F, task: Card, part: string, pr = 1) => record(f, task, { kind: "merge", pr, head: HEAD, merge: MERGE, part });
const released = (f: F, task: Card) => { review(f, task); deploy(f, task); };
function watch(f: F, task: Card, state = "passed", stopped: string | null = null) {
  tick();
  f.db.prepare("INSERT INTO commit_watches(id, task_id, project_id, repository, sha, registered_at, state, stopped, detail) VALUES (?,?,?,'example/repo',?,?,?,?,'{}')")
    .run(`watch_${task.id}`, task.id, f.tracker.id, MERGE, now(), state, stopped);
}
function link(f: F, task: Card, number: number, state: string | null, extra: Record<string, unknown> = {}) {
  tick();
  const identity = `github:github.com:example/repo#${number}`;
  f.db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?,?,?)").run(task.id, identity, JSON.stringify({
    taskId: task.id, repository: "example/repo", number, url: `https://github.com/example/repo/pull/${number}`, source: "manual",
    role: "delivers", part: null, confirmed: true, excluded: false, remoteId: null, createdAt: now(), updatedAt: now(), ...extra,
  }));
  if (state) f.db.prepare("INSERT INTO git_pr_snapshots(project_id, identity, payload) VALUES (?,?,?)").run(f.tracker.id, identity, JSON.stringify({ state }));
}
const qa = (f: F, task: Card, thread = CHECKER) => record(f, task, { kind: "qa", head: HEAD, verdict: "pass", thread });
function session(f: F, task: Card, thread = CHECKER) {
  tick();
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: thread, presetName: "Existing thread", title: "Another session", liveStatus: "idle", linkOrigin: "manual" });
}
function reopen(f: F, task: Card) {
  tick();
  f.store.tasks.updateTask(task.id, { status: "done" });
  tick();
  f.store.tasks.updateTask(task.id, { status: "in_progress" });
}
function defect(f: F, task: Card) {
  tick();
  const report = f.store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Agent", body: "Plan defect" });
  f.db.prepare("INSERT INTO task_triage(task_id, route, reason, by_thread_id, at, defect_comment_id) VALUES (?,'planning','plan defect',?,?,?)").run(task.id, LEAD_A, now(), report.id);
}
function approvePlan(f: F, task: Card) {
  tick();
  f.db.prepare("INSERT INTO task_plans(task_id, version, body, state, updated_at, author_kind, author_name, approved_version, approved_at) VALUES (?,1,'Plan','approved',?,'agent','Agent',1,?)").run(task.id, now(), now());
}

/** What the rule says about one card after `records`. */
function factAfter(records: (f: F, task: Card) => void) {
  const f = autoFixture();
  const task = active(f, "Card", LEAD_A);
  records(f, task);
  return lastStepFacts(f.db, f.tracker.id).get(task.id);
}

describe("the facts of a last step", () => {
  it.each<[string, (f: F, task: Card) => void]>([
    ["a deployment recorded after the approval", released],
    ["a passed commit watch registered after the approval", (f, task) => { review(f, task); watch(f, task); }],
    ["a session attached after the release", (f, task) => { released(f, task); session(f, task); }],
    ["a session that recorded its check between approval and release", (f, task) => { review(f, task); session(f, task); qa(f, task); deploy(f, task); }],
    ["a later deployment, after a session that joined past the first", (f, task) => { released(f, task); session(f, task); deploy(f, task); }],
    ["every declared part merged", (f, task) => { merge(f, task, "1/2"); merge(f, task, "2/2", 2); released(f, task); }],
    ["a part declared on a merged delivering link", (f, task) => { merge(f, task, "1/2"); link(f, task, 2, "merged", { part: "2/2" }); released(f, task); }],
    ["an open PR the card excluded", (f, task) => { link(f, task, 1, "open", { excluded: true }); released(f, task); }],
    ["a reopened card approved and released again", (f, task) => { released(f, task); reopen(f, task); released(f, task); }],
  ])("is one with %s", (_name, records) => {
    expect(factAfter(records)).toBe(FACT);
  });

  it.each<[string, (f: F, task: Card) => void]>([
    ["no records", () => undefined],
    ["merged PRs without a release", (f, task) => { link(f, task, 1, "merged"); merge(f, task, "1/1"); review(f, task); }],
    ["one of two declared parts merged, with one linked PR", (f, task) => { link(f, task, 1, "merged"); merge(f, task, "1/2"); released(f, task); }],
    ["a delivering PR still open", (f, task) => { link(f, task, 1, "open"); released(f, task); }],
    ["a related PR still a draft", (f, task) => { link(f, task, 1, "draft", { role: "related" }); released(f, task); }],
    ["a delivering PR closed unmerged", (f, task) => { link(f, task, 1, "closed"); released(f, task); }],
    ["a delivering PR never read", (f, task) => { link(f, task, 1, null); released(f, task); }],
    ["a later review asking for changes", (f, task) => { released(f, task); review(f, task, "changes"); }],
    ["a release recorded before the approval", (f, task) => { deploy(f, task); review(f, task); }],
    ["an unchecked watch", (f, task) => { review(f, task); watch(f, task, "unchecked"); }],
    ["a failed watch", (f, task) => { review(f, task); watch(f, task, "failed"); }],
    ["a stopped watch", (f, task) => { review(f, task); watch(f, task, "passed", "expired"); }],
    ["a reopened card with its old release", (f, task) => { released(f, task); reopen(f, task); }],
    ["an old deployment recorded only after the reopening", (f, task) => { review(f, task); reopen(f, task); deploy(f, task); }],
    ["a plan defect reported after the release", (f, task) => { released(f, task); defect(f, task); }],
    ["a plan approved after the review", (f, task) => { released(f, task); approvePlan(f, task); }],
    ["a session attached between approval and release", (f, task) => { review(f, task); session(f, task); deploy(f, task); }],
    ["a session that recorded its check only after the release", (f, task) => { review(f, task); session(f, task); deploy(f, task); qa(f, task); }],
    ["a session beside another one's check", (f, task) => { review(f, task); session(f, task); session(f, task, "thr_next"); qa(f, task); deploy(f, task); }],
  ])("is none with %s", (_name, records) => {
    expect(factAfter(records)).toBeUndefined();
  });
});

describe("a freed slot and the last step", () => {
  /** Limit 1, one holder, and two paused cards in an ordinary status; the released one asks to come back second. */
  async function waiting(change: (f: F) => Promise<void> = async () => undefined) {
    const f = autoFixture();
    const holder = active(f, "Holder", HOLDER), started = active(f, "Started", LEAD_A), last = active(f, "Released", LEAD_B);
    session(f, last);
    f.db.prepare("UPDATE task_threads SET role='review' WHERE thread_id=?").run(CHECKER);
    released(f, last);
    await change(f);
    for (const card of [started, last]) startManualPause(f.db, card.id, "waits for a release", 120 * MINUTE, MANAGER);
    f.limit(1);
    for (const card of [started, last]) { tick(); await f.call("resumeTask", { taskId: card.id, actor: "owner" }); }
    return { f, holder, started, last };
  }
  async function expectFirst({ f, holder, started, last }: Awaited<ReturnType<typeof waiting>>) {
    const key = (card: Card) => f.store.tasks.getTask(card.id)!.key;
    const paused = (card: Card) => f.db.prepare("SELECT 1 FROM task_pauses WHERE task_id=?").get(card.id) !== undefined;
    expect(returnQueue(f.db, f.tracker.id).waiting.map((card) => card.key)).toEqual([key(last), key(started)]);
    f.store.tasks.updateTask(holder.id, { status: "done" });
    await f.dispatch();
    await vi.waitFor(() => expect(paused(last)).toBe(false));
    expect(paused(started)).toBe(true);
    const causes = listAudit(f.db, f.tracker.id, 100).filter((row) => row.taskKey === key(last) && (row.outcome === "admitted" || row.outcome === "resumed")).map((row) => row.cause);
    expect(causes).toEqual([expect.stringMatching(new RegExp(`^Last step: .* \\[${FACT}\\]$`))]);
  }

  /** A session joins between the approval and the release, records `check` if any, and every role is then renamed or removed. */
  it.each([["other-role"], [null]])("is read the same from a session's records with its role turned into %s", (role) => {
    const after = (check: boolean) => factAfter((f, task) => {
      review(f, task);
      session(f, task);
      if (check) qa(f, task);
      deploy(f, task);
      f.db.prepare("UPDATE task_threads SET role=?, historical_lead=0").run(role);
    });
    expect(after(true)).toBe(FACT);
    expect(after(false)).toBeUndefined();
  });

  it("goes to the released card ahead of an older started one, naming the rule and the fact", async () => {
    await expectFirst(await waiting());
  });

  it("does the same after the statuses, a session role and the report types are renamed or removed", async () => {
    const scene = await waiting(async (f) => {
      const statuses = DEFAULT_TASK_STATUSES.filter((status) => status.id !== "in_review" && status.id !== "in_testing")
        .map((status) => ({ ...status, name: `${status.name} renamed` }));
      await f.call("updateProject", { projectId: f.tracker.id, statuses, workflowPolicy: { reviewStatus: null, testingStatus: null, earlyStatuses: [] } });
      f.db.prepare("UPDATE task_threads SET role='other-role' WHERE thread_id=?").run(CHECKER);
      for (const kind of ["ready", "question", "blocker"]) await f.call("config.set", { projectId: f.tracker.id, key: `reportTypes.${kind}`, value: null });
      await f.call("config.set", { projectId: f.tracker.id, key: "reportWhen.handover", value: "Send when the work is handed over." });
      await f.call("config.set", { projectId: f.tracker.id, key: "reportTypes.handover", value: "lead" });
    });
    await expectFirst(scene);
    scene.f.db.prepare("UPDATE task_threads SET role=NULL, historical_lead=0").run();
    expect(lastStepFacts(scene.f.db, scene.f.tracker.id).get(scene.last.id)).toBe(FACT);
  });
});
