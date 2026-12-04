import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { backfillApprovalComments, initializeTasksSchema, MIGRATIONS } from "../db/schema";
import { createGitSyncStore } from "../git-sync/store";
import { prIdentity, prLinkSchema, prSnapshotSchema } from "../shared/git-sync";
import { declarePrContributor, recordedPrAuthors } from "./authors";
import { PR_CONTRIBUTOR_TOOL, registerPrContributorTool } from "./contributor-tool";
import plugin from "../server";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.dispose())); });

const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const MOVER = "thr_mover";

function fixture(repositories = ["owner/repo"]) {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  const db = host.bb.storage.database();
  const project = store.tasks.createProject({ name: "Gate", prefix: "EXA", color: "blue" });
  store.tasks.updateProject(project.id, { doneRequiresReview: "on" });
  db.prepare("INSERT INTO git_sync_projects(project_id, payload) VALUES (?, ?)").run(project.id, JSON.stringify({ repositories }));
  const task = store.tasks.createTask({ projectId: project.id, title: "Card", status: "in_progress" });
  const now = new Date().toISOString();
  const addLink = (number: number, over: Record<string, unknown> = {}, repository = "owner/repo") => {
    const link = { taskId: task.id, provider: "github", host: "github.com", repository, number, url: `https://github.com/${repository}/pull/${number}`, remoteId: null,
      role: "delivers", part: null, source: "manual", confirmed: true, excluded: false, createdAt: now, updatedAt: now, ...over };
    db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?, ?, ?)").run(task.id, prIdentity(link as never), JSON.stringify(link));
    return prIdentity(link as never);
  };
  const addSnapshot = (number: number, over: Record<string, unknown> = {}, repository = "owner/repo") => {
    const snapshot = prSnapshotSchema.parse({ repository, number, remoteId: `PR_${number}`, url: `https://github.com/${repository}/pull/${number}`, title: "Work",
      state: "merged", headSha: H1, mergeSha: H2, mergedAt: now, baseBranch: "main", updatedAt: now, observedAt: now, checks: [], requirementsKnown: false,
      ci: "no_checks", mergeState: "CLEAN", mergeable: true, review: null, unresolvedThreads: null, coverage: [], ...over });
    db.prepare("INSERT OR REPLACE INTO git_pr_snapshots(project_id, identity, payload, last_attempt_at) VALUES (?, ?, ?, 0)").run(project.id, prIdentity(snapshot), JSON.stringify(snapshot));
  };
  const comment = (evidence: Record<string, unknown>) => store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Reviewer", body: "Reviewed", evidence: evidence as never });
  /** Recorded by the reviewer itself unless `extra` says otherwise (`{ recordedByThread: "thr_x" }`, `null` as the panel writes it, `{}` as an older record). */
  const approve = (number: number | undefined, head: string, thread: string, verdict = "approve", extra: Record<string, unknown> = { recordedByThread: thread }) =>
    comment({ kind: "review", ...(number ? { pr: number } : {}), head, verdict, thread, ...extra });
  const merge = (number: number, head = H1) => comment({ kind: "merge", pr: number, head, merge: H2 });
  const gate = (mover: string | null = MOVER) =>
    store.tasks.reviewGate(store.tasks.getTask(task.id)!, "done", undefined, undefined, { mover })!;
  const decisions = () => db.prepare<[], { path: string; result: string; detail: string }>("SELECT path, result, detail FROM review_gate_decisions ORDER BY id").all();
  return { ...host, store, db, project, task, addLink, addSnapshot, comment, approve, merge, gate, decisions };
}

describe("Done gate: card without a delivered PR (path B)", () => {
  it("refuses the transit alone and names the missing evidence", () => {
    const f = fixture();
    f.store.tasks.updateTask(f.task.id, { status: "in_review", statusLog: { by: "test" } });
    f.store.tasks.updateTask(f.task.id, { status: "done", statusLog: { by: "test" } });
    f.store.tasks.updateTask(f.task.id, { status: "in_review", statusLog: { by: "test" } });
    const result = f.gate();
    expect(result.decision.path).toBe("B");
    expect(result.refusal).toContain("no approving review from a thread other than you since the card last entered In Progress");
    expect(result.refusal).not.toContain("--status");
  });

  it("needs an approval from another thread after the last In Progress", () => {
    const f = fixture();
    f.approve(undefined, H1, "thr_reviewer");
    f.store.tasks.updateTask(f.task.id, { status: "todo", statusLog: { by: "test" } });
    f.store.tasks.updateTask(f.task.id, { status: "in_progress", statusLog: { by: "test" } });
    expect(f.gate().refusal).toContain("no approving review");
    f.approve(undefined, H1, MOVER);
    expect(f.gate().refusal).toContain("no approving review");
    f.approve(undefined, H1, "thr_reviewer");
    const passed = f.gate();
    expect(passed.refusal).toBeNull();
    expect(passed.clause).toBe("review: approve by thr_reviewer");
    expect(passed.decision.detail).toMatchObject({ lastInProgress: { id: expect.any(Number) }, approval: { thread: "thr_reviewer" } });
  });

  it("orders by review-log id alone: a same-millisecond approval qualifies, an earlier one does not", () => {
    const f = fixture();
    f.approve(undefined, H1, "thr_reviewer"); // before the card re-enters In Progress
    f.store.tasks.updateTask(f.task.id, { status: "todo", statusLog: { by: "test" } });
    f.store.tasks.updateTask(f.task.id, { status: "in_progress", statusLog: { by: "test" } });
    expect(f.gate().refusal).toContain("no approving review from a thread other than you");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const last = f.db.prepare<[], { at: string }>("SELECT at FROM task_review_log WHERE status='in_progress' ORDER BY id DESC LIMIT 1").get()!.at;
      vi.setSystemTime(new Date(last)); // the approval's createdAt equals the status row's at
      f.approve(undefined, H1, "thr_reviewer");
    } finally { vi.useRealTimers(); }
    expect(f.gate().refusal).toBeNull();
    f.db.prepare("UPDATE task_review_log SET at=NULL WHERE kind='status'").run();
    expect(f.gate().refusal).toBeNull(); // rows without `at` are ordered by id too
  });

  it("counts a backfilled independent approval, not a self-approval or an unmatched row", () => {
    const f = fixture();
    const first = f.approve(undefined, H1, MOVER);
    const second = f.approve(undefined, H1, "thr_reviewer");
    f.db.prepare("UPDATE task_review_log SET comment_id=NULL, at=NULL WHERE kind='approval'").run();
    expect(f.gate().refusal).toBeTruthy();
    backfillApprovalComments(f.db);
    expect(f.db.prepare("SELECT comment_id FROM task_review_log WHERE kind='approval' ORDER BY id").all()).toEqual([{ comment_id: first.id }, { comment_id: second.id }]);
    expect(f.gate().refusal).toBeNull();
    f.db.prepare("UPDATE task_review_log SET comment_id=NULL WHERE kind='approval'").run();
    f.db.prepare("DELETE FROM task_review_log WHERE kind='approval' AND id=(SELECT max(id) FROM task_review_log WHERE kind='approval')").run();
    backfillApprovalComments(f.db); // counts differ: nothing is paired
    expect(f.gate().refusal).toBeTruthy();
  });

  it("logs a QA pass as an approval", () => {
    const f = fixture();
    f.comment({ kind: "qa", head: H1, verdict: "pass", thread: "thr_qa", recordedByThread: "thr_qa" });
    expect(f.gate().refusal).toBeNull();
  });
});

describe("Done gate: card that delivers PRs (path A)", () => {
  it("passes on an approval at the merged head even when it predates the last In Progress", () => {
    const f = fixture();
    f.addLink(12);
    f.addSnapshot(12);
    f.approve(12, H1, "thr_reviewer");
    f.store.tasks.updateTask(f.task.id, { status: "todo", statusLog: { by: "test" } });
    f.store.tasks.updateTask(f.task.id, { status: "in_progress", statusLog: { by: "test" } });
    const result = f.gate();
    expect(result.refusal).toBeNull();
    expect(result.clause).toBe("review: #12 approve@1111111 by thr_reviewer (no author known)");
    expect(result.decision.detail).toMatchObject({ prs: [{ headSource: "merged_snapshot", gateHead: H1, snapshotHead: H1, authorsKnown: 0, snapshot: { state: "merged", stale: false } }] });
  });

  it("refuses an approval at another head, by the mover, or by a recorded author", () => {
    const f = fixture();
    const identity = f.addLink(12);
    f.addSnapshot(12);
    f.approve(12, H2, "thr_reviewer");
    expect(f.gate().refusal).toContain("owner/repo#12 (head 1111111): no approval at this head from a thread other than you or the PR's authors");
    f.approve(12, H1, MOVER);
    expect(f.gate().refusal).toContain(`approved only by you (${MOVER})`);
    f.approve(12, H1, "thr_author");
    declarePrContributor(f.db, f.project.id, identity, "thr_author");
    expect(f.gate().refusal).toContain("approved only by an author thread");
    expect(f.gate().refusal).toContain(`--kind review --pr 12 --head ${H1} --verdict approve --thread <its own id>`);
  });

  it("names the PR that lacks an approval when two are delivered", () => {
    const f = fixture();
    f.addLink(12); f.addLink(13);
    f.addSnapshot(12); f.addSnapshot(13, { headSha: H2 });
    f.approve(12, H1, "thr_reviewer");
    const refusal = f.gate().refusal!;
    expect(refusal).toContain("owner/repo#13 (head 2222222)");
    expect(refusal).not.toContain("owner/repo#12 (head");
  });

  it("fails closed without a current snapshot, and trusts a merged one however old", () => {
    const f = fixture();
    f.addLink(12);
    f.approve(12, H1, "thr_reviewer");
    expect(f.gate().refusal).toContain("PR state for owner/repo#12 is unknown or stale; run bb work-board sync --project EXA and retry");
    const old = new Date(Date.now() - 3_600_000).toISOString();
    f.addSnapshot(12, { state: "open", observedAt: old });
    expect(f.gate().refusal).toContain("unknown or stale");
    f.addSnapshot(12, { state: "open" });
    expect(f.gate().decision.detail).toMatchObject({ prs: [{ headSource: "open_snapshot", snapshotHead: H1, gateHead: H1 }] });
    expect(f.gate().refusal).toBeNull();
    f.addSnapshot(12, { state: "merged", observedAt: old });
    expect(f.gate().refusal).toBeNull();
  });

  it("never lets a stale closed snapshot drop the link into the review-free path, while a current one does", () => {
    const f = fixture();
    f.addLink(12);
    f.approve(undefined, H1, "thr_reviewer"); // unrelated to the PR
    f.addSnapshot(12, { state: "closed", mergedAt: null, mergeSha: null, observedAt: new Date(Date.now() - 3_600_000).toISOString() });
    const stale = f.gate();
    expect(stale.decision.path).toBe("A");
    expect(stale.refusal).toContain("PR state for owner/repo#12 is unknown or stale");
    f.addSnapshot(12, { state: "closed", mergedAt: null, mergeSha: null });
    expect(f.gate().decision.path).toBe("B"); // closed without merge, seen now: nothing to deliver
    expect(f.gate().refusal).toBeNull();
  });

  it("gates a PR a merge record names, at once, from the record's head", () => {
    const f = fixture();
    f.addLink(12, { role: "related", source: "title", confirmed: false });
    f.merge(12, H1);
    expect(f.db.prepare("SELECT payload FROM task_pr_links").all().map((row) => JSON.parse((row as { payload: string }).payload))).toMatchObject([{ role: "delivers", confirmed: true }]);
    expect(f.store.tasks.listComments(f.task.id).some((comment) => comment.body === "owner/repo#12 confirmed as delivering: a merge was recorded on this card")).toBe(true);
    expect(f.gate().refusal).toContain("owner/repo#12 (head 1111111): no approval");
    f.addSnapshot(12, { state: "open", observedAt: new Date(Date.now() - 3_600_000).toISOString() });
    expect(f.gate().refusal).toContain("unknown or stale"); // a snapshot that is stale beats the record's head
    f.db.prepare("DELETE FROM git_pr_snapshots").run();
    f.db.prepare("DELETE FROM task_pr_links").run();
    expect(f.gate().refusal).toContain("owner/repo#12 (head 1111111): no approval");
    f.approve(12, H1, "thr_reviewer");
    expect(f.gate().decision.detail).toMatchObject({ prs: [{ headSource: "merge_evidence", snapshotHead: null, mergeCommentId: expect.any(String) }] });
    expect(f.gate().refusal).toBeNull();
  });

  it("resolves a merge record's repository only when there is exactly one", () => {
    const one = fixture();
    one.merge(12);
    expect(one.gate().refusal).toContain("owner/repo#12 (head 1111111)");
    const two = fixture(["owner/repo", "owner/other"]);
    two.merge(12);
    expect(two.gate().refusal).toContain("link it with bb work-board pr link EXA-1 <url> --role delivers");
    const none = fixture([]);
    none.merge(12);
    expect(none.gate().refusal).toContain("pr link EXA-1");
  });

  it("refuses two delivering links that share a number", () => {
    const f = fixture(["owner/repo", "owner/other"]);
    f.addLink(12); f.addLink(12, {}, "owner/other");
    f.addSnapshot(12); f.addSnapshot(12, {}, "owner/other");
    expect(f.gate().refusal).toContain("two linked PRs share #12; unlink one, or the owner can move the card");
  });

  it("does not touch a manual role, an excluded link or a number several links share", () => {
    const f = fixture(["owner/repo", "owner/other"]);
    f.addLink(1, { role: "design" });
    f.addLink(2, { excluded: true, confirmed: false, role: "related", source: "title" });
    f.addLink(3, { confirmed: false, role: "related", source: "title" });
    f.addLink(3, { confirmed: false, role: "related", source: "title" }, "owner/other");
    f.addLink(4, { confirmed: false, role: "related", source: "manual" });
    for (const number of [1, 2, 3, 4]) f.merge(number);
    const roles = f.db.prepare("SELECT payload FROM task_pr_links ORDER BY identity").all().map((row) => JSON.parse((row as { payload: string }).payload)).map((link) => [link.number, link.role, link.confirmed]);
    expect(roles).toContainEqual([1, "design", true]);
    expect(roles).toContainEqual([2, "related", false]);
    expect(roles).toContainEqual([4, "related", false]); // a manual link is never touched, confirmed or not
    expect(roles.filter((link) => link[0] === 3)).toEqual([[3, "related", false], [3, "related", false]]);
  });

  it("excludes a known author, and only the known ones (best effort)", () => {
    const f = fixture();
    const identity = f.addLink(12, { ownerThreadId: "thr_owner" });
    f.addSnapshot(12);
    f.approve(12, H1, "thr_owner");
    expect(f.gate().refusal).toContain("approved only by an author thread (thr_owner)"); // the link's explicit owner opened the PR
    declarePrContributor(f.db, f.project.id, identity, "thr_declared");
    f.approve(12, H1, "thr_declared");
    const both = f.gate();
    expect(both.refusal).toContain("approved only by an author thread (thr_owner, thr_declared)");
    expect(both.decision.detail).toMatchObject({ prs: [{ authorsKnown: 2, authors: expect.arrayContaining([{ thread: "thr_owner", source: "owner" }, { thread: "thr_declared", source: "declared" }]) }] });
    // A writer nobody recorded is unknown to the gate: its approval still qualifies. This is the documented limit.
    f.approve(12, H1, "thr_unrecorded");
    expect(f.gate().clause).toBe("review: #12 approve@1111111 by thr_unrecorded");
  });

  it("refuses when the author records cannot be read", () => {
    const f = fixture();
    f.addLink(12);
    f.addSnapshot(12);
    f.approve(12, H1, "thr_reviewer");
    expect(f.gate().refusal).toBeNull();
    f.db.exec("DROP TABLE pr_author_evidence");
    expect(f.gate().refusal).toContain("could not resolve the PR's author threads; retry, or the owner can move the card");
  });
});

describe("Done gate: an approval counts only when its reviewer recorded it", () => {
  const proxy = (thread: string, by = MOVER) => ({ recordedByThread: by, thread });
  const ASK = "thr_reader must record its own review";

  it("path A: a proxy record is refused with the reader and the recorder named; the reader's own record passes, even next to the proxy", () => {
    const f = fixture();
    f.addLink(12); f.addSnapshot(12);
    f.approve(12, H1, "thr_reader", "approve", { recordedByThread: MOVER });
    const refused = f.gate();
    const refusal = refused.refusal!;
    expect(refusal).toContain(`- owner/repo#12 (head 1111111): the approval for thr_reader was recorded by ${MOVER}; ${ASK}`);
    expect(refusal).toContain(`For #12: ask thr_reader to run, in its own session: bb work-board comment EXA-1 --kind review --pr 12 --head ${H1} --verdict approve --thread thr_reader --body "...".`);
    expect(refusal).toMatch(/\nOtherwise the owner can move the card\.$/);
    expect(refusal).not.toContain("project manager");
    expect(JSON.stringify(refused.decision.detail)).toContain('"recordedByThread":"thr_mover","selfRecorded":false');
    f.approve(12, H1, "thr_reader");
    const passed = f.gate();
    expect(passed.refusal).toBeNull();
    expect(JSON.stringify(passed.decision.detail)).toContain('"recordedByThread":"thr_reader","selfRecorded":true');
  });

  it("path B: the same three cases", () => {
    const f = fixture();
    f.approve(undefined, H1, "thr_reader", "approve", { recordedByThread: MOVER });
    const refusal = f.gate().refusal!;
    expect(refusal).toContain(`- the approval for thr_reader was recorded by ${MOVER}; ${ASK}`);
    expect(refusal).toContain(`Ask thr_reader to run, in its own session: bb work-board comment EXA-1 --kind review --head ${H1} --verdict approve --thread thr_reader --body "...".`);
    expect(refusal).not.toContain("--pr");
    f.approve(undefined, H1, "thr_reader");
    const passed = f.gate();
    expect(passed.refusal).toBeNull();
    expect(passed.decision.detail).toMatchObject({ approval: { thread: "thr_reader", selfRecorded: true }, approvals: [{ selfRecorded: false }, { selfRecorded: true }] });
  });

  it("a qa pass follows the same rule", () => {
    const f = fixture();
    f.comment({ kind: "qa", head: H1, verdict: "pass", thread: "thr_qa", recordedByThread: MOVER });
    expect(f.gate().refusal).toContain("the approval for thr_qa was recorded by thr_mover; thr_qa must record its own review");
    f.comment({ kind: "qa", head: H1, verdict: "pass", thread: "thr_qa", recordedByThread: "thr_qa" });
    expect(f.gate().refusal).toBeNull();
  });

  it("a record without a recorder, or with a null one, does not count but stays readable", () => {
    const f = fixture();
    f.approve(undefined, H1, "thr_old", "approve", {}); // an older record: no field at all
    f.approve(undefined, H1, "thr_panel", "approve", { recordedByThread: null }); // the panel writes null
    const refusal = f.gate().refusal!;
    expect(refusal).toContain("the approval for thr_old was recorded by an unknown thread; thr_old must record its own review");
    expect(refusal).toContain("the approval for thr_panel was recorded by an unknown thread; thr_panel must record its own review");
    const rows = f.db.prepare<[], { evidence: string }>("SELECT evidence FROM comments WHERE evidence IS NOT NULL ORDER BY rowid").all();
    expect(rows.map((row) => JSON.parse(row.evidence).thread)).toEqual(["thr_old", "thr_panel"]);
    expect(f.store.tasks.listComments(f.task.id).map((comment) => comment.evidence?.kind)).toEqual(["review", "review"]);
  });

  it("with no approval at all the refusal asks an independent reviewer and no longer says the manager can record it", () => {
    const f = fixture();
    f.addLink(12); f.addSnapshot(12);
    const refusal = f.gate().refusal!;
    expect(refusal).toContain("no approval at this head from a thread other than you or the PR's authors");
    expect(refusal).toContain("For #12: ask an independent reviewer thread (not you, not this PR's authors) to review head");
    expect(refusal).not.toContain("project manager");
    const b = fixture();
    expect(b.gate().refusal).toContain("Ask an independent reviewer thread (not you) to review the work");
  });

  it("a proxy approval naming the mover or a PR author cannot count, and no one is asked to record it", () => {
    const f = fixture();
    const identity = f.addLink(12); f.addSnapshot(12);
    f.approve(12, H1, MOVER, "approve", { recordedByThread: "thr_manager" });
    expect(f.gate().refusal).toContain(`the approval for ${MOVER} cannot count: ${MOVER} is you; ask an independent reviewer`);
    expect(f.gate().refusal).toContain("For #12: ask an independent reviewer thread");
    expect(f.gate().refusal).not.toContain("ask thr_mover to run");
    declarePrContributor(f.db, f.project.id, identity, "thr_author");
    f.approve(12, H1, "thr_author", "approve", { recordedByThread: MOVER });
    expect(f.gate().refusal).toContain("the approval for thr_author cannot count: thr_author is an author thread of this PR; ask an independent reviewer");
    const b = fixture();
    b.approve(undefined, H1, MOVER, "approve", { recordedByThread: "thr_manager" });
    expect(b.gate().refusal).toContain(`- the approval for ${MOVER} cannot count: ${MOVER} is you; ask an independent reviewer`);
    expect(b.gate().refusal).toContain("Ask an independent reviewer thread (not you)");
  });

  it("two PRs: one line and one remedy each; a self-recorded PR gets none", () => {
    const f = fixture();
    f.addLink(1); f.addLink(2);
    f.addSnapshot(1); f.addSnapshot(2, { headSha: H2 });
    f.approve(1, H1, "thr_reader", "approve", { recordedByThread: MOVER });
    const refusal = f.gate().refusal!;
    expect(refusal).toContain(`owner/repo#1 (head 1111111): the approval for thr_reader was recorded by ${MOVER}`);
    expect(refusal).toContain("owner/repo#2 (head 2222222): no approval at this head");
    expect(refusal).toContain("For #1: ask thr_reader to run");
    expect(refusal).toContain("For #2: ask an independent reviewer thread");
    expect(refusal.match(/^For #/gm)).toHaveLength(2);
    f.approve(1, H1, "thr_reader");
    const onlyTwo = f.gate().refusal!;
    expect(onlyTwo).not.toContain("owner/repo#1 (head");
    expect(onlyTwo).not.toContain("For #1");
    expect(onlyTwo).toContain("For #2: ask an independent reviewer thread");
  });

  it("the owner still moves a card whose only records are proxies", async () => {
    const f = fixture();
    f.approve(undefined, H1, "thr_reader", "approve", { recordedByThread: MOVER });
    expect(f.gate().refusal).toBeTruthy();
    await f.harness.callRpc("updateTask", { taskId: f.task.id, status: "done" }); // no agentThreadId: the owner's move
    expect(f.store.tasks.getTask(f.task.id)!.status).toBe("done");
  });
});

describe("Done gate through the API", () => {
  const move = (f: ReturnType<typeof fixture>, extra: Record<string, unknown> = {}) =>
    f.harness.callRpc("updateTask", { taskId: f.task.id, agentThreadId: MOVER, status: "done", ...extra });

  it("records every attempt, adds the review clause to the Done entry, and lets the owner move without one", async () => {
    const f = fixture();
    f.addLink(12);
    f.addSnapshot(12);
    await expect(move(f)).rejects.toThrow(/no approval at this head/);
    expect(f.decisions().map((row) => [row.path, row.result])).toEqual([["A", "refused"]]);
    f.approve(12, H1, "thr_reviewer");
    await move(f);
    expect(f.decisions().map((row) => row.result)).toEqual(["refused", "passed"]);
    expect(JSON.parse(f.decisions()[1]!.detail)).toMatchObject({
      links: [{ identity: prIdentity({ repository: "owner/repo", number: 12 }), role: "delivers", confirmed: true, excluded: false }],
      prs: [{ headSource: "merged_snapshot", gateHead: H1, qualifying: [expect.any(String)], approvals: [{ thread: "thr_reviewer", head: H1 }] }],
    });
    expect(f.store.tasks.listComments(f.task.id).map((comment) => comment.body)).toContainEqual(expect.stringMatching(/^Status changed to Done by .* \(review: #12 approve@1111111 by thr_reviewer \(no author known\)\)$/));
    const other = f.store.tasks.createTask({ projectId: f.project.id, title: "Owner card", status: "in_progress" });
    await f.harness.callRpc("updateTask", { taskId: other.id, status: "done" });
    expect(f.decisions()).toHaveLength(2);
  });

  it("ignores worktrees and environments: a reader sharing the PR's checkout counts, and an outage changes nothing", async () => {
    const f = fixture();
    f.addLink(12, { ownerThreadId: "thr_lead" });
    f.addSnapshot(12);
    f.approve(12, H1, "thr_reader");
    f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_reader", title: "Reader", presetName: "Default", liveStatus: "working" });
    const read = vi.fn(async () => { throw new Error("unavailable"); });
    f.harness.sdk.stub("threads.get", read);
    f.harness.sdk.stub("threads.list", read);
    f.harness.sdk.stub("plugins.callRpc", read);
    await move(f);
    expect(read).not.toHaveBeenCalled();
    expect(f.store.tasks.getTask(f.task.id)!.status).toBe("done");
  });
});

describe("PR link history", () => {
  it("writes a row for a new link, a role change, a confirmation, an exclusion and an unlink", () => {
    const f = fixture();
    const identity = f.addLink(12, { role: "related", confirmed: false });
    const update = (patch: Record<string, unknown>) => {
      const row = f.db.prepare<[string], { payload: string }>("SELECT payload FROM task_pr_links WHERE task_id=?").get(f.task.id)!;
      f.db.prepare("UPDATE task_pr_links SET payload=? WHERE task_id=?").run(JSON.stringify({ ...JSON.parse(row.payload), ...patch }), f.task.id);
    };
    update({ updatedAt: new Date().toISOString() }); // no relevant change: no row
    update({ role: "delivers" });
    update({ confirmed: true });
    update({ excluded: true });
    f.db.prepare("DELETE FROM task_pr_links").run();
    const rows = f.db.prepare("SELECT role, confirmed, excluded, deleted FROM pr_link_history WHERE identity=? ORDER BY id").all(identity);
    expect(rows).toEqual([
      { role: "related", confirmed: 0, excluded: 0, deleted: 0 },
      { role: "delivers", confirmed: 0, excluded: 0, deleted: 0 },
      { role: "delivers", confirmed: 1, excluded: 0, deleted: 0 },
      { role: "delivers", confirmed: 1, excluded: 1, deleted: 0 },
      { role: "delivers", confirmed: 1, excluded: 1, deleted: 1 },
    ]);
  });
});

describe("Done gate: the statuses the owner allows an agent's Done from", () => {
  const allow = (f: ReturnType<typeof fixture>, ids: string[]) => f.store.tasks.updateProject(f.project.id, { doneFromStatuses: ids });
  const move = (f: ReturnType<typeof fixture>) => f.harness.callRpc("updateTask", { taskId: f.task.id, agentThreadId: MOVER, status: "done" });

  it("an empty list is today's gate", () => {
    const f = fixture();
    const result = f.gate();
    expect(result.decision.path).toBe("B");
    expect(result.refusal).toContain("no approving review");
  });

  it("refuses a move from an unchosen status with the real names, before looking at any review", () => {
    const f = fixture();
    f.store.tasks.updateProject(f.project.id, { statuses: [{ id: "backlog", name: "Ideas" }, { id: "in_progress", name: "Doing" }, { id: "in_review", name: "Checking" }, { id: "in_testing", name: "QA" }, { id: "done", name: "Shipped" }, { id: "canceled", name: "Dropped" }], workflowPolicy: { doneStatus: "done", canceledStatus: "canceled", inProgressStatus: "in_progress", newCardStatus: "backlog" } as never });
    allow(f, ["in_review", "in_testing"]);
    f.approve(undefined, H1, "thr_reviewer");
    const result = f.gate();
    expect(result.refusal).toBe("EXA-1 cannot move to Shipped: this project allows an agent's Done only from Checking or QA, and the card is in Doing. Move it to one of them first; a recorded approving review or passing QA is still required. Otherwise the owner can move the card.");
    expect(result.decision).toMatchObject({ path: "S", result: "refused", detail: { from: "in_progress", allowed: ["in_review", "in_testing"] } });
  });

  it("from a chosen status the review is still required, and a recorded one passes", () => {
    const f = fixture();
    allow(f, ["in_review"]);
    f.store.tasks.updateTask(f.task.id, { status: "in_review", statusLog: { by: "test" } });
    expect(f.gate().refusal).toContain("no approving review");
    expect(f.gate().decision.path).toBe("B");
    f.approve(undefined, H1, "thr_reviewer");
    expect(f.gate().refusal).toBeNull();
  });

  it("a passing QA at the gate head of a delivered PR passes from a chosen status", () => {
    const f = fixture();
    allow(f, ["in_review"]);
    f.addLink(12);
    f.addSnapshot(12);
    f.store.tasks.updateTask(f.task.id, { status: "in_review", statusLog: { by: "test" } });
    expect(f.gate().refusal).toContain("no approval at this head");
    f.comment({ kind: "qa", pr: 12, head: H1, verdict: "pass", thread: "thr_qa", recordedByThread: "thr_qa" });
    expect(f.gate().refusal).toBeNull();
  });

  it("through the API: an agent is refused and recorded, the owner and Canceled are free", async () => {
    const f = fixture();
    allow(f, ["in_review"]);
    await expect(move(f)).rejects.toThrow(/allows an agent's Done only from In Review, and the card is in In Progress/);
    expect(f.decisions().map((row) => [row.path, row.result])).toEqual([["S", "refused"]]);
    expect(f.store.tasks.getTask(f.task.id)!.status).toBe("in_progress");
    await f.harness.callRpc("updateTask", { taskId: f.task.id, agentThreadId: MOVER, status: "canceled" });
    expect(f.store.tasks.getTask(f.task.id)!.status).toBe("canceled");
    const other = f.store.tasks.createTask({ projectId: f.project.id, title: "Owner card", status: "in_progress" });
    await f.harness.callRpc("updateTask", { taskId: other.id, status: "done" });
    expect(f.store.tasks.getTask(other.id)!.status).toBe("done");
  });

  it("a card moved in from another project arrives already in Done, so an agent's move is refused", async () => {
    const f = fixture();
    const shipped = { id: "shipped", name: "Shipped" };
    f.store.tasks.updateProject(f.project.id, { statuses: [...(f.store.tasks.getProject(f.project.id)!.statuses!), shipped] });
    const target = f.store.tasks.createProject({ name: "Target", prefix: "TGT", color: "red" });
    f.store.tasks.updateProject(target.id, { statuses: [...(target.statuses!), shipped], workflowPolicy: { ...f.store.tasks.getProject(target.id)!.workflowPolicy, doneStatus: "shipped" } as never, doneRequiresReview: "on" });
    f.store.tasks.updateProject(target.id, { doneFromStatuses: ["in_review"] });
    f.store.tasks.updateTask(f.task.id, { status: "shipped", statusLog: { by: "test" } });
    const input = { taskId: f.task.id, projectId: target.id, authorName: "Agent" };
    await expect(f.harness.callRpc("moveTaskToProject", { ...input, agentThreadId: MOVER })).rejects.toThrow(/a card moved in from another project arrives already in Shipped/);
    expect(f.decisions().map((row) => [row.path, row.result])).toEqual([["S", "refused"]]);
    await f.harness.callRpc("moveTaskToProject", input);
    expect(f.store.tasks.getTask(f.task.id)!.projectId).toBe(target.id);
  });
});

describe("Done gate: authors are positive evidence, not shared checkouts", () => {
  const LEAD = "thr_lead";
  const READERS = ["thr_reader_1", "thr_reader_2", "thr_reader_3"];
  /** The database as the previous release left it: checkout-only author marks, and none of the new evidence. */
  const legacy = (f: ReturnType<typeof fixture>, identity: string, threads: string[]) => {
    f.db.exec("DELETE FROM pr_author_evidence");
    f.db.prepare("DELETE FROM schema_version WHERE version = ?").run(MIGRATIONS.length - 12);
    for (const thread of threads) f.db.prepare("INSERT INTO pr_author_threads(project_id, identity, thread_id, first_seen_at) VALUES (?, ?, ?, '2026-12-01T00:00:00.000Z')").run(f.project.id, identity, thread);
    f.db.prepare("INSERT INTO review_gate_decisions(at, task_id, mover, path, result, detail) VALUES ('2026-12-01T00:00:00.000Z', ?, ?, 'A', 'refused', '{\"old\":true}')").run(f.task.id, MOVER);
  };
  const migrate = (f: ReturnType<typeof fixture>) => initializeTasksSchema(f.db);
  const save = (f: ReturnType<typeof fixture>, number: number, over: Record<string, unknown> = {}, taskId = f.task.id) => {
    const now = new Date().toISOString();
    return createGitSyncStore(f.db).saveLink(prLinkSchema.parse({ taskId, provider: "github", host: "github.com", repository: "owner/repo", number, url: `https://github.com/owner/repo/pull/${number}`,
      remoteId: null, role: "delivers", part: null, source: "manual", confirmed: true, excluded: false, createdAt: now, updatedAt: now, ...over }));
  };
  const rows = (f: ReturnType<typeof fixture>) => f.db.prepare("SELECT thread_id, source FROM pr_author_evidence ORDER BY thread_id, source").all();

  it("passes the three self-recorded readers of a legacy PR and still refuses its owner after the migration", () => {
    const f = fixture();
    const identity = f.addLink(12, { ownerThreadId: LEAD });
    f.addLink(13, { ownerThreadId: "thr_gone", excluded: true });
    f.addSnapshot(12);
    legacy(f, identity, [LEAD, ...READERS]);
    for (const reader of READERS) f.approve(12, H1, reader);
    migrate(f);
    expect(f.db.prepare("SELECT thread_id FROM pr_author_threads").all()).toEqual([]);
    expect(rows(f)).toEqual([{ thread_id: LEAD, source: "baseline" }]); // only a non-excluded link seeds the baseline
    expect(f.db.prepare("SELECT detail FROM review_gate_decisions").all()).toEqual([{ detail: '{"old":true}' }]); // history is not rewritten
    const passed = f.gate();
    expect(passed.refusal).toBeNull();
    expect(passed.decision.detail).toMatchObject({ prs: [{ authors: [{ thread: LEAD, source: "baseline" }], qualifying: expect.arrayContaining([expect.any(String)]) }] });
    f.db.prepare("DELETE FROM comments WHERE evidence IS NOT NULL").run();
    f.approve(12, H1, LEAD);
    expect(f.gate().refusal).toContain(`approved only by an author thread (${LEAD})`);
  });

  it("skips a malformed owner when it seeds the baseline", () => {
    const f = fixture();
    const identity = f.addLink(12, { ownerThreadId: "not-a-thread" });
    f.addLink(13, { ownerThreadId: "thr_ok" });
    legacy(f, identity, []);
    migrate(f);
    expect(f.db.prepare("SELECT identity, thread_id FROM pr_author_evidence").all()).toEqual([{ identity: prIdentity({ repository: "owner/repo", number: 13 }), thread_id: "thr_ok" }]);
    expect(() => f.db.prepare("INSERT INTO pr_author_evidence(project_id, identity, thread_id, source, at) VALUES (?, 'x', 'bad', 'baseline', 'now')").run(f.project.id)).toThrow();
  });

  it("claims the first explicit owner once: relink, unlink and relink, and handover add nothing durable", () => {
    const f = fixture();
    f.addSnapshot(12);
    save(f, 12, { ownerThreadId: "thr_first" });
    save(f, 12, { ownerThreadId: "thr_second" }); // a handover by relink
    save(f, 12, { ownerThreadId: "thr_second", excluded: true, confirmed: false, role: "related" }); // unlink
    save(f, 12, { ownerThreadId: "thr_third" }); // relink with another owner
    expect(rows(f)).toEqual([{ thread_id: "thr_first", source: "baseline" }]);
    f.approve(12, H1, "thr_first"); f.approve(12, H1, "thr_third");
    expect(f.gate().refusal).toContain("approved only by an author thread (thr_first, thr_third)"); // the baseline, and the routing owner for as long as it stands
    // The routing owner is read live: correcting it leaves no permanent evidence, but the first owner stays.
    save(f, 12, { ownerThreadId: "thr_first" });
    expect(f.gate().clause).toBe("review: #12 approve@1111111 by thr_third");
    expect(f.gate().decision.detail).toMatchObject({ prs: [{ authors: [{ thread: "thr_first", source: "baseline" }] }] });
    save(f, 12, { ownerThreadId: "thr_first", excluded: true, confirmed: false, role: "related" }); // an excluded link's owner no longer counts as current
    save(f, 12, { ownerThreadId: "thr_first" });
    expect(rows(f)).toEqual([{ thread_id: "thr_first", source: "baseline" }]);
  });

  it("a PR first linked without an owner takes the first owner that a later link names", () => {
    const f = fixture();
    save(f, 12);
    expect(rows(f)).toEqual([]);
    save(f, 12, { ownerThreadId: "thr_later" });
    save(f, 12, { ownerThreadId: "thr_after" });
    expect(rows(f)).toEqual([{ thread_id: "thr_later", source: "baseline" }]);
  });

  it("refuses a contributor labeled Reader, keeps the mover out, and knows no one without evidence", () => {
    const f = fixture();
    const identity = f.addLink(12);
    f.addSnapshot(12);
    f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_labeled", title: "Reader", presetName: "Default", liveStatus: "working" });
    f.approve(12, H1, "thr_labeled");
    expect(f.gate().clause).toBe("review: #12 approve@1111111 by thr_labeled (no author known)"); // missing provenance: the existing best-effort result
    declarePrContributor(f.db, f.project.id, identity, "thr_labeled"); // an ownerless PR still takes a self-declaration
    expect(f.gate().refusal).toContain("approved only by an author thread (thr_labeled)");
    f.approve(12, H1, MOVER);
    expect(f.gate().refusal).toContain(`approved only by an author thread (thr_labeled, ${MOVER})`); // the mover's own approval never counts
    expect(f.gate("thr_other").refusal).toBeNull(); // for any other mover it is an independent one
  });

  it("does not take a head other than the final one, or a proxied record, from a reader", () => {
    const f = fixture();
    f.addLink(12, { ownerThreadId: LEAD });
    f.addSnapshot(12);
    f.approve(12, H2, "thr_reader_1"); // stale head
    f.approve(12, H1, "thr_reader_2", "approve", { recordedByThread: LEAD }); // recorded by someone else
    expect(f.gate().refusal).toContain("owner/repo#12 (head 1111111)");
    expect(f.gate().refusal).toContain("thr_reader_2 must record its own review");
    f.approve(12, H1, "thr_reader_2");
    expect(f.gate().refusal).toBeNull();
  });

  it("keys authors by PR: another repository's PR with the same number, and a second delivery PR, are separate", () => {
    const f = fixture(["owner/repo", "owner/other"]);
    f.addLink(12, { ownerThreadId: LEAD }); f.addLink(13);
    f.addSnapshot(12); f.addSnapshot(13);
    f.approve(12, H1, LEAD); f.approve(13, H1, LEAD); // the owner of #12 is no author of #13
    const result = f.gate();
    expect(result.refusal).toContain(`owner/repo#12 (head 1111111): approved only by an author thread (${LEAD})`);
    expect(result.refusal).not.toContain("owner/repo#13");
    declarePrContributor(f.db, f.project.id, prIdentity({ repository: "owner/other", number: 12 }), "thr_reader"); // not this PR
    f.approve(12, H1, "thr_reader");
    expect(f.gate().refusal).toBeNull();
  });

  it("an unreadable author record refuses through the API with a retryable message", async () => {
    const f = fixture();
    f.addLink(12); f.addSnapshot(12); f.approve(12, H1, "thr_reader");
    f.db.exec("DROP TABLE pr_author_evidence");
    await expect(f.harness.callRpc("updateTask", { taskId: f.task.id, agentThreadId: MOVER, status: "done" })).rejects.toThrow(/could not resolve the PR's author threads; retry/);
    expect(f.store.tasks.getTask(f.task.id)!.status).toBe("in_progress");
  });

  it("carries the durable evidence of the PRs a moved card family links, and nothing else", () => {
    const f = fixture();
    const destination = f.store.tasks.createProject({ name: "Destination", prefix: "DST", color: "red" });
    const id12 = f.addLink(12, { ownerThreadId: LEAD }); const id13 = f.addLink(13);
    save(f, 12, { ownerThreadId: LEAD }); // claims the baseline
    declarePrContributor(f.db, f.project.id, id12, "thr_declared");
    declarePrContributor(f.db, f.project.id, id13, "thr_other_pr");
    const bystander = f.store.tasks.createTask({ projectId: f.project.id, title: "Stays", status: "todo" });
    save(f, 13, { ownerThreadId: "thr_stays" }, bystander.id); // a card that stays keeps its own evidence; this PR is linked by the family too
    f.db.prepare("DELETE FROM task_pr_links WHERE task_id=? AND identity=?").run(f.task.id, id13);
    declarePrContributor(f.db, destination.id, id12, "thr_in_destination");
    f.db.prepare("INSERT INTO pr_author_evidence(project_id, identity, thread_id, source, at) VALUES (?, ?, 'thr_dest_owner', 'baseline', '2026-12-01T00:00:00.000Z')").run(destination.id, id12);
    f.store.tasks.moveTaskToProject(f.task.id, destination.id);
    expect(recordedPrAuthors(f.db, destination.id, id12).map((row) => [row.thread, row.source]).sort()).toEqual([
      [LEAD, "baseline"], ["thr_declared", "declared"], ["thr_dest_owner", "baseline"], ["thr_in_destination", "declared"]].sort());
    expect(recordedPrAuthors(f.db, destination.id, id13)).toEqual([]); // not linked by the family: left behind
    expect(recordedPrAuthors(f.db, f.project.id, id12).map((row) => row.thread)).toContain("thr_declared"); // the source keeps its rows
    // The destination's baseline slot was filled by the union, so a later owner adds nothing durable.
    save(f, 12, { ownerThreadId: "thr_new" });
    expect(f.db.prepare("SELECT thread_id FROM pr_author_evidence WHERE project_id=? AND source='baseline' ORDER BY thread_id").all(destination.id)).toEqual([{ thread_id: "thr_dest_owner" }, { thread_id: LEAD }]);
  });
});

describe("work_board_pr_contributor_add", () => {
  const WORKER = "thr_worker";
  const url = "https://github.com/owner/repo/pull/12";
  function tool() {
    const f = fixture();
    registerPrContributorTool(f.bb, f.store);
    const identity = f.addLink(12);
    const attached = f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: WORKER, title: "Worker", presetName: "Default", liveStatus: "working" });
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
    const call = (input: Record<string, unknown> = {}, ctx: Record<string, unknown> = { threadId: WORKER }) =>
      f.harness.callAgentTool(PR_CONTRIBUTOR_TOOL, { key: f.task.key, url, ...input }, ctx as never) as Promise<{ content: { text: string }[]; isError?: boolean } | string>;
    const declared = () => f.db.prepare("SELECT thread_id, source, actor FROM pr_author_evidence ORDER BY thread_id").all();
    return { ...f, identity, attached, call, declared };
  }
  const text = (result: Awaited<ReturnType<ReturnType<typeof tool>["call"]>>) => typeof result === "string" ? result : result.content[0]!.text;
  const refused = (result: Awaited<ReturnType<ReturnType<typeof tool>["call"]>>) => typeof result !== "string" && result.isError === true;

  it("lets the calling thread declare itself once, recording actor and time, and an ownerless PR takes it", async () => {
    const f = tool();
    expect(text(await f.call())).toContain(`${WORKER} recorded as a contributor of owner/repo#12`);
    expect(text(await f.call())).toContain("was already a contributor");
    expect(f.declared()).toEqual([{ thread_id: WORKER, source: "declared", actor: WORKER }]);
    expect(f.db.prepare("SELECT at FROM pr_author_evidence").get()).toEqual({ at: expect.stringMatching(/^\d{4}-/) });
    f.approve(12, H1, WORKER); f.approve(12, H1, "thr_reviewer"); f.addSnapshot(12);
    expect(f.gate().clause).toContain("by thr_reviewer"); // only the declaring thread is excluded
  });

  it("takes no actor or target argument, and writes nothing without a calling thread", async () => {
    const f = tool();
    for (const extra of [{ threadId: "thr_other" }, { actorThreadId: "thr_other" }, { thread: "thr_other" }, { target: "thr_other" }])
      await expect(f.call(extra)).rejects.toThrow();
    for (const ctx of [{ threadId: "" }, { threadId: undefined }, { threadId: "not-a-thread" }]) expect(refused(await f.call({}, ctx))).toBe(true);
    expect(f.declared()).toEqual([]);
  });

  it("refuses an unattached thread, another card, an unlinked or excluded PR, an unknown thread and another bb project", async () => {
    const f = tool();
    expect(refused(await f.call({}, { threadId: "thr_unattached" }))).toBe(true);
    const other = f.store.tasks.createTask({ projectId: f.project.id, title: "Other card", status: "in_progress" });
    expect(refused(await f.call({ key: other.key }))).toBe(true); // attached to a different card
    expect(refused(await f.call({ url: "https://github.com/owner/repo/pull/99" }))).toBe(true);
    expect(refused(await f.call({ url: "not a url" }))).toBe(true);
    expect(refused(await f.call({ key: "EXA-999" }))).toBe(true);
    f.harness.sdk.stub("threads.get", async () => { throw Object.assign(new Error("gone"), { code: "thread_not_found" }); });
    expect(text(await f.call())).toContain("not known to bb");
    f.harness.sdk.stub("threads.get", async () => { throw new Error("unavailable"); });
    expect(text(await f.call())).toContain("retry");
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_elsewhere" }));
    f.store.tasks.updateProject(f.project.id, { linkedBbProjectId: "proj_linked" });
    expect(text(await f.call())).toContain("does not belong to the bb project");
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_linked" }));
    f.db.prepare("UPDATE task_pr_links SET payload=json_set(payload,'$.excluded',json('true')) WHERE task_id=?").run(f.task.id);
    expect(text(await f.call())).toContain("no current link");
    expect(f.declared()).toEqual([]);
  });

  it("rechecks the card, link and attachment in the write transaction after the thread read", async () => {
    const detach = tool();
    detach.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => { detach.store.tasks.deleteTaskThread(detach.attached.id); return makeThreadResponse({ id: threadId }); });
    expect(text(await detach.call())).toContain("not attached");
    expect(detach.declared()).toEqual([]);
    const unlink = tool();
    unlink.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      unlink.db.prepare("UPDATE task_pr_links SET payload=json_set(payload,'$.excluded',json('true')) WHERE task_id=?").run(unlink.task.id);
      return makeThreadResponse({ id: threadId });
    });
    expect(text(await unlink.call())).toContain("no current link");
    expect(unlink.declared()).toEqual([]);
    const moved = tool();
    const destination = moved.store.tasks.createProject({ name: "Destination", prefix: "DST", color: "red" });
    moved.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => { moved.store.tasks.moveTaskToProject(moved.task.id, destination.id); return makeThreadResponse({ id: threadId }); });
    expect(text(await moved.call())).toContain("card changed");
    expect(moved.declared()).toEqual([]);
  });

  it("keeps another project's evidence separate", async () => {
    const f = tool();
    await f.call();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
    expect(recordedPrAuthors(f.db, other.id, f.identity)).toEqual([]);
  });

  it("is a registered tool only: no contributor RPC or CLI command, and the skills and instructions are as before", async () => {
    const host = createFakePluginHost({ pluginId: "work-board" });
    hosts.push(host);
    await plugin(host.bb);
    const registrations = host.harness.inspection.registrations;
    expect(registrations.agentTools.map((entry) => entry.name)).toContain(PR_CONTRIBUTOR_TOOL);
    expect(registrations.agentConfigurationProvider).toBeNull(); // a configure callback would replace the plugin's skill selection
    expect(registrations.instructionProvider).toBeTypeOf("function");
    const config = await host.harness.resolveAgentConfiguration({ thread: { id: "thr_t", title: null, parentThreadId: null, sourceThreadId: null }, project: { id: "proj_p", kind: "git", name: "P", gitRemoteUrl: null }, environment: { id: "env_e", name: "E", path: "/tmp", branchName: null, workspaceProvisionType: null }, host: { id: "host_h", name: "H" }, provider: { id: "claude-code", model: null, capabilities: { supportsNativeUserQuestion: true } }, origin: { kind: "user", pluginId: null }, pluginMetadata: {} } as never);
    expect(config.tools.map((entry) => entry.name)).toContain(PR_CONTRIBUTOR_TOOL);
    await expect(host.harness.callRpc("declarePrContributor", { taskId: "x", url, actorThreadId: "thr_a" })).rejects.toThrow();
    const cli = await host.harness.runCli(["pr", "contributor", "add", "EXA-1", "--url", url]);
    expect(cli.exitCode).not.toBe(0);
  });
});
