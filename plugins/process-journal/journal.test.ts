import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { configSchema, methods, type Proposal } from "./contract";
import { boardDisplayMigration, boardManagerMigration, createStore, effectId, entryEditMigration, versionOne } from "./store";
import { entryFingerprint, reviewMigration } from "./reviews";
import { deliverReviews } from "./review-delivery";
import { createNoticeActionHandler, noticeActions, ownerNoticeMigration } from "./notice-actions";
import { createSweep, measureCommand, type Transport } from "./sweep";
import { createWorkBoard, workBoardApi } from "./work-board";
import { boardStates } from "./states";
import { minute, occurrence, timeOn } from "./time";

const projectId = "proj_example", manager = "thr_example", other = "thr_other";
const reviewer = "thr_reviewer", replacement = "thr_replacement";
const translatorReviewer = "thr_translation_reviewer";
const database: Database.Database[] = [];
afterEach(() => { for (const db of database.splice(0)) db.close(); });
const metric = { definition: "Count missed checks", unit: "checks", baseline: 2, target: 0 };
const ref = (p: Proposal) => ({ projectId, proposalId: p.id, revision: p.revision });
function identity(store: ReturnType<typeof createStore>, p: Proposal, reviewerId = reviewer, version?: number) {
  return { reviewerId, links: store.links(projectId, p.id).map(link => link.taskId).sort(), executors: [], version };
}
function hypothesisIdentity(store: ReturnType<typeof createStore>, p: Proposal) {
  const round = store.reviews.approval(p, "hypothesis");
  return round ? identity(store, p, round.reviewerId, round.version) : undefined;
}
function requestReview(
  store: ReturnType<typeof createStore>, p: Proposal, stage: "hypothesis" | "result", reviewerId = reviewer,
) {
  const current = store.reviews.summary(p);
  const assigned = current.reviewerId === reviewerId ? current : store.reviews.assign({
    ...ref(p), reviewerId, generation: current.generation, reason: "Independent project reviewer",
  }, p.managerId, identity(store, p, reviewerId));
  return store.reviews.submit({ ...ref(p), generation: assigned.generation, baseVersion: current[stage]?.version ?? 0,
    submission: stage === "hypothesis" ? { stage } : { stage, conclusion: "The evidence supports the change",
      observationIds: store.events(projectId, p.id).events.filter(event => event.observation).map(event => event.seq) },
  }, p.managerId, identity(store, p, reviewerId), hypothesisIdentity(store, p));
}
function approve(store: ReturnType<typeof createStore>, p: Proposal, stage: "hypothesis" | "result") {
  const round = requestReview(store, p, stage);
  if (round.status === "approved") return identity(store, p, round.reviewerId, round.version);
  const verified = identity(store, p, round.reviewerId, round.version);
  store.reviews.decide({ projectId, proposalId: p.id, stage, version: round.version, generation: round.generation,
    verdict: "approved", feedback: "Evidence checked" }, round.reviewerId, verified, hypothesisIdentity(store, p));
  return verified;
}
function confirmEntry(store: ReturnType<typeof createStore>, entryId: string, revision: number, proposals: Proposal[], verdict: "confirmed" | "rejected" = "confirmed") {
  const verified = new Map([[entryId, proposals.map(p => ({ proposalId: p.id, revision: p.revision,
    identity: identity(store, p, translatorReviewer) }))]]);
  return store.reviewTranslations({ projectId, translations: [{ entryId, revision, verdict }] }, translatorReviewer, verified).entries[0]!;
}
function setup() {
  let clock = Date.parse("2026-10-30T12:00:00Z");
  const db = new Database(":memory:");
  database.push(db);
  db.exec(versionOne);
  db.exec(boardDisplayMigration);
  db.exec(reviewMigration);
  db.exec(ownerNoticeMigration);
  db.exec(entryEditMigration);
  db.exec(boardManagerMigration);
  const store = createStore(db, () => clock);
  store.setConfig(projectId, "managers", [manager, other]);
  store.setConfig(projectId, "defaultManager", manager);
  store.setConfig(projectId, "enabled", true);
  store.setConfig(projectId, "graceMinutes", 1);
  const add = (fields: Partial<Proposal> = {}, actor = manager) => store.addEntry(methods["entry.add"].input.parse({
    projectId, title: "Skipped check", failure: "One check was skipped", gap: "The checklist had no owner",
    proposal: { title: "Assign an owner", hypothesis: "Assignment prevents missed checks",
      deadlineAt: clock + 1 * minute, metric, rollbackCondition: "The owner cannot take the check", ...fields },
  }), actor).proposal!;
  const measuring = (p: Proposal, checkAt = clock + minute, deadlineAt = clock + 8 * minute) => {
    const applied = store.transition({ ...ref(p), transition: { state: "applied", reason: "Fix deployed", deadlineAt } }, manager, approve(store, p, "hypothesis"));
    return store.transition({ ...ref(applied), transition: { state: "measuring", reason: "Check results", checkAt, deadlineAt } }, manager);
  };
  return { db, store, add, ref, measuring, advance: (ms: number) => { clock += ms; }, setTime: (ms: number) => { clock = ms; } };
}

function prLink(taskId: string, changes: Record<string, unknown> = {}) {
  return { link: { taskId, confirmed: true, excluded: false, role: "delivers", source: "evidence" },
    snapshot: { state: "merged", url: "https://github.com/example/repo/pull/1" }, stale: false, error: null, ...changes };
}
function transport(overrides: Partial<Transport> = {}) {
  return { send: vi.fn<Transport["send"]>().mockResolvedValue("sent"),
    measure: vi.fn<Transport["measure"]>().mockResolvedValue(0),
    managerStatus: vi.fn<Transport["managerStatus"]>().mockResolvedValue("active"),
    notice: vi.fn<Transport["notice"]>().mockImplementation(async ({ tickId }) => "notice_" + tickId), ...overrides };
}

it("updates older and unlinked entries one field at a time with scoped, paged history", () => {
  const { db, store } = setup();
  const { entry } = store.addEntry(methods["entry.add"].input.parse({ projectId, title: "Check missed",
    failure: "No review", gap: "Checklist incomplete", links: ["https://example.com/initial"] }), manager);
  db.prepare("UPDATE entries SET body=json_remove(body,'$.revision') WHERE project=? AND id=?").run(projectId, entry.id);
  const entryRef = { projectId, entryId: entry.id };
  const update = (patch: unknown, revision: number) => store.updateEntry(
    methods["entry.update"].input.parse({ ...entryRef, revision, patch }), other,
  );
  const history = (beforeRevision?: number) => store.entryHistory({ ...entryRef, limit: 2, beforeRevision });
  expect(store.listEntries({ projectId, limit: 25, offset: 0, unproposed: true }).items).toEqual([entry]);
  expect(update({ title: ` ${entry.title} ` }, 1)).toEqual(entry);
  expect(history()).toEqual({ items: [], nextBeforeRevision: null });
  expect(() => update({ title: "New title", gap: "New gap" }, 1)).toThrow("exactly one");
  expect(() => update({ links: ["https://user:secret@example.com/"] }, 1)).toThrow("credentials");
  expect(() => update({ failure: "-----BEGIN PRIVATE KEY-----" }, 1)).toThrow("detected");
  expect(update({ title: "Review missed" }, 1)).toMatchObject({ ...entry, title: "Review missed", revision: 2 });
  expect(() => update({ title: "Review missed" }, 1)).toThrow("Entry changed");
  expect(update({ failure: "New failure" }, 2).failure).toBe("New failure");
  expect(update({ gap: "New gap" }, 3).gap).toBe("New gap");
  expect(update({ links: [] }, 4).links).toEqual([]);
  const page = history();
  expect(page).toEqual({ items: [
    { revision: 5, at: store.now(), actor: other, field: "links", previous: entry.links, value: [] },
    { revision: 4, at: store.now(), actor: other, field: "gap", previous: entry.gap, value: "New gap" },
  ], nextBeforeRevision: 4 });
  expect(history(page.nextBeforeRevision!).items.map(item => item.revision)).toEqual([3, 2]);
  expect(history(2)).toEqual({ items: [], nextBeforeRevision: null });
  expect(() => store.entryHistory({ ...entryRef, projectId: "proj_other", limit: 2 })).toThrow("does not exist");
});

it("audits a shared entry atomically and supersedes only open proposals' material reviews", () => {
  const { db, store, add, measuring, advance } = setup();
  const open = measuring(add());
  const measured = store.measure({ ...ref(open), observation: { value: 0 } }, manager);
  requestReview(store, measured, "result");
  const entry = store.entry(projectId, open.entryId);
  const newProposal = () => store.insertProposal(methods["proposal.add"].input.parse({
    projectId, entryId: entry.id, proposal: { title: "Another fix", hypothesis: "Verify the process",
      metric, rollbackCondition: "No observed improvement", deadlineAt: store.now() + minute },
  }), manager);
  const sibling = newProposal();
  requestReview(store, sibling, "hypothesis");
  const terminal = newProposal();
  approve(store, terminal, "hypothesis");
  const closed = store.transition({ ...ref(terminal), transition: { state: "withdrawn", reason: "Fix no longer needed" } }, manager);
  const update = (revision: number, patch: { failure: string } | { links: string[] }) =>
    store.updateEntry({ projectId, entryId: entry.id, revision, patch }, other);
  const links = ["https://example.com/b", "https://example.com/a"];
  update(1, { links });
  const basedOnLinks = store.proposal(projectId, measured.id);
  expect(store.reviews.summary(basedOnLinks).result?.status).toBe("superseded");
  approve(store, basedOnLinks, "hypothesis");
  const refreshed = store.proposal(projectId, sibling.id);
  requestReview(store, refreshed, "hypothesis");
  update(2, { links: [...links].reverse().concat(links[0]) });
  expect(store.proposal(projectId, measured.id)).toEqual(basedOnLinks);
  expect(store.reviews.summary(basedOnLinks).hypothesis?.status).toBe("approved");
  db.exec("CREATE TRIGGER reject_entry_event BEFORE INSERT ON timeline WHEN NEW.kind='entry_updated' BEGIN SELECT RAISE(ABORT,'audit error'); END");
  expect(() => update(3, { failure: "Improved description" })).toThrow("audit error");
  expect(store.entry(projectId, entry.id).revision).toBe(3);
  expect(store.entryHistory({ projectId, entryId: entry.id, limit: 10 }).items.map(item => item.revision)).toEqual([3, 2]);
  db.exec("DROP TRIGGER reject_entry_event");
  advance(1000);
  update(3, { failure: "Improved description" });
  const next = store.proposal(projectId, measured.id);
  expect(next).toEqual({ ...basedOnLinks, revision: basedOnLinks.revision + 1, updatedAt: store.now() });
  expect(store.measured(projectId, next.id)).toBe(true);
  expect(store.reviews.summary(next).hypothesis?.status).toBe("superseded");
  expect(store.reviews.summary(store.proposal(projectId, sibling.id)).hypothesis?.status).toBe("superseded");
  expect(() => requestReview(store, refreshed, "hypothesis")).toThrow("Proposal changed");
  expect(store.proposal(projectId, closed.id)).toEqual(closed);
  expect(store.reviews.latest(closed, "hypothesis")).toMatchObject({ status: "approved", verdict: "approved",
    snapshot: { experiment: { entry: { failure: entry.failure } } } });
  for (const id of [next.id, sibling.id, closed.id]) {
    expect(store.events(projectId, id).events[0]).toMatchObject({ actor: other, kind: "entry_updated", message: "Updated entry failure (revision 4)" });
  }
  update(4, { failure: entry.failure });
  expect(store.reviews.summary(store.proposal(projectId, next.id)).hypothesis?.status).toBe("superseded");
});

it.each(["confirmed", "rejected"] as const)("requires fresh proposal review after a translation is %s", verdict => {
  const { db, store, measuring, add } = setup();
  const measured = store.measure({ ...ref(measuring(add())), observation: { value: 0 } }, manager);
  const result = approve(store, measured, "result");
  db.prepare("INSERT INTO proposal_review_legacy VALUES (?,?)").run(projectId, measured.id);
  const original = store.entry(projectId, measured.entryId);
  const currentProposal = () => store.proposal(projectId, measured.id);
  const edit = (revision: number, failure: string) => store.updateEntry({ projectId, entryId: original.id,
    revision, patch: { failure }, translation: true }, other);
  const first = edit(1, "Se omitió una comprobación");
  const secondField = store.updateEntry({ projectId, entryId: original.id, revision: first.revision,
    patch: { gap: "La lista no tenía responsable" }, translation: true }, other);
  expect(store.listEntries({ projectId, limit: 25, offset: 0, translationPending: true }).items).toEqual([secondField]);
  expect(store.entryHistory({ projectId, entryId: original.id, limit: 1 })).toMatchObject({ pendingTranslation: {
    baseRevision: 1, revision: 3, before: { title: original.title, failure: original.failure, gap: original.gap, links: original.links },
  } });
  const pending = currentProposal();
  expect(store.reviews.summary(pending).result?.status).toBe("approved");
  expect(() => requestReview(store, pending, "hypothesis")).toThrow("translation needs independent confirmation");
  expect(() => store.transition({ ...ref(pending), transition: { state: "kept", reason: "Keep this fix" } }, manager,
    result, hypothesisIdentity(store, pending))).toThrow("translation needs independent confirmation");
  const accepted = confirmEntry(store, original.id, secondField.revision, [pending], verdict);
  expect(accepted.translationPending).toBeUndefined();
  const restarted = createStore(db, store.now);
  const after = currentProposal();
  expect(after).toMatchObject({ state: "measuring", revision: pending.revision + 1, obligation: measured.obligation,
    deadlineAt: measured.deadlineAt, checkAt: measured.checkAt });
  expect(restarted.reviews.summary(after)).toMatchObject({
    legacy: false, hypothesis: { status: "superseded" }, result: { status: "superseded", version: result.version },
  });
  expect(restarted.reviews.latest(after, "hypothesis")).toMatchObject({
    verdict: "approved", snapshot: { experiment: { entry: { failure: original.failure } } },
  });
  expect(restarted.measured(projectId, after.id)).toBe(true);
  expect(() => requestReview(restarted, after, "result")).toThrow("independent approval");
  expect(approve(restarted, after, "hypothesis").version).toBe(2);
  const newResult = requestReview(restarted, after, "result");
  expect(newResult.snapshot).toMatchObject({
    experiment: { entry: { failure: accepted.failure, gap: accepted.gap } }, hypothesisVersion: 2,
    observations: [{ observation: { value: 0 } }],
  });
});

it("honors equivalence from an older release until a new translation is decided", () => {
  const { db, store, add } = setup();
  const proposal = add();
  approve(store, proposal, "hypothesis");
  const original = store.entry(projectId, proposal.entryId);
  const edit = (revision: number, failure: string) => store.updateEntry({ projectId, entryId: original.id,
    revision, patch: { failure }, translation: true }, other);
  const previousTranslation = edit(1, "Se omitió una comprobación");
  const remember = db.prepare("INSERT INTO entry_review_hashes VALUES (?,?,?)");
  remember.run(projectId, original.id, entryFingerprint(original));
  remember.run(projectId, original.id, entryFingerprint(previousTranslation));
  db.prepare("UPDATE entries SET body=json_remove(body,'$.translationPending') WHERE project=? AND id=?").run(projectId, original.id);
  db.prepare("DELETE FROM entry_pending_translations WHERE project=? AND entry=?").run(projectId, original.id);
  const reopened = createStore(db, store.now);
  const current = () => reopened.proposal(projectId, proposal.id);
  expect(reopened.reviews.approval(current(), "hypothesis")?.version).toBe(1);
  const nextTranslation = edit(previousTranslation.revision, original.failure);
  confirmEntry(reopened, original.id, nextTranslation.revision, [current()]);
  expect(reopened.reviews.latest(current(), "hypothesis")).toMatchObject({ status: "superseded", verdict: "approved" });
  expect(db.prepare("SELECT hash FROM entry_review_hashes WHERE project=? AND entry=?").all(projectId, original.id)).toEqual([]);
});

it("atomically reviews entries with mixed outcomes and refuses stale or conflicted batches", () => {
  const { store, add } = setup();
  const p = add();
  approve(store, p, "hypothesis");
  const orphan = store.addEntry(methods["entry.add"].input.parse({ projectId, title: "Another check", failure: "No time", gap: "No owner" }), manager).entry;
  for (const entryId of [p.entryId, orphan.id]) {
    store.updateEntry({ projectId, entryId, revision: 1, translation: true, patch: { gap: "Sin responsable" } }, other);
  }
  const linked = store.proposal(projectId, p.id);
  const verified = (reviewerId: string, executors: string[] = []) => new Map([
    [p.entryId, [{ proposalId: p.id, revision: linked.revision, identity: { ...identity(store, linked, reviewerId), executors } }]], [orphan.id, []],
  ]);
  const translations = [{ entryId: p.entryId, revision: 2, verdict: "rejected" },
    { entryId: orphan.id, revision: 2, verdict: "confirmed" }] as const;
  const decision = methods["entry.reviewTranslations"].input.parse({ projectId, translations, feedback: "Checked the original and the edit" });
  for (const conflict of [manager, other]) {
    expect(() => store.reviewTranslations(decision, conflict, verified(conflict))).toThrow("independent");
  }
  expect(() => store.reviewTranslations(decision, translatorReviewer, verified(translatorReviewer, [translatorReviewer]))).toThrow("independent");
  const stale = { ...decision, translations: [decision.translations[0]!, { ...decision.translations[1]!, revision: 1 }] };
  expect(() => store.reviewTranslations(stale, translatorReviewer, verified(translatorReviewer, ["thr_executor"]))).toThrow("Entry changed");
  expect(store.events(projectId, p.id).events.some(event => event.message.includes("Verified linked fix executor"))).toBe(false);
  expect(store.entry(projectId, p.entryId)).toMatchObject({ revision: 2, translationPending: true });
  const decisions = store.reviewTranslations(decision, translatorReviewer, verified(translatorReviewer));
  expect(decisions.entries.map(e => [e.id, e.revision, e.translationPending])).toEqual([[p.entryId, 3, undefined], [orphan.id, 3, undefined]]);
  expect(store.reviews.summary(store.proposal(projectId, p.id)).hypothesis?.status).toBe("superseded");
  expect(store.entryHistory({ projectId, entryId: orphan.id, limit: 1 }).items[0]).toMatchObject({
    field: "translation", verdict: "confirmed", actor: translatorReviewer, feedback: "Checked the original and the edit",
  });
});

it("checks lifecycle, revision, project scope, secret guards and rollback evidence", () => {
  const { store, add, ref, measuring } = setup();
  const initial = add({ links: ["https://example.com/fix"] });
  expect(() => store.proposal("proj_other", initial.id)).toThrow("does not exist");
  expect(() => store.transition({ ...ref(initial), transition: { state: "kept", reason: "Pass" } }, manager)).toThrow("Cannot move");
  const p = measuring(initial);
  expect(() => store.transition({ ...ref(p), transition: { state: "kept", reason: "Pass" } }, manager)).toThrow("Record a measurement");
  expect(() => store.comment(projectId, p.id, manager, "comment", "-----BEGIN PRIVATE KEY-----")).toThrow("detected");
  const observed = store.measure({ ...ref(p), observation: { value: 0, note: "**Verified**" } }, manager);
  expect(() => store.transition({ ...ref(p), transition: { state: "kept", reason: "Pass" } }, "Owner")).toThrow("changed");
  const kept = store.transition({ ...ref(observed), transition: { state: "kept", reason: "Pass" } }, "Owner",
    approve(store, observed, "result"), hypothesisIdentity(store, observed));
  expect(kept.deadlineAt).toBe(store.now());
  expect(kept.state).toBe("kept");
  expect(() => store.comment(projectId, kept.id, manager, "rollback", "Rolled back")).toThrow("reverted");

  const otherProposal = measuring(add());
  const reverted = store.transition({ ...ref(otherProposal), transition: { state: "reverted", reason: "Unusable", override: true } }, "Owner");
  expect(store.events(projectId, reverted.id).events[0]?.message).toContain("Urgent rollback decision");
  expect(store.comment(projectId, reverted.id, manager, "rollback", "Restored original checklist").kind).toBe("rollback");
});

it("reassigns an overdue proposal, preserves its links, and ignores effects for the previous manager", async () => {
  const { store, ref, add, advance } = setup();
  const p = add({ links: ["https://example.com/fix"] });
  const wire = transport();
  const sweep = createSweep(store, wire);
  advance(2 * minute);
  store.queue(projectId, p.id, p.obligation, "wake", store.now(), "decision");
  const next = store.update(methods["proposal.update"].input.parse({ ...ref(p), patch: { managerId: other } }), "Owner");
  expect(next.links).toEqual(p.links);
  expect(next.deadlineAt).toBe(p.deadlineAt);
  expect(store.list(methods.list.input.parse({ projectId, managerId: manager })).items).toHaveLength(0);
  expect(store.list(methods.list.input.parse({ projectId, managerId: other })).items).toHaveLength(1);
  await sweep.sweep();
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledTimes(2);
  expect(wire.send).toHaveBeenCalledWith(projectId, other, expect.stringContaining("deadline"), expect.any(Function));
  expect(wire.send).not.toHaveBeenCalledWith(projectId, manager, expect.anything(), expect.any(Function));
});

it("records exactly one script observation and asks for manual measurement after failure or interruption", async () => {
  const { store, add, measuring, advance } = setup();
  const p = measuring(add({ metric: { ...metric, command: "count" } }));
  const wire = transport();
  vi.mocked(wire.measure).mockResolvedValueOnce(0).mockRejectedValueOnce(new Error("sensitive stdout"));
  const sweep = createSweep(store, wire);
  advance(minute);
  expect(store.digest(projectId).overdue).toBe(1);
  await Promise.all([sweep.sweep(), sweep.sweep()]);
  expect(store.digest(projectId).overdue).toBe(0);
  expect(wire.measure).toHaveBeenCalledTimes(1);
  expect(store.events(projectId, p.id).events.find(e => e.observation)?.observation).toEqual({ value: 0 });
  const fail = measuring(add({ metric: { ...metric, command: "count" } }));
  const interrupted = measuring(add({ metric: { ...metric, command: "count" } }));
  advance(minute);
  const effect = store.queue(projectId, interrupted.id, interrupted.obligation, "metric", store.now(), "check");
  store.claim(effect.id);
  createSweep(store, wire).recovery();
  await sweep.sweep();
  await sweep.sweep();
  expect(wire.measure).toHaveBeenCalledTimes(2);
  expect(wire.send).toHaveBeenCalledTimes(2);
  expect(store.events(projectId, fail.id).events.map(e => e.message).join()).not.toContain("sensitive stdout");
  expect(store.effect(effect.id)?.status).toBe("uncertain");
});

it("wakes, escalates in order, preserves acknowledgment, and retries a notice with the same key", async () => {
  const { store, add, advance } = setup();
  const p = add();
  const wire = transport();
  const sweep = createSweep(store, wire);
  advance(3 * minute);
  await sweep.sweep();
  expect(vi.mocked(wire.send).mock.calls.map(call => call[2].split("\n")[0])).toEqual([
    expect.stringContaining("deadline has arrived"), expect.stringContaining("is overdue"), expect.stringContaining("remains overdue"),
  ]);
  const requestId = effectId(projectId, p.id, p.obligation, "ownerAsk", "decision");
  const ack = { projectId, proposalId: p.id, effectId: requestId, questionId: "question_example" };
  expect(store.ack(ack, manager)).toEqual(store.ack(ack, manager));
  advance(minute);
  await sweep.sweep();
  expect(wire.notice).not.toHaveBeenCalled();

  const unserved = add();
  vi.mocked(wire.send).mockResolvedValue("unreachable");
  vi.mocked(wire.notice).mockRejectedValueOnce(new Error("response lost"));
  advance(minute);
  await sweep.sweep();
  await sweep.sweep();
  advance(3 * minute);
  await sweep.sweep();
  const noticeId = effectId(projectId, unserved.id, unserved.obligation, "ownerNotice", "decision");
  expect(vi.mocked(wire.notice).mock.calls.filter(([input]) => input.tickId === noticeId)).toHaveLength(2);
  expect(store.events(projectId, unserved.id).events.some(e => e.kind === "owner-notice")).toBe(true);
});

it("reassigns through a bound owner notice and gives the new manager a fresh grace window", async () => {
  const { db, store, add, advance } = setup();
  const p = add();
  const wire = transport();
  vi.mocked(wire.managerStatus).mockResolvedValueOnce("archived");
  const sweep = createSweep(store, wire);
  advance(5 * minute);
  await sweep.sweep();
  const tickId = effectId(projectId, p.id, p.obligation, "ownerNotice", "decision");
  const noticeId = "notice_" + tickId;
  expect(wire.notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    tickId, actions: noticeActions, markdown: expect.stringContaining("assigned manager session is archived"),
  }));
  const assigned = "thr_unlisted";
  expect(() => store.update({ ...ref(p), patch: { managerId: assigned } }, manager)).toThrow("configured manager");
  const action = { projectId, noticeId, tickId, source: "process-journal", action: "assign-manager" as const,
    attemptId: randomUUID(), value: assigned };
  const run = createNoticeActionHandler(store, sweep.ownerNoticeApplicable, wire.managerStatus);
  await expect(run(action)).resolves.toEqual({ ok: true, message: "Proposal manager reassigned." });
  const updated = store.proposal(projectId, p.id);
  expect(updated).toMatchObject({ managerId: assigned, revision: p.revision + 1, obligation: p.obligation + 1,
    deadlineAt: p.deadlineAt, checkAt: p.checkAt });
  expect(store.config(projectId).managers).toEqual([manager, other]);
  expect(store.events(projectId, p.id).events[0]).toMatchObject({ kind: "reassigned", actor: "Owner via Agent Hub" });
  const restarted = createStore(db, store.now);
  const lookup = vi.fn<Transport["managerStatus"]>().mockResolvedValue("missing");
  const retry = createNoticeActionHandler(restarted, sweep.ownerNoticeApplicable, lookup);
  await expect(retry(action)).resolves.toMatchObject({ ok: true });
  expect(lookup).not.toHaveBeenCalled();
  expect(restarted.proposal(projectId, p.id)).toEqual(updated);
  vi.mocked(wire.send).mockClear();
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledExactlyOnceWith(projectId, assigned, expect.stringContaining("deadline has arrived"), expect.any(Function));
  advance(minute);
  await sweep.sweep();
  expect(wire.send).toHaveBeenLastCalledWith(projectId, assigned, expect.stringContaining("is overdue"), expect.any(Function));
  expect(wire.notice).toHaveBeenCalledTimes(1);
});

it("records a refusal before a delayed assignment can apply, then permits a new choice", async () => {
  const { db, store, add, advance } = setup();
  const p = add();
  const wire = transport();
  const sweep = createSweep(store, wire);
  advance(5 * minute);
  await sweep.sweep();
  const tickId = effectId(projectId, p.id, p.obligation, "ownerNotice", "decision");
  const request = { projectId, tickId, noticeId: "notice_" + tickId, source: "process-journal",
    action: "assign-manager" as const, attemptId: randomUUID(), value: other };
  let finishLookup!: (status: "active") => void;
  const status = vi.fn<Transport["managerStatus"]>()
    .mockImplementationOnce(() => new Promise(resolve => { finishLookup = resolve; })).mockResolvedValueOnce("archived");
  const act = createNoticeActionHandler(store, sweep.ownerNoticeApplicable, status);
  const first = act(request);
  const refusal = await act(request);
  expect(refusal).toMatchObject({ ok: false, message: expect.stringContaining("active session") });
  finishLookup("active");
  await expect(first).resolves.toEqual(refusal);
  expect(store.proposal(projectId, p.id)).toEqual(p);
  status.mockResolvedValue("active");
  const resumed = createNoticeActionHandler(createStore(db, store.now), sweep.ownerNoticeApplicable, status);
  await expect(resumed(request)).resolves.toEqual(refusal);
  expect(status).toHaveBeenCalledTimes(2);
  await expect(resumed({ ...request, attemptId: randomUUID() })).resolves.toMatchObject({ ok: true });
  expect(store.proposal(projectId, p.id).managerId).toBe(other);
});

it("withdraws via an atomic owner action and keeps the original notice snapshot on delivery retry", async () => {
  const { db, store, add, advance } = setup();
  const p = add();
  const editable = add();
  const wire = transport();
  vi.mocked(wire.managerStatus).mockResolvedValue("missing");
  vi.mocked(wire.notice).mockImplementationOnce(async () => { throw new Error("receipt lost"); });
  const sweep = createSweep(store, wire);
  const act = createNoticeActionHandler(store, sweep.ownerNoticeApplicable, wire.managerStatus);
  const request = (proposal: Proposal, value = "The proposal is no longer needed.") => {
    const tickId = effectId(projectId, proposal.id, proposal.obligation, "ownerNotice", "decision");
    return { projectId, tickId, noticeId: "notice_" + tickId, source: "process-journal", action: "withdraw" as const, attemptId: randomUUID(), value };
  };
  await expect(act(request(p))).resolves.toMatchObject({ ok: false, message: expect.stringContaining("does not match") });
  advance(5 * minute);
  await sweep.sweep();
  const firstDelivery = vi.mocked(wire.notice).mock.calls[0]![0];
  const unbound = firstDelivery.tickId === request(p).tickId ? p : editable;
  const live = unbound === p ? editable : p;
  expect(firstDelivery.markdown).toContain("assigned manager session is missing");
  const pending = request(unbound);
  await expect(act(pending)).rejects.toThrow("receipt is still pending");
  store.update({ ...ref(unbound), patch: { title: "Updated proposal" } }, manager);
  advance(3 * minute);
  await sweep.sweep();
  await expect(act(pending)).resolves.toMatchObject({ ok: false, message: expect.stringContaining("stale") });
  expect(store.proposal(projectId, unbound.id).state).toBe("proposed");
  for (const value of ["  ", "two\nlines", "-----BEGIN PRIVATE KEY-----"]) {
    await expect(act(request(live, value))).resolves.toMatchObject({ ok: false });
  }
  const withdrawal = request(live, "  The proposal is no longer needed.  ");
  db.exec("CREATE TEMP TRIGGER fail_attempt BEFORE INSERT ON owner_notice_attempts BEGIN SELECT RAISE(ABORT, 'Write failed'); END;");
  await expect(act(withdrawal)).rejects.toThrow("Write failed");
  expect(store.proposal(projectId, live.id)).toEqual(live);
  db.exec("DROP TRIGGER fail_attempt");
  await expect(act(withdrawal)).resolves.toMatchObject({ ok: true });
  await expect(act(withdrawal)).resolves.toMatchObject({ ok: true });
  await expect(act(request(live))).resolves.toMatchObject({ ok: false, message: expect.stringContaining("closed") });
  expect(store.proposal(projectId, live.id)).toMatchObject({ state: "withdrawn", obligation: live.obligation + 1 });
  const events = store.events(projectId, live.id).events.filter(e => e.state === "withdrawn");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ actor: "Owner via Agent Hub", message: withdrawal.value.trim() });
});

it("runs a bounded numeric command and rejects nonnumeric output", async () => {
  const catalog = JSON.stringify({ valid: { file: "/usr/bin/printf", cwd: "/tmp", args: ["0.5"] },
    invalid: { file: "/usr/bin/printf", cwd: "/tmp", args: ["**not numeric**"] } });
  await expect(measureCommand(catalog, "valid")).resolves.toBe(0.5);
  await expect(measureCommand(catalog, "invalid")).rejects.toThrow("finite number");
  await expect(measureCommand(catalog, "missing")).rejects.toThrow("not configured");
});

it("dispatches one review per local date, catches up and deduplicates submissions and acknowledgments", async () => {
  const { store, setTime, advance } = setup();
  store.setConfig(projectId, "timeZone", "America/New_York");
  store.setConfig(projectId, "scheduleTime", "01:30");
  store.setConfig(projectId, "scheduleSkill", "example-review");
  store.setConfig(projectId, "scheduleEnabled", true);
  const wire = transport();
  const list = () => store.listRuns(methods["run.list"].input.parse({ projectId })).items;
  const sweep = createSweep(store, wire);
  setTime(Date.parse("2026-11-01T05:30:00Z"));
  await sweep.sweep();
  expect(list()[0]?.occurrence).toBe("2026-11-01");
  const runId = list()[0]!.id;
  const args = methods["entry.add"].input.parse({ projectId, key: "example", runId, title: "Skipped check", failure: "Skipped",
    gap: "No owner", proposal: { title: "Assign owner", hypothesis: "Owner handles it", rollbackCondition: "Too slow", metric,
      deadlineAt: store.now() + minute } });
  const original = store.addEntry(args, manager);
  const revised = store.updateEntry({ projectId, entryId: original.entry.id, revision: 1, patch: { title: "Updated wording" } }, manager);
  expect(store.addEntry(args, manager)).toMatchObject({ entry: revised, proposal: { id: original.proposal!.id } });
  expect(() => store.addEntry(args, other)).toThrow("Only the scheduled manager");
  expect(store.finishRun({ projectId, runId, status: "completed" }, manager)).toEqual(store.finishRun({ projectId, runId, status: "completed" }, manager));
  advance(60 * minute);
  await createSweep(store, wire).sweep();
  expect(vi.mocked(wire.send).mock.calls.filter(call => call[2].startsWith("Run the project skill"))).toHaveLength(1);
  setTime(Date.parse("2026-11-04T19:00:00Z"));
  await sweep.sweep();
  expect(list().map(run => run.occurrence)).toEqual(["2026-11-04", "2026-11-01"]);
  expect(timeOn("2026-03-08", "02:30", "America/New_York")).toBe(Date.parse("2026-03-08T07:00:00Z"));
  expect(occurrence(Date.parse("2026-03-08T06:59:00Z"), configSchema.parse({
    timeZone: "America/New_York", scheduleTime: "02:30",
  }))).toBe("2026-03-07");
});

it("limits history to three calendar months without deleting older proposals", () => {
  const { store, add, ref, setTime } = setup();
  store.setConfig(projectId, "timeZone", "America/New_York");
  setTime(Date.parse("2026-02-28T14:59:59Z"));
  const old = add();
  store.transition({ ...ref(old), transition: { state: "withdrawn", reason: "Duplicate" } }, manager);
  setTime(Date.parse("2026-02-28T15:00:00Z"));
  const recent = add();
  store.transition({ ...ref(recent), transition: { state: "withdrawn", reason: "Merged elsewhere" } }, manager);
  setTime(Date.parse("2026-05-31T14:00:00Z"));
  const i = methods.list.input.parse({ projectId, view: "history", range: "quarter" });
  expect(store.list(i).items.map(row => row.proposal.id)).toEqual([recent.id]);
  expect(store.proposal(projectId, old.id).state).toBe("withdrawn");
});

it("recovers a fix create after response loss and applies a proposal once on confirmed merge", async () => {
  const { store, add, ref } = setup();
  store.setConfig(projectId, "boardProject", "board_example");
  const p = add();
  const card = { projectId: "board_example", id: "task_example", key: "EXA-1", dueDate: null, status: "todo" };
  const create = vi.fn<ReturnType<typeof workBoardApi>["create"]>()
    .mockRejectedValueOnce(new Error("response lost")).mockResolvedValue({ ok: true, task: card });
  const read = vi.fn().mockResolvedValue({ task: card });
  const prs = vi.fn().mockResolvedValueOnce({ links: [prLink(card.id, { snapshot: null, stale: true })] })
    .mockResolvedValue({ links: [prLink(card.id)] });
  const board = createWorkBoard(store, { create, task: read, byKey: read, pullRequests: prs,
    projects: vi.fn().mockResolvedValue({ projects: [{ id: card.projectId, linkedBbProjectId: projectId, workflowPolicy: { doneStatus: null } }] }),
    updateDue: vi.fn() }, async proposal => hypothesisIdentity(store, proposal));
  const request = { ...ref(p), key: "create-fix", deadlineSource: true };
  await expect(board.create(request, manager)).rejects.toThrow("response lost");
  expect((await board.create(request, manager)).taskId).toBe(card.id);
  expect((await board.create(request, manager)).taskId).toBe(card.id);
  expect(new Set(create.mock.calls.map(([i]) => i.idempotencyKey)).size).toBe(1);
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, p.id).state).toBe("proposed");
  expect(store.links(projectId, p.id)[0]?.status).toContain("unavailable");
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, p.id).state).toBe("proposed");
  expect(store.links(projectId, p.id)[0]?.status).toContain("PR merged");
  const wire = transport();
  const sweep = createSweep(store, wire);
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledExactlyOnceWith(projectId, manager,
    expect.stringContaining("waiting in Proposed for independent hypothesis approval"), expect.any(Function));
  await board.reconcile(projectId, store.config(projectId));
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledTimes(1);
  approve(store, store.proposal(projectId, p.id), "hypothesis");
  const pending = store.updateEntry({ projectId, entryId: p.entryId, revision: 1, translation: true,
    patch: { title: "Comprobación omitida" } }, other);
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, p.id).state).toBe("proposed");
  confirmEntry(store, p.entryId, pending.revision, [store.proposal(projectId, p.id)]);
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, p.id).state).toBe("proposed");
  approve(store, store.proposal(projectId, p.id), "hypothesis");
  await board.reconcile(projectId, store.config(projectId));
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, p.id).state).toBe("applied");
  expect(store.events(projectId, p.id).events.filter(e => e.state === "applied")).toHaveLength(1);
});


it("uses only confirmed card PR links when cards share a session", async () => {
  const { store, add, ref } = setup();
  store.setConfig(projectId, "boardProject", "board_example");
  const first = add(), second = add();
  const cards = ["task_one", "task_two"].map((id, i) => ({ id, key: `EXA-${i + 1}`,
    projectId: "board_example", status: "todo", dueDate: null }));
  let secondLinks: ReturnType<typeof prLink>[] = [];
  const rpc = vi.fn(async ({ method, input }: { method: string; input: Record<string, string> }) => {
    switch (method) {
      case "listProjects": return { projects: [{ id: "board_example", linkedBbProjectId: projectId }] };
      case "getTaskByKey": return { task: cards.find(card => card.key === input.taskKey) };
      case "getTask": return { task: cards.find(card => card.id === input.taskId) };
      case "listTaskThreads": return { taskThreads: [{ threadId: manager }] };
      case "listTaskPullRequests": return { pullRequests: [{ state: "merged", url: "https://github.com/example/repo/pull/1" }], unavailableThreadIds: [] };
      case "listPrLinks": return { links: input.taskId === cards[0]!.id ? [prLink(cards[0]!.id)] : secondLinks, overlaps: [] };
      default: throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const api = workBoardApi({ sdk: { plugins: { callRpc: rpc } } } as unknown as Parameters<typeof workBoardApi>[0]);
  const board = createWorkBoard(store, api, async proposal => hypothesisIdentity(store, proposal));
  await board.linkExisting({ ...ref(first), taskKey: cards[0]!.key, deadlineSource: true }, manager);
  await board.linkExisting({ ...ref(second), taskKey: cards[1]!.key, deadlineSource: true }, manager);
  approve(store, first, "hypothesis");
  approve(store, second, "hypothesis");
  const deadline = store.proposal(projectId, second.id).deadlineAt;
  await board.reconcile(projectId, store.config(projectId));
  await board.reconcile(projectId, store.config(projectId));
  expect(rpc.mock.calls.filter(([call]) => call.method === "listPrLinks").map(([call]) => call.input.taskId))
    .toEqual(expect.arrayContaining([cards[0]!.id, cards[1]!.id]));
  expect(rpc.mock.calls.some(([call]) => call.method === "listTaskPullRequests")).toBe(false);
  expect(store.links(projectId, first.id)[0]?.status).toBe("todo · PR merged");
  expect(store.proposal(projectId, first.id).state).toBe("applied");
  expect(store.events(projectId, first.id).events.filter(e => e.state === "applied")).toHaveLength(1);
  expect(store.links(projectId, second.id)[0]?.status).toBe("todo");
  expect(store.proposal(projectId, second.id)).toMatchObject({ state: "proposed", deadlineAt: deadline });
  secondLinks = [prLink(cards[1]!.id, { link: { taskId: cards[1]!.id, confirmed: false, excluded: false, role: "delivers", source: "title" } }),
    prLink(cards[1]!.id, { link: { taskId: cards[1]!.id, confirmed: true, excluded: true, role: "delivers", source: "manual" } }),
    prLink(cards[0]!.id)];
  await board.reconcile(projectId, store.config(projectId));
  expect(store.links(projectId, second.id)[0]?.status).toBe("todo");
  expect(store.proposal(projectId, second.id).state).toBe("proposed");
  secondLinks = [prLink(cards[1]!.id, { stale: true, snapshot: { state: "open", url: "https://github.com/example/repo/pull/1" } })];
  await board.reconcile(projectId, store.config(projectId));
  expect(store.links(projectId, second.id)[0]?.status).toBe("todo");
  secondLinks = [prLink(cards[1]!.id, { stale: true, error: "refresh failed", link: { taskId: cards[1]!.id, confirmed: true, excluded: false, role: "related", source: "manual" } })];
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, second.id).state).toBe("applied");
});

it("records a guarded due-date conflict and accepts explicit reconciliation", async () => {
  const { store, add, ref, measuring } = setup();
  store.setConfig(projectId, "boardProject", "board_example");
  const p = measuring(add(), Date.parse("2026-11-02T09:00:00Z"), Date.parse("2026-11-09T09:00:00Z"));
  const card = { projectId: "board_example", id: "task_example", key: "EXA-1", dueDate: "2026-11-01", status: "done" };
  const read = vi.fn(async () => ({ task: { ...card } }));
  const updateDue = vi.fn(async (_id: string, expected: string | null, due: string | null) => {
    expect(expected).toBe("2026-11-01");
    expect(due).toBe("2026-11-02");
    card.dueDate = "2026-11-03";
    return { ok: false as const, error: { code: "due_date_conflict", currentDueDate: card.dueDate } };
  });
  const board = createWorkBoard(store, { create: vi.fn(), task: read, byKey: read, pullRequests: vi.fn(),
    projects: vi.fn().mockResolvedValue({ projects: [{ id: card.projectId }] }), updateDue }, async proposal => hypothesisIdentity(store, proposal));
  await board.linkExisting({ ...ref(p), deadlineSource: true, taskKey: card.key }, manager);
  await board.reconcile(projectId, store.config(projectId));
  expect(store.links(projectId, p.id)[0]).toMatchObject({ conflict: true, dueDate: "2026-11-03" });
  await board.reconcile(projectId, store.config(projectId));
  expect(updateDue).toHaveBeenCalledTimes(1);
  await board.resolve({ ...ref(p), taskId: card.id, prefer: "card" });
  expect(store.proposal(projectId, p.id).checkAt).toBe(Date.parse("2026-11-03T09:00:00Z"));
  expect(store.links(projectId, p.id)[0]?.conflict).toBe(false);
});

it.each(["proposed", "applied", "measuring"] as const)("allows withdrawal from %s and stops its pending wake-ups", async state => {
  const { store, ref, add, measuring, advance } = setup();
  expect(() => add({ deadlineAt: store.now() })).toThrow("future");
  const initial = add();
  const deadlineAt = store.now() + 8 * minute;
  const proposal = state === "proposed" ? initial : state === "measuring" ? measuring(initial) :
    store.transition({ ...ref(initial), transition: { state: "applied", deadlineAt, reason: "Fix deployed" } }, manager, approve(store, initial, "hypothesis"));
  if (state === "applied") {
    expect(() => store.transition({ ...ref(proposal), transition: {
      state: "measuring", reason: "Check", checkAt: deadlineAt, deadlineAt,
    } }, manager)).toThrow("before the decision deadline");
  }
  store.queue(projectId, proposal.id, proposal.obligation, "wake", proposal.deadlineAt, "decision");
  const withdrawn = store.transition({ ...ref(proposal), transition: { state: "withdrawn", reason: "Duplicate" } }, manager);
  expect(withdrawn.state).toBe("withdrawn");
  expect(() => store.update({ ...ref(withdrawn), patch: { deadlineAt } }, manager)).toThrow("Closed");
  const wire = transport();
  advance(20 * minute);
  await createSweep(store, wire).sweep();
  expect(wire.send).not.toHaveBeenCalled();
});

it("escalates the decision after resolving an escalated measurement check", async () => {
  const { store, ref, add, measuring, advance } = setup();
  const p = measuring(add());
  const wire = transport();
  const worker = createSweep(store, wire);
  advance(3 * minute);
  await worker.sweep();
  const key = (phase: "check" | "decision") => effectId(projectId, p.id, p.obligation, "ownerAsk", phase);
  const ack = { projectId, proposalId: p.id, effectId: key("check"), questionId: "question_example" };
  expect(() => store.ack(ack, other)).toThrow("responsible manager");
  expect(store.events(projectId, p.id).events.find(e => e.kind === "escalation")?.message).toContain(key("check"));
  store.measure({ ...ref(p), observation: { value: 0 } }, manager);
  expect(() => store.ack(ack, manager)).toThrow("obsolete");
  advance(7 * minute);
  await worker.sweep();
  const asks = vi.mocked(wire.send).mock.calls.map(call => call[2]).filter(body => body.includes("before calling agent_hub_ask"));
  expect(asks).toHaveLength(2);
  expect(asks[0]).toContain(key("check"));
  expect(asks[1]).toContain(key("decision"));
  expect(wire.notice).not.toHaveBeenCalled();
});

it("backs off retryable wakes, recovers uncertain sends, and rechecks an obsolete wake before delivery", async () => {
  const { store, ref, add, advance } = setup();
  const p = add();
  const wire = transport();
  vi.mocked(wire.send).mockResolvedValueOnce("retry");
  advance(minute);
  await createSweep(store, wire).sweep();
  const wake = effectId(projectId, p.id, p.obligation, "wake", "decision");
  expect(store.effect(wake)).toMatchObject({ status: "pending", next: store.now() + minute });
  advance(minute / 2);
  await createSweep(store, wire).sweep();
  expect(vi.mocked(wire.send).mock.calls.filter(call => call[2].includes(wake))).toHaveLength(1);
  advance(minute / 2);
  await createSweep(store, wire).sweep();
  expect(store.effect(wake)?.status).toBe("sent");

  const crashed = add();
  const inFlight = store.queue(projectId, crashed.id, crashed.obligation, "wake", crashed.deadlineAt, "decision");
  store.claim(inFlight.id);
  const restarted = createSweep(store, wire);
  restarted.recovery();
  expect(store.effect(inFlight.id)?.status).toBe("uncertain");
  expect(store.events(projectId, crashed.id).events[0]?.message).toContain(inFlight.id);

  const obsolete = add();
  advance(minute);
  const obsoleteWake = effectId(projectId, obsolete.id, obsolete.obligation, "wake", "decision");
  vi.mocked(wire.send).mockImplementation(async (_project, _manager, message, wanted) => {
    if (!message.includes(obsoleteWake)) return "sent";
    store.update({ ...ref(obsolete), patch: { deadlineAt: store.now() + 5 * minute } }, manager);
    expect(wanted()).toBe(false);
    return "obsolete";
  });
  await restarted.sweep();
  expect(store.effect(obsoleteWake)?.status).toBe("failed");
  expect(vi.mocked(wire.send).mock.calls.some(call => call[2].includes(inFlight.id))).toBe(false);
});

it("keeps observations and concurrent edits when a Work Board date changes", async () => {
  const { store, add, ref, measuring } = setup();
  store.setConfig(projectId, "boardProject", "board_example");
  const p = measuring(add(), Date.parse("2026-11-02T09:00:00Z"), Date.parse("2026-11-09T09:00:00Z"));
  let card = { projectId: "board_example", id: "task_example", key: "EXA-1", dueDate: "2026-11-01", status: "done" };
  const byKey = vi.fn(async () => ({ task: { ...card } }));
  const task = vi.fn(async () => ({ task: { ...card } }));
  const updateDue = vi.fn<ReturnType<typeof workBoardApi>["updateDue"]>(async (_id, expected, due) => {
    expect(expected).toBe("2026-11-01");
    card = { ...card, dueDate: due! };
    return { ok: true, task: { ...card } };
  });
  const board = createWorkBoard(store, { create: vi.fn(), task, byKey, pullRequests: vi.fn(),
    projects: vi.fn().mockResolvedValue({ projects: [{ id: card.projectId }] }), updateDue }, async proposal => hypothesisIdentity(store, proposal));
  await board.linkExisting({ ...ref(p), taskKey: card.key, deadlineSource: true }, manager);
  await board.reconcile(projectId, store.config(projectId));
  expect(card.dueDate).toBe("2026-11-02");

  card.dueDate = "2026-11-03";
  task.mockImplementationOnce(async () => {
    const measured = store.measure({ ...ref(p), observation: { value: 0 } }, manager);
    store.update({ ...ref(measured), patch: { title: "An updated proposal title" } }, manager);
    return { task: { ...card } };
  });
  await board.reconcile(projectId, store.config(projectId));
  const edit = store.proposal(projectId, p.id);
  expect(edit).toMatchObject({ checkAt: Date.parse("2026-11-03T09:00:00Z"), title: "An updated proposal title", revision: p.revision + 3 });
  expect(store.measured(projectId, p.id)).toBe(true);
  expect(() => store.transition({ ...ref(edit), transition: { state: "kept", reason: "Observed target" } }, "BB client"))
    .toThrow("independent approval");
  approve(store, edit, "hypothesis");
  expect(store.transition({ ...ref(edit), transition: { state: "kept", reason: "Observed target" } }, "BB client",
    approve(store, edit, "result"), hypothesisIdentity(store, edit)).state).toBe("kept");
});

it("uses the mapped Done status, keeps applied proposals on reopen, and rejects invalid links", async () => {
  const { store, add, ref } = setup();
  store.setConfig(projectId, "boardProject", "board_example");
  const p = add();
  const card = { projectId: "board_example", id: "task_example", key: "EXA-1", dueDate: null, status: "complete" };
  const task = vi.fn(async () => ({ task: { ...card } }));
  const byKey = vi.fn(async () => ({ task: { ...card } }));
  byKey.mockResolvedValueOnce({ task: { ...card, projectId: "board_other" } });
  const board = createWorkBoard(store, { create: vi.fn(), task, byKey,
    pullRequests: vi.fn().mockResolvedValue({ links: [] }),
    projects: vi.fn().mockResolvedValue({ projects: [{ id: card.projectId, workflowPolicy: { doneStatus: "complete" } }] }),
    updateDue: vi.fn() }, async proposal => hypothesisIdentity(store, proposal));
  const link = { ...ref(p), taskKey: card.key, deadlineSource: true };
  await expect(board.linkExisting(link, manager)).rejects.toThrow("outside");
  await board.linkExisting(link, manager);
  byKey.mockResolvedValueOnce({ task: { ...card, id: "task_other", key: "EXA-2" } });
  await expect(board.linkExisting({ ...link, taskKey: "EXA-2" }, manager)).rejects.toThrow("already has");
  card.status = "todo";
  approve(store, p, "hypothesis");
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, p.id).state).toBe("proposed");
  card.status = "complete";
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, p.id).state).toBe("applied");
  card.status = "todo";
  await board.reconcile(projectId, store.config(projectId));
  expect(store.proposal(projectId, p.id).state).toBe("applied");
  expect(store.links(projectId, p.id)[0]?.status).toBe("todo");
});

it("skips occurrences covered at cutover and exposes an unfinished prior run without overlapping it", async () => {
  const { store, setTime } = setup();
  store.setConfig(projectId, "scheduleSkill", "example-review");
  store.setConfig(projectId, "scheduleCoveredThrough", "2026-10-30");
  store.setConfig(projectId, "scheduleEnabled", true);
  const wire = transport();
  const sweep = createSweep(store, wire);
  await sweep.sweep();
  expect(wire.send).not.toHaveBeenCalled();
  setTime(Date.parse("2026-10-31T02:00:00Z"));
  await sweep.sweep();
  const runs = () => store.listRuns(methods["run.list"].input.parse({ projectId })).items;
  expect(runs()[0]).toMatchObject({ occurrence: "2026-10-31", status: "sent", delayed: false });
  setTime(Date.parse("2026-11-01T02:00:00Z"));
  await createSweep(store, wire).sweep();
  expect(runs()).toHaveLength(1);
  expect(runs()[0]?.delayed).toBe(true);
  expect(() => store.finishRun({ projectId, runId: runs()[0]!.id, status: "failed" }, "BB client")).toThrow("manager thread");
  store.finishRun({ projectId, runId: runs()[0]!.id, status: "failed", note: "Previous manager stopped" }, "Local operator");
  await sweep.sweep();
  expect(runs().map(r => r.occurrence)).toEqual(["2026-11-01", "2026-10-31"]);
});

it("rejects command timeouts, oversized output, nonzero exits and relative executables", async () => {
  for (const settings of [
    { file: "/bin/sleep", cwd: "/tmp", args: ["4"], timeoutMs: 100 },
    { file: "/usr/bin/yes", cwd: "/tmp" },
    { file: "/usr/bin/false", cwd: "/tmp" },
    { file: "printf", cwd: "/tmp", args: ["0"] },
  ]) {
    await expect(measureCommand(JSON.stringify({ example: settings }), "example")).rejects.toThrow();
  }
});

it("applies display revisions by project and keeps the existing config body readable", () => {
  const { db, store } = setup();
  const baseline = db.prepare("SELECT body FROM config WHERE project=?").get(projectId);
  const defaults = boardStates.map(id => ({ id, name: id, visible: true, icon: "default", color: "default" }));
  const renamed = defaults.map(column => column.id === "measuring" ? { ...column, name: "  Collecting evidence  ", visible: false } : column);
  const first = store.boardDisplay(projectId), second = store.boardDisplay(projectId);
  expect(first).toEqual({ revision: 0, columns: null });
  expect(store.setBoardDisplay(projectId, { expectedRevision: first.revision, columns: renamed })).toMatchObject({
    ok: true, revision: 1,
  });
  const saved = store.boardDisplay(projectId);
  expect(saved.columns?.[2]).toMatchObject({ id: "measuring", name: "Collecting evidence", visible: false });
  for (const columns of [defaults, null]) {
    expect(store.setBoardDisplay(projectId, { expectedRevision: second.revision, columns })).toEqual({
      ok: false, code: "board_display_conflict", current: saved,
    });
  }
  expect(store.boardDisplay("proj_other")).toEqual({ revision: 0, columns: null });
  expect(db.prepare("SELECT body FROM config WHERE project=?").get(projectId)).toEqual(baseline);
  db.exec(boardDisplayMigration);
  const reloaded = createStore(db).boardDisplay(projectId);
  expect(reloaded).toEqual(saved);
  expect(store.setBoardDisplay(projectId, { expectedRevision: reloaded.revision, columns: null }))
    .toEqual({ ok: true, revision: 2, columns: null });
  expect(store.setBoardDisplay(projectId, { expectedRevision: 0, columns: defaults })).toMatchObject({ ok: false });
});

it("validates fixed status IDs, palette, Unicode names and stored text", () => {
  const { store } = setup();
  const defaults = boardStates.map(id => ({ id, name: id, visible: true, icon: "default", color: "default" }));
  const replace = (value: Record<string, unknown>) => [{ ...defaults[0], ...value }, ...defaults.slice(1)];
  for (const columns of [
    defaults.slice(1), replace({ id: "applied" }), replace({ id: "unknown" }),
    replace({ icon: "UnknownIcon" }), replace({ color: "#fff" }), replace({ name: " " }),
    replace({ name: "a".repeat(65) }), replace({ name: "  ＡＰＰＬＩＥＤ " }),
    replace({ name: "Status\n" }), replace({ name: "Sta\u202etus" }), replace({ visible: null }),
  ]) {
    expect(() => store.setBoardDisplay(projectId, { expectedRevision: 0, columns })).toThrow();
  }
  expect(() => store.setBoardDisplay(projectId, { expectedRevision: 0, columns: replace({ name: "-----BEGIN PRIVATE KEY-----" }) }))
    .toThrow("detected");
  expect(store.boardDisplay(projectId).revision).toBe(0);
});

it("counts hidden Measuring proposals with the list filters and preserves their deadlines", () => {
  const { store, add, measuring, advance } = setup();
  const p = measuring(add());
  measuring(add({ managerId: other }));
  advance(2 * minute);
  const columns = boardStates.map(id => ({ id, name: id, icon: "default", color: "default", visible: id !== "measuring" }));
  store.setBoardDisplay(projectId, { expectedRevision: 0, columns });
  const page = methods.list.input.parse({ projectId, state: "measuring", managerId: manager, overdue: true, limit: 1 });
  expect(store.list(page)).not.toHaveProperty("total");
  expect(store.list({ ...page, withTotal: true })).toMatchObject({
    total: 1, items: [{ overdue: true, proposal: { id: p.id, state: "measuring", checkAt: p.checkAt, deadlineAt: p.deadlineAt } }],
  });
  expect(store.list({ ...page, withTotal: true, offset: 1 })).toMatchObject({ total: 1, items: [] });
});

it("gates Applied on the approved content and records changes requested and Russian feedback", () => {
  const { store, add } = setup();
  const p = add({ links: ["https://example.com/b", "https://example.com/a"] });
  const applying = { state: "applied" as const, deadlineAt: store.now() + 20 * minute, reason: "Fix deployed" };
  expect(() => store.transition({ ...ref(p), transition: applying }, manager)).toThrow("independent approval");
  const first = requestReview(store, p, "hypothesis");
  const verdict = { projectId, proposalId: p.id, stage: "hypothesis" as const, version: first.version,
    generation: first.generation, verdict: "changes_requested" as const, feedback: "Уточните способ измерения" };
  expect(() => store.reviews.decide(verdict, manager, identity(store, p))).toThrow("assigned reviewer");
  expect(store.reviews.decide(verdict, reviewer, identity(store, p))).toMatchObject({ feedback: verdict.feedback });
  expect(() => store.reviews.decide(verdict, reviewer, identity(store, p))).toThrow("no longer pending");
  const revised = store.update({ ...ref(p), patch: { hypothesis: "Use a named owner and verify the results weekly" } }, manager);
  const ticket = approve(store, revised, "hypothesis");
  const rescheduled = store.update({ ...ref(revised), patch: {
    deadlineAt: store.now() + 8 * minute, links: [...revised.links].reverse(), metric: { ...revised.metric },
  } }, manager);
  expect(store.reviews.summary(rescheduled).hypothesis).toEqual({ version: 2, status: "approved" });
  expect(store.transition({ ...ref(rescheduled), transition: applying }, manager, ticket).state).toBe("applied");
  expect(store.reviews.approval(rescheduled, "hypothesis")?.version).toBe(2);
});

it("allows a participant's child and refuses direct conflicts when assigning a pending review", () => {
  const { db, store, add } = setup();
  const author = "thr_author";
  const initial = add({}, author);
  const p = store.insertProposal(methods["proposal.add"].input.parse({
    projectId, entryId: initial.entryId, proposal: {
      title: "Check the reminder", hypothesis: initial.hypothesis, metric, deadlineAt: initial.deadlineAt,
      rollbackCondition: initial.rollbackCondition,
    },
  }), manager);
  const child = "thr_child", participant = "thr_participant", executor = "thr_executor";
  store.reviews.participant(p, participant);
  db.prepare("INSERT INTO proposal_review_ancestry VALUES (?,?)").run(child, participant);
  const assign = (reviewerId: string, generation = 0) => ({
    ...ref(p), reviewerId, generation, reason: "Independent reviewer",
  });
  for (const candidate of [manager, author, participant]) {
    expect(() => store.reviews.assign(assign(candidate), manager, identity(store, p, candidate))).toThrow("independent");
  }
  expect(() => store.reviews.assign(assign(executor), manager, { ...identity(store, p, executor), executors: [executor] }))
    .toThrow("independent");
  const first = requestReview(store, p, "hypothesis", child);
  expect(first).toMatchObject({ reviewerId: child, status: "pending" });
  expect(() => store.reviews.assign(assign(replacement, first.generation), other, identity(store, p, replacement)))
    .toThrow("manager thread");
  const changed = store.reviews.assign(assign(replacement, first.generation), manager, identity(store, p, replacement));
  expect(changed.hypothesis).toEqual({ version: 2, status: "pending" });
  expect(store.reviews.rounds(p).find(round => round.version === 1)?.status).toBe("superseded");
  expect(() => store.reviews.decide({ projectId, proposalId: p.id, stage: "hypothesis", version: first.version,
    generation: first.generation, verdict: "approved", feedback: "Old reviewer" }, child, identity(store, p, child)))
    .toThrow("no longer pending");
  const second = add();
  expect(requestReview(store, second, "hypothesis", replacement)).toMatchObject({
    reviewerId: replacement, proposalId: second.id, version: 1,
  });
});

it("pins manual observations and requires a new hypothesis and result after a substantive edit", () => {
  const { store, add, measuring } = setup();
  const started = measuring(add());
  const manual = { note: "The checklist was followed for the full week.", evidence: ["https://example.com/evidence"] };
  const p = store.measure({ ...ref(started), observation: manual }, manager);
  const ticket = approve(store, p, "result");
  const first = store.reviews.approval(p, "result");
  expect(first?.snapshot).toMatchObject({ stage: "result", observations: [{ observation: manual }] });
  const additional = store.measure({ ...ref(p), observation: { value: 1 } }, manager);
  expect(store.reviews.approval(additional, "result")?.snapshot).toEqual(first?.snapshot);
  const replaced = requestReview(store, additional, "result");
  expect(replaced).toMatchObject({ version: 2, status: "pending" });
  expect(replaced.snapshot.stage === "result" && replaced.snapshot.observations).toHaveLength(2);
  expect(store.reviews.decide({ projectId, proposalId: p.id, stage: "result", version: replaced.version,
    generation: replaced.generation, verdict: "changes_requested", feedback: "Explain the extra missed check" },
  reviewer, identity(store, p), hypothesisIdentity(store, additional))).toMatchObject({ status: "changes_requested" });
  expect(() => store.transition({ ...ref(additional), transition: { state: "kept", reason: "Keep fix" } }, manager,
    ticket, hypothesisIdentity(store, additional))).toThrow("independent approval");
  const changed = store.update({ ...ref(additional), patch: { rollbackCondition: "Revert if another checklist is missed" } }, manager);
  expect(changed.state).toBe("measuring");
  expect(store.reviews.summary(changed).hypothesis?.status).toBe("superseded");
  expect(store.reviews.summary(changed).result?.status).toBe("superseded");
  expect(() => requestReview(store, changed, "result")).toThrow("independent approval");
  approve(store, changed, "hypothesis");
  const kept = store.transition({ ...ref(changed), transition: { state: "kept", reason: "Keep fix" } }, manager,
    approve(store, changed, "result"), hypothesisIdentity(store, changed));
  expect(kept.state).toBe("kept");
});

it("sends pending review requests, retries known delivery failures and escalates once", async () => {
  const { store, add, advance } = setup();
  const p = add();
  const request = requestReview(store, p, "hypothesis");
  const send = vi.fn<Transport["send"]>().mockResolvedValue("sent")
    .mockResolvedValueOnce("retry").mockResolvedValueOnce("unreachable");
  const wire = transport({ send });
  await deliverReviews(store, wire, async () => true);
  expect(store.reviews.latest(p, "hypothesis")?.delivery).toBe("queued");
  await deliverReviews(store, wire, async () => true);
  expect(send).toHaveBeenCalledTimes(1);
  advance(minute);
  await deliverReviews(store, wire, async () => false);
  await deliverReviews(store, wire, async () => false);
  expect(store.reviews.latest(p, "hypothesis")).toMatchObject({ delivery: "unreachable", status: "pending" });
  expect(wire.notice).not.toHaveBeenCalled();
  const reminders = send.mock.calls.filter(([, thread]) => thread === manager).map(([, , message]) => message);
  expect(reminders).toEqual([expect.stringMatching(/^Proposal reviewer needs attention\./),
    expect.stringMatching(/^Proposal review is overdue\./)]);
  store.reviews.assign({ ...ref(p), reviewerId: replacement, generation: request.generation, reason: "Reviewer archived" },
    manager, identity(store, p, replacement));
  const active = transport();
  await deliverReviews(store, active, async () => true);
  // The new request, then the overdue reminder of the new version to the manager.
  expect(vi.mocked(active.send).mock.calls.map(([, thread]) => thread)).toEqual([replacement, manager]);
  expect(active.send).toHaveBeenCalledWith(projectId, replacement, expect.stringContaining("hypothesis v2"), expect.any(Function));
});

it("falls back to the Work Board manager for a review reminder and does not repeat it", async () => {
  const { store, add, advance } = setup();
  const p = add();
  requestReview(store, p, "hypothesis");
  await deliverReviews(store, transport(), async () => true);
  advance(24 * 60 * minute);
  const gone = transport({ send: vi.fn<Transport["send"]>(async (_project, thread) => thread === manager ? "unreachable" : "sent") });
  await deliverReviews(store, gone, async () => true);
  expect(gone.send).toHaveBeenCalledTimes(1);
  await deliverReviews(store, gone, async () => true, async () => other);
  await deliverReviews(store, gone, async () => true, async () => other);
  expect(vi.mocked(gone.send).mock.calls.map(([, thread]) => thread)).toEqual([manager, manager, other]);
  expect(gone.notice).not.toHaveBeenCalled();

});

it.each(["verdict", "version"] as const)("sends no review reminder when a new %s lands before delivery", async change => {
  const { store, add, ref } = setup();
  const p = add();
  const round = requestReview(store, p, "hypothesis");
  await deliverReviews(store, transport(), async () => true);
  const delivered: string[] = [];
  const late = transport({ send: vi.fn<Transport["send"]>(async (_project, thread, _message, wanted) => {
    if (change === "verdict") approve(store, p, "hypothesis");
    else store.reviews.assign({ ...ref(p), reviewerId: replacement, generation: round.generation, reason: "New reviewer" },
      manager, identity(store, p, replacement));
    if (!wanted()) return "obsolete";
    delivered.push(thread);
    return "sent";
  }) });
  await deliverReviews(store, late, async () => false);
  expect(late.send).toHaveBeenCalledTimes(1);
  expect(delivered).toEqual([]);
});

it("retires pending reviews on emergency revert and rejects a late verdict", () => {
  const { store, add, measuring } = setup();
  const m = measuring(add());
  const p = store.measure({ ...ref(m), observation: { value: 4 } }, manager);
  const round = requestReview(store, p, "result");
  const reverted = store.transition({ ...ref(p), transition: { state: "reverted", reason: "Unexpected side effect", override: true } }, other);
  expect(store.events(projectId, p.id).events[0]).toMatchObject({ actor: other, state: "reverted" });
  expect(store.reviews.latest(reverted, "result")?.status).toBe("superseded");
  expect(() => store.reviews.decide({ projectId, proposalId: p.id, stage: "result",
    version: round.version, generation: round.generation, verdict: "approved", feedback: "Late" },
  reviewer, identity(store, p), hypothesisIdentity(store, p))).toThrow("no longer pending");
  expect(store.reviews.pending()).toEqual([]);
  expect(store.proposal(projectId, p.id).state).toBe("reverted");
});

it("upgrades existing experiments without changing their proposal bodies or requiring retrospective approval", () => {
  const { store, add, db, measuring } = setup();
  const p = measuring(add());
  const body = db.prepare("SELECT body FROM proposals WHERE project=? AND id=?").get(projectId, p.id);
  const previous = new Database(":memory:");
  database.push(previous);
  previous.exec(versionOne);
  previous.exec(boardDisplayMigration);
  const display = createStore(previous).setBoardDisplay(projectId, {
    expectedRevision: 0,
    columns: boardStates.map(id => ({ id, name: id, icon: "default", color: "default", visible: id !== "measuring" })),
  });
  const rows = db.prepare("SELECT * FROM entries").all() as Record<string, unknown>[];
  for (const row of rows) previous.prepare("INSERT INTO entries VALUES (@project,@id,@body)").run(row);
  previous.prepare("INSERT INTO proposals VALUES (@project,@id,@state,@manager,@updated,@deadline,@check_at,@metric_key,@body)")
    .run(db.prepare("SELECT * FROM proposals WHERE id=?").get(p.id));
  previous.exec(reviewMigration);
  previous.exec(entryEditMigration);
  previous.exec(boardManagerMigration);
  const upgraded = createStore(previous, store.now);
  expect(display.ok).toBe(true);
  expect(upgraded.boardDisplay(projectId)).toMatchObject({ revision: 1, columns: expect.arrayContaining([
    expect.objectContaining({ id: "measuring", visible: false }),
  ]) });
  expect(previous.prepare("SELECT body FROM proposals WHERE project=? AND id=?").get(projectId, p.id)).toEqual(body);
  expect(upgraded.reviews.summary(p)).toMatchObject({ legacy: true, hypothesis: null });
  const measured = upgraded.measure({ ...ref(p), observation: { note: "Verified with the checklist", evidence: ["https://example.com/check"] } }, manager);
  expect(() => upgraded.transition({ ...ref(measured), transition: { state: "kept", reason: "Keep" } }, manager)).toThrow("independent approval");
  previous.exec(reviewMigration);
  approve(upgraded, measured, "result");
  const translation = upgraded.updateEntry({ projectId, entryId: p.entryId, revision: 1, translation: true,
    patch: { gap: "La lista no tenía responsable" } }, manager);
  confirmEntry(upgraded, p.entryId, translation.revision, [upgraded.proposal(projectId, p.id)]);
  const current = upgraded.proposal(projectId, p.id);
  expect(upgraded.reviews.summary(current)).toMatchObject({ legacy: false, result: { status: "superseded" } });
  expect(() => requestReview(upgraded, current, "result")).toThrow("independent approval");
  expect(upgraded.measured(projectId, p.id)).toBe(true);
  const renewed = approve(upgraded, current, "hypothesis");
  expect(upgraded.transition({ ...ref(current), transition: { state: "kept", reason: "Keep" } }, manager,
    approve(upgraded, current, "result"), renewed).state).toBe("kept");
});

it("ignores obsolete delivery callbacks and recovers an interrupted send without repeating it", async () => {
  const { store, add } = setup();
  const p = add();
  const first = requestReview(store, p, "hypothesis");
  const inFlight = transport({ send: vi.fn<Transport["send"]>(async (_project, _thread, _message, wanted) => {
    store.reviews.assign({ ...ref(p), reviewerId: replacement, generation: first.generation, reason: "New reviewer" },
      manager, identity(store, p, replacement));
    expect(wanted()).toBe(false);
    return "obsolete";
  }) });
  await deliverReviews(store, inFlight, async () => true);
  const round = store.reviews.latest(p, "hypothesis")!;
  expect(round).toMatchObject({ version: 2, delivery: "queued", reviewerId: replacement });
  store.reviews.save({ ...round, delivery: "sending" });
  store.reviews.recover();
  const next = transport();
  await deliverReviews(store, next, async () => true);
  expect(store.reviews.latest(p, "hypothesis")?.delivery).toBe("uncertain");
  expect(next.send).toHaveBeenCalledExactlyOnceWith(projectId, manager,
    expect.stringContaining("Proposal reviewer needs attention"), expect.any(Function));
  expect(next.notice).not.toHaveBeenCalled();
});

it("withdraws obsolete review reminders and falls back to a notice when the linked fix is completed again", async () => {
  const { store, add } = setup();
  const p = add();
  const card = { taskId: "task_example", key: "EXA-1", status: "Done", deadlineSource: false,
    dueDate: null, syncedCheckAt: null, syncedDueDate: null, conflict: false };
  store.saveLink(p, card);
  const reminder = () => store.queue(projectId, p.id, p.obligation, "manager", store.now(), "review");
  const first = reminder();
  const wire = transport({ send: vi.fn<Transport["send"]>().mockResolvedValue("unreachable") });
  const sweep = createSweep(store, wire);
  store.saveLink(p, { ...card, status: "todo" });
  await sweep.sweep();
  expect(wire.send).not.toHaveBeenCalled();
  expect(store.effect(first.id)).toBeUndefined();

  store.saveLink(p, card);
  expect(reminder().inserted).toBe(1);
  await sweep.sweep();
  await sweep.sweep();
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledTimes(1);
  expect(wire.notice).toHaveBeenCalledOnce();
  expect(wire.notice).toHaveBeenCalledWith(expect.objectContaining({
    threadId: manager, title: "Linked fix is waiting for review", markdown: expect.stringContaining("independent hypothesis approval"),
    actions: noticeActions,
  }));
  store.saveLink(p, { ...card, status: "todo" });
  const tickId = effectId(projectId, p.id, p.obligation, "ownerNotice", "review");
  const act = createNoticeActionHandler(store, sweep.ownerNoticeApplicable, wire.managerStatus);
  await expect(act({ projectId, tickId, noticeId: "notice_" + tickId, source: "process-journal",
    action: "withdraw", attemptId: randomUUID(), value: "The fix is done." })).resolves.toMatchObject({
    ok: false, message: expect.stringContaining("stale"),
  });
  expect(store.proposal(projectId, p.id)).toEqual(p);
});

it("opens a fresh review on reassignment while preserving the approval of a previous lifecycle stage", () => {
  const { store, add, measuring } = setup();
  const p = add();
  approve(store, p, "hypothesis");
  const assign = (proposal: Proposal) => ({
    ...ref(proposal), reviewerId: replacement, reason: "Replacement reviewer", generation: 1,
  });
  const changed = store.reviews.assign(assign(p), manager, identity(store, p, replacement));
  expect(changed.hypothesis).toEqual({ version: 2, status: "pending" });
  expect(store.reviews.rounds(p).find(round => round.version === 1)).toMatchObject({
    verdict: "approved", status: "superseded",
  });

  const applied = measuring(add());
  const observed = store.measure({ ...ref(applied), observation: { value: 0 } }, manager);
  approve(store, observed, "result");
  const next = store.reviews.assign(assign(observed), manager, identity(store, observed, replacement));
  expect(next.hypothesis).toEqual({ version: 1, status: "approved" });
  expect(next.result).toEqual({ version: 2, status: "pending" });
});

it("keeps measuring date edits in the journal until Work Board reconciles them", async () => {
  const { store, add, ref, measuring } = setup();
  store.setConfig(projectId, "boardProject", "board_example");
  const at = (day: number) => Date.UTC(2026, 10, day, 9);
  const p = measuring(add(), at(2), at(9));
  const card = { projectId: "board_example", id: "task_example", key: "EXA-1", dueDate: "2026-11-02", status: "done" };
  const read = vi.fn(async () => ({ task: { ...card } }));
  const updateDue = vi.fn<ReturnType<typeof workBoardApi>["updateDue"]>(async (_id, _expected, date) => {
    card.dueDate = date!;
    return { ok: true, task: { ...card } };
  });
  const board = createWorkBoard(store, { create: vi.fn(), task: read, byKey: read, pullRequests: vi.fn(),
    projects: vi.fn().mockResolvedValue({ projects: [{ id: card.projectId }] }), updateDue }, async () => undefined);
  await board.linkExisting({ ...ref(p), deadlineSource: true, taskKey: card.key }, manager);
  await board.reconcile(projectId, store.config(projectId));
  const observed = store.measure({ ...ref(p), observation: { note: "Measurement recorded" } }, manager);
  const oldWake = store.queue(projectId, p.id, observed.obligation, "wake", store.now(), "decision").id;

  const moved = store.update({ ...ref(observed), patch: { checkAt: at(3) } }, manager);
  expect(moved.obligation).toBe(observed.obligation + 1);
  expect(store.measured(projectId, p.id)).toBe(true);
  expect(store.reviews.approval(moved, "hypothesis")?.status).toBe("approved");
  expect(updateDue).not.toHaveBeenCalled();
  const wire = transport();
  await createSweep(store, wire).sweep();
  expect(wire.send).not.toHaveBeenCalled();
  expect(store.effect(oldWake)?.status).toBe("failed");
  await board.reconcile(projectId, store.config(projectId));
  expect(updateDue).toHaveBeenCalledExactlyOnceWith(card.id, "2026-11-02", "2026-11-03");

  const revised = store.update({ ...ref(moved), patch: { checkAt: at(4) } }, manager);
  card.dueDate = "2026-11-05";
  await board.reconcile(projectId, store.config(projectId));
  expect(store.links(projectId, p.id)[0]).toMatchObject({ conflict: true, dueDate: "2026-11-05" });
  expect(updateDue).toHaveBeenCalledTimes(1);
  expect(store.proposal(projectId, p.id).checkAt).toBe(at(4));
  expect(() => store.update({ ...ref(revised), patch: { checkAt: at(9) } }, manager)).toThrow(/before the decision deadline/i);
});

it("records an entry without a proposal and defaults incident-only mode off for stored legacy config", () => {
  const { db, store } = setup();
  expect(store.config(projectId).incidentOnly).toBe(false);
  db.prepare("UPDATE config SET body=json_remove(body,'$.incidentOnly') WHERE project=?").run(projectId);
  expect(store.config(projectId).incidentOnly).toBe(false);
  const { entry, proposal } = store.addEntry(methods["entry.add"].input.parse({ projectId, title: "Skipped check",
    failure: "One check was skipped", gap: "The checklist had no owner", links: ["https://example.com/incident"] }), manager);
  expect(proposal).toBeNull();
  expect(store.listEntries({ projectId, limit: 25, offset: 0, unproposed: true }).items).toEqual([entry]);
  store.setConfig("proj_second", "incidentOnly", true);
  expect(store.config("proj_second").incidentOnly).toBe(true);
  expect(store.config(projectId).incidentOnly).toBe(false);
});

it("enables incident-only mode without a manager but keeps the schedule validation", () => {
  const { store } = setup();
  const second = "proj_second";
  store.setConfig(second, "incidentOnly", true);
  expect(store.setConfig(second, "enabled", true)).toBe(true);
  expect(() => store.setConfig(second, "scheduleEnabled", true)).toThrow("scheduled skill");
  expect(() => store.setConfig("proj_third", "enabled", true)).toThrow("default manager");
  expect(() => store.setConfig(second, "incidentOnly", false)).toThrow("default manager");
  store.setConfig(second, "defaultManager", null);
  expect(store.config(second)).toMatchObject({ enabled: true, incidentOnly: true, defaultManager: null });
  expect(store.config(projectId)).toMatchObject({ enabled: true, incidentOnly: false });

  const linked = "proj_linked";
  store.setConfig(linked, "managers", [manager]);
  store.setConfig(linked, "defaultManager", manager);
  store.setConfig(linked, "enabled", true);
  expect(() => store.setConfig(linked, "defaultManager", null)).toThrow("default manager");
  expect(store.setConfig(linked, "defaultManager", null, true)).toBeNull();
  expect(store.setConfig(linked, "managers", [], true)).toEqual([]);
  expect(() => store.setConfig(linked, "boardProject", null, false)).toThrow("default manager");
  expect(store.addEntry(methods["entry.add"].input.parse({
    projectId: linked, title: "Linked fallback", failure: "No local default", gap: "Uses board manager",
    proposal: { title: "Use board manager", hypothesis: "Fallback assigns board manager",
      deadlineAt: store.now() + minute, metric, rollbackCondition: "None" },
  }), other, replacement).proposal!.managerId).toBe(replacement);
});

const incident = (store: ReturnType<typeof createStore>) => store.setConfig(projectId, "incidentOnly", true);
const applying = (store: ReturnType<typeof createStore>) =>
  ({ state: "applied" as const, deadlineAt: store.now() + 20 * minute, reason: "Owner approved goal EXA-1" });

it("creates records in incident-only mode only from a configured manager thread", () => {
  const { store, add } = setup();
  const entry = { projectId, title: "Skipped check", failure: "One check was skipped", gap: "No owner" };
  const input = (proposal?: object) => methods["entry.add"].input.parse({ ...entry, ...(proposal ? { proposal } : {}) });
  expect(store.addEntry(input(), "thr_stranger").entry.createdBy).toBe("thr_stranger");
  const existing = add();
  incident(store);
  for (const actor of ["thr_stranger", "Local operator", "BB client", "Plugin example"]) {
    expect(() => store.addEntry(input(), actor)).toThrow("configured manager");
    expect(() => store.addEntry(input({ title: "Assign owner", hypothesis: "Helps", rollbackCondition: "Wrong",
      deadlineAt: store.now() + minute, metric }), actor)).toThrow("configured manager");
    expect(() => store.insertProposal({ projectId, entryId: existing.entryId, proposal: { title: "Second", hypothesis: "Helps",
      rollbackCondition: "Wrong", deadlineAt: store.now() + minute, metric, links: [] } }, actor)).toThrow("configured manager");
  }
  expect(store.addEntry(input(), manager).proposal).toBeNull();
  expect(add({ title: "Created by a manager" }, other).title).toBe("Created by a manager");
  store.setConfig(projectId, "enabled", false);
  expect(store.addEntry(input(), "thr_stranger").entry.createdBy).toBe("thr_stranger");
});

it.each(["kept", "reverted"] as const)("moves an owner-approved proposal to %s without review rounds and keeps its audit", end => {
  const { store, add } = setup();
  incident(store);
  const p = add();
  const applied = store.transition({ ...ref(p), transition: applying(store) }, manager);
  const measuring = store.transition({ ...ref(applied), transition: { state: "measuring", reason: "Check results",
    checkAt: store.now() + minute, deadlineAt: store.now() + 10 * minute } }, manager);
  expect(() => store.transition({ ...ref(measuring), transition: { state: end, reason: "No data" } }, manager)).toThrow("measurement");
  const observed = store.measure({ ...ref(measuring), observation: { note: "Zero missed checks" } }, manager);
  expect(store.transition({ ...ref(observed), transition: { state: end, reason: "Owner approved result EXA-1" } }, manager).state).toBe(end);
  expect(store.reviews.summary(p)).toMatchObject({ hypothesis: null, result: null });
  expect(store.events(projectId, p.id).events.filter(event => event.kind === "transition").map(event => [event.actor, event.message]))
    .toEqual(expect.arrayContaining([[manager, "Owner approved goal EXA-1"], [manager, "Owner approved result EXA-1"]]));
});

it.each([
  ["another listed manager", (_store: ReturnType<typeof createStore>) => other],
  ["a non-manager thread", () => "thr_stranger"],
  ["the BB client", () => "BB client"],
  ["a manager removed from the configuration", (store: ReturnType<typeof createStore>) => {
    store.setConfig(projectId, "defaultManager", other);
    store.setConfig(projectId, "managers", [other]);
    return manager;
  }],
  ["full mode", (store: ReturnType<typeof createStore>) => { store.setConfig(projectId, "incidentOnly", false); return manager; }],
  ["a disabled project", (store: ReturnType<typeof createStore>) => { store.setConfig(projectId, "enabled", false); return manager; }],
])("still requires the hypothesis approval for %s", (_name, prepare) => {
  const { store, add } = setup();
  incident(store);
  const p = add();
  const actor = prepare(store);
  expect(() => store.transition({ ...ref(p), transition: applying(store) }, actor)).toThrow("independent approval");
});

it("keeps the pending-translation guard for an own-manager transition", () => {
  const { store, add } = setup();
  incident(store);
  const p = add();
  store.updateEntry({ projectId, entryId: p.entryId, revision: 1, patch: { gap: "Lista sin responsable" }, translation: true }, manager);
  expect(() => store.transition({ ...ref(store.proposal(projectId, p.id)), transition: applying(store) }, manager)).toThrow("translation");
});

it("stages only deadline wakes and checks in incident-only mode and keeps queued forbidden effects pending", async () => {
  const { db, store, add, advance } = setup();
  const p = add();
  incident(store);
  const queued = (kind: Parameters<typeof store.queue>[3], phase: Parameters<typeof store.queue>[5]) =>
    store.queue(projectId, p.id, p.obligation, kind, store.now(), phase).id;
  const forbidden = [queued("manager", "decision"), queued("ownerNotice", "decision"), queued("wake", "review")];
  const wire = transport();
  const sweep = createSweep(store, wire);
  advance(5 * minute);
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledExactlyOnceWith(projectId, manager, expect.stringContaining("deadline has arrived"), expect.any(Function));
  expect(wire.notice).not.toHaveBeenCalled();
  expect(forbidden.map(id => store.effect(id)?.status)).toEqual(["pending", "pending", "pending"]);
  expect(db.prepare("SELECT COUNT(*) AS count FROM effects WHERE kind IN ('manager','ownerAsk','ownerNotice')").get()).toEqual({ count: 2 });
  store.setConfig(projectId, "incidentOnly", false);
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledWith(projectId, manager, expect.stringContaining("is overdue"), expect.any(Function));
  expect(store.effect(forbidden[0]!)?.status).toBe("sent");
});

it("keeps a proposal's work for later while its manager is not configured in incident-only mode", async () => {
  const { db, store, add, advance } = setup();
  const p = add({ managerId: other });
  store.setConfig(projectId, "managers", [manager]);
  incident(store);
  const wire = transport();
  const sweep = createSweep(store, wire);
  const wake = effectId(projectId, p.id, p.obligation, "wake", "decision");
  advance(2 * minute);
  await sweep.sweep();
  expect(wire.send).not.toHaveBeenCalled();
  expect(db.prepare("SELECT COUNT(*) AS count FROM effects WHERE subject=?").get(p.id)).toEqual({ count: 0 });
  store.setConfig(projectId, "managers", [manager, other]);
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledExactlyOnceWith(projectId, other, expect.stringContaining("deadline has arrived"), expect.any(Function));
  expect(store.effect(wake)?.status).toBe("sent");

  const full = setup();
  const q = full.add({ managerId: other });
  full.store.setConfig(projectId, "managers", [manager]);
  incident(full.store);
  const fullWire = transport();
  full.advance(2 * minute);
  await createSweep(full.store, fullWire).sweep();
  expect(fullWire.send).not.toHaveBeenCalled();
  full.store.setConfig(projectId, "incidentOnly", false);
  await createSweep(full.store, fullWire).sweep();
  expect(fullWire.send).toHaveBeenCalledWith(projectId, other, expect.stringContaining("deadline has arrived"), expect.any(Function));
  expect(full.store.effect(effectId(projectId, q.id, q.obligation, "wake", "decision"))?.status).toBe("sent");
});

it("re-pends queued and in-flight work when the manager leaves the configuration, then delivers it on return", async () => {
  const { store, add, advance } = setup();
  const p = add({ managerId: other });
  incident(store);
  const wake = store.queue(projectId, p.id, p.obligation, "wake", store.now(), "decision").id;
  const away = () => store.setConfig(projectId, "managers", [manager]);
  const back = () => store.setConfig(projectId, "managers", [manager, other]);
  away();
  const wire = transport();
  const sweep = createSweep(store, wire);
  advance(2 * minute);
  await sweep.sweep();
  expect(wire.send).not.toHaveBeenCalled();
  expect(store.effect(wake)?.status).toBe("pending");
  back();
  advance(6 * minute);
  const inFlight = transport({ send: vi.fn<Transport["send"]>(async (_project, _thread, _message, wanted) => {
    away();
    expect(wanted()).toBe(false);
    return "obsolete";
  }) });
  await createSweep(store, inFlight).sweep();
  expect(inFlight.send).toHaveBeenCalledTimes(1);
  expect(store.effect(wake)?.status).toBe("pending");
  back();
  advance(6 * minute);
  await sweep.sweep();
  expect(wire.send).toHaveBeenCalledWith(projectId, other, expect.stringContaining("deadline has arrived"), expect.any(Function));
  expect(store.effect(wake)?.status).toBe("sent");
});

it.each(["restored", "full mode"])("keeps a queued metric check and wake pending without their manager, then runs them when %s", async how => {
  const { store, add, measuring, advance } = setup();
  const p = measuring(add({ metric: { ...metric, command: "count" } }));
  incident(store);
  const metricId = store.queue(projectId, p.id, p.obligation, "metric", store.now(), "check").id;
  const wakeId = store.queue(projectId, p.id, p.obligation, "wake", store.now(), "decision").id;
  store.setConfig(projectId, "defaultManager", null);
  store.setConfig(projectId, "managers", [other]);
  const wire = transport();
  advance(9 * minute);
  await createSweep(store, wire).sweep();
  expect(wire.measure).not.toHaveBeenCalled();
  expect(wire.send).not.toHaveBeenCalled();
  expect([metricId, wakeId].map(id => store.effect(id)?.status)).toEqual(["pending", "pending"]);
  if (how === "restored") store.setConfig(projectId, "managers", [manager, other]);
  else { store.setConfig(projectId, "defaultManager", other); store.setConfig(projectId, "incidentOnly", false); }
  advance(5 * minute);
  await createSweep(store, wire).sweep();
  expect(wire.measure).toHaveBeenCalledOnce();
  expect(store.measured(projectId, p.id)).toBe(true);
  expect(wire.send).toHaveBeenCalledWith(projectId, manager, expect.stringContaining("deadline has arrived"), expect.any(Function));
  expect([metricId, wakeId].map(id => store.effect(id)?.status)).toEqual(["sent", "sent"]);
});

it("fails queued work for a stale obligation or a disabled project even when its manager is missing", async () => {
  const { store, add, advance } = setup();
  const p = add();
  incident(store);
  const wake = store.queue(projectId, p.id, p.obligation, "wake", store.now(), "decision").id;
  const stale = store.queue(projectId, p.id, p.obligation, "manual", store.now(), "check").id;
  store.setConfig(projectId, "defaultManager", null);
  store.setConfig(projectId, "managers", [other]);
  const wire = transport();
  advance(2 * minute);
  await createSweep(store, wire).sweep();
  expect(store.effect(wake)?.status).toBe("pending");
  expect(store.effect(stale)?.status).toBe("failed");
  store.setConfig(projectId, "enabled", false);
  advance(10 * minute);
  await createSweep(store, wire).sweep();
  expect(wire.send).not.toHaveBeenCalled();
  expect(store.effect(wake)?.status).toBe("pending");
});

it("re-pends an in-flight metric when its manager leaves the configuration and measures after the return", async () => {
  const { store, add, measuring, advance } = setup();
  const p = measuring(add({ metric: { ...metric, command: "count" } }));
  incident(store);
  advance(minute);
  const away = vi.fn(async () => { store.setConfig(projectId, "defaultManager", null); store.setConfig(projectId, "managers", [other]); return 0; });
  await createSweep(store, transport({ measure: away })).sweep();
  const metricId = effectId(projectId, p.id, p.obligation, "metric", "check");
  expect(store.measured(projectId, p.id)).toBe(false);
  expect(store.effect(metricId)?.status).toBe("pending");
  store.setConfig(projectId, "managers", [manager, other]);
  advance(6 * minute);
  await createSweep(store, transport()).sweep();
  expect(store.measured(projectId, p.id)).toBe(true);
  expect(store.effect(metricId)?.status).toBe("sent");
});

it("does not stage an owner notice when an allowed wake is unreachable in incident-only mode", async () => {
  const { store, add, advance } = setup();
  const p = add();
  incident(store);
  const wire = transport({ send: vi.fn<Transport["send"]>().mockResolvedValue("unreachable") });
  advance(10 * minute);
  await createSweep(store, wire).sweep();
  expect(wire.send).toHaveBeenCalledTimes(1);
  expect(store.effect(effectId(projectId, p.id, p.obligation, "ownerNotice", "decision"))).toBeUndefined();
  expect(wire.notice).not.toHaveBeenCalled();
  const late = setup();
  const q = late.add();
  const toggled = transport({ send: vi.fn<Transport["send"]>(async () => { incident(late.store); return "unreachable"; }) });
  late.advance(minute);
  await createSweep(late.store, toggled).sweep();
  expect(late.store.effect(effectId(projectId, q.id, q.obligation, "ownerNotice", "decision"))).toBeUndefined();
});

it("stops an escalation sent in full mode when incident-only mode is turned on during the send", async () => {
  const { store, add, advance } = setup();
  const p = add();
  const wire = transport({ send: vi.fn<Transport["send"]>(async (_project, _thread, message, wanted) => {
    if (!message.includes("is overdue")) return "sent";
    incident(store);
    expect(wanted()).toBe(false);
    return "obsolete";
  }) });
  advance(3 * minute);
  await createSweep(store, wire).sweep();
  expect(wire.send).toHaveBeenCalledTimes(2);
  expect(store.effect(effectId(projectId, p.id, p.obligation, "manager", "decision"))?.status).toBe("failed");
  expect(store.effect(effectId(projectId, p.id, p.obligation, "ownerAsk", "decision"))?.status).toBe("pending");
});

it.each([false, true])("commits an in-flight metric in incident-only mode (failure=%s)", async failure => {
  const { store, add, measuring, advance } = setup();
  const p = measuring(add({ metric: { ...metric, command: "count" } }));
  advance(minute);
  const wire = transport({ measure: vi.fn(async () => {
    incident(store);
    if (failure) throw new Error("Metric unavailable");
    return 0;
  }) });
  await createSweep(store, wire).sweep();
  expect(store.measured(projectId, p.id)).toBe(!failure);
  expect(store.effect(effectId(projectId, p.id, p.obligation, "metric", "check"))?.status).toBe(failure ? "failed" : "sent");
  expect(store.effect(effectId(projectId, p.id, p.obligation, "manual", "check"))?.status === undefined).toBe(!failure);
  expect(store.effect(effectId(projectId, p.id, p.obligation, "ownerNotice", "check"))).toBeUndefined();
});

it.each([false, true])("drops an in-flight metric when the project is disabled (failure=%s)", async failure => {
  const { store, add, measuring, advance } = setup();
  const p = measuring(add({ metric: { ...metric, command: "count" } }));
  advance(minute);
  const before = store.events(projectId, p.id).events;
  const wire = transport({ measure: vi.fn(async () => {
    store.setConfig(projectId, "enabled", false);
    if (failure) throw new Error("Metric unavailable");
    return 0;
  }) });
  await createSweep(store, wire).sweep();
  expect(store.measured(projectId, p.id)).toBe(false);
  expect(store.events(projectId, p.id).events).toEqual(before);
  expect(store.effect(effectId(projectId, p.id, p.obligation, "metric", "check"))?.status).toBe("failed");
  expect(store.effect(effectId(projectId, p.id, p.obligation, "manual", "check"))).toBeUndefined();
});

it("runs scheduled reviews in incident-only mode with an owner-discussion prompt and keeps the full-mode prompt", async () => {
  const { store, setTime } = setup();
  store.setConfig(projectId, "scheduleSkill", "example-review");
  store.setConfig(projectId, "scheduleEnabled", true);
  incident(store);
  const list = () => store.listRuns(methods["run.list"].input.parse({ projectId })).items;
  setTime(Date.parse("2026-11-01T05:30:00Z"));
  const wire = transport();
  await createSweep(store, wire).sweep();
  const [run] = list();
  expect(store.effect(effectId(projectId, run!.id, 1, "run", "run"))?.status).toBe("sent");
  expect(wire.send).toHaveBeenCalledExactlyOnceWith(projectId, manager,
    expect.stringContaining("only if you already discussed it with the owner"), expect.any(Function));
  const full = setup();
  full.store.setConfig(projectId, "scheduleSkill", "example-review");
  full.store.setConfig(projectId, "scheduleEnabled", true);
  full.setTime(Date.parse("2026-11-01T05:30:00Z"));
  const fullWire = transport();
  await createSweep(full.store, fullWire).sweep();
  expect(vi.mocked(fullWire.send).mock.calls[0]![2]).toContain("Use stable submission keys with this run ID and record the outcome with run-finish.");
});

it("sends a scheduled run only to the current schedule manager in incident-only mode", async () => {
  const { store } = setup();
  store.setConfig(projectId, "scheduleSkill", "example-review");
  store.setConfig(projectId, "scheduleEnabled", true);
  incident(store);
  store.stageRun(projectId, "2026-11-01", manager, "example-review");
  store.setConfig(projectId, "scheduleManager", other);
  const wire = transport();
  await createSweep(store, wire).sweep();
  expect(wire.send).not.toHaveBeenCalled();
  expect(store.listRuns(methods["run.list"].input.parse({ projectId })).items[0]).toMatchObject({ status: "failed" });
});

it("suppresses review delivery and refuses stale owner-notice actions in incident-only mode", async () => {
  const { store, add, advance } = setup();
  const p = add();
  requestReview(store, p, "hypothesis");
  const wire = transport();
  const sweep = createSweep(store, wire);
  advance(5 * minute);
  await sweep.sweep();
  const tickId = effectId(projectId, p.id, p.obligation, "ownerNotice", "decision");
  incident(store);
  const delivery = transport();
  await deliverReviews(store, delivery, async () => true);
  expect(delivery.send).not.toHaveBeenCalled();
  expect(delivery.notice).not.toHaveBeenCalled();
  const run = createNoticeActionHandler(store, sweep.ownerNoticeApplicable, wire.managerStatus);
  await expect(run({ projectId, noticeId: "notice_" + tickId, tickId, source: "process-journal", action: "withdraw",
    attemptId: randomUUID(), value: "Not needed" })).resolves.toMatchObject({ ok: false, message: expect.stringContaining("stale") });
  expect(store.proposal(projectId, p.id).state).toBe("proposed");
  store.setConfig(projectId, "incidentOnly", false);
  await deliverReviews(store, delivery, async () => true);
  // The review request, then the overdue reminder to the manager.
  expect(vi.mocked(delivery.send).mock.calls.map(([, thread]) => thread)).toEqual([reviewer, manager]);
  expect(delivery.notice).not.toHaveBeenCalled();
});

it("hands open obligations to the newly observed board manager and preserves other assignments", async () => {
  const { store, add, measuring, advance } = setup();
  store.setConfig(projectId, "boardProject", "board_example");
  const original = measuring(add());
  const separate = add({ managerId: other });
  const closed = add();
  store.transition({ ...ref(closed), transition: { state: "withdrawn", reason: "No longer needed" } }, manager);
  store.observeBoardManager(projectId, "board_example", manager);
  store.observeBoardManager(projectId, "board_example", replacement);
  store.observeBoardManager(projectId, "board_example", replacement);
  const moved = store.proposal(projectId, original.id);
  expect(moved).toMatchObject({ managerId: replacement, obligation: original.obligation + 1 });
  expect(store.proposal(projectId, separate.id).managerId).toBe(other);
  expect(store.proposal(projectId, closed.id).managerId).toBe(manager);
  expect(store.events(projectId, original.id).events.filter(event => event.kind === "reassigned")).toHaveLength(1);
  advance(9 * minute);
  const delivery = transport();
  await createSweep(store, delivery).sweep(new Map([[projectId, { board: "board_example", id: replacement }]]));
  expect(delivery.send).toHaveBeenCalledWith(projectId, replacement, expect.stringContaining("check is due"), expect.any(Function));
  expect(delivery.send).toHaveBeenCalledWith(projectId, replacement, expect.stringContaining("deadline has arrived"), expect.any(Function));
  store.setConfig(projectId, "boardProject", null);
  store.setConfig(projectId, "boardProject", "board_example");
  store.observeBoardManager(projectId, "board_example", manager);
  expect(store.proposal(projectId, original.id).managerId).toBe(replacement);

  // Without a boardProject mapping, observeBoardManager ignores rotations while defaultManager is set.
  const unmapped = "proj_unmapped";
  store.setConfig(unmapped, "managers", [manager]);
  store.setConfig(unmapped, "defaultManager", manager);
  store.setConfig(unmapped, "enabled", true);
  const localProposal = store.addEntry(methods["entry.add"].input.parse({
    projectId: unmapped, title: "Local proposal", failure: "Missed check", gap: "No owner",
    proposal: { title: "Keep local", hypothesis: "Local manager stays owner",
      deadlineAt: store.now() + 2 * minute, metric, rollbackCondition: "None" },
  }), manager).proposal!;
  store.observeBoardManager(unmapped, "board_linked", manager);
  store.observeBoardManager(unmapped, "board_linked", replacement);
  expect(store.proposal(unmapped, localProposal.id)).toMatchObject({ managerId: manager, obligation: localProposal.obligation });
});

it("uses the board manager for incident-only scheduling unless a session was chosen", async () => {
  const { store, setTime } = setup();
  setTime(Date.parse("2026-10-30T12:00:00Z"));
  store.setConfig(projectId, "incidentOnly", true);
  store.setConfig(projectId, "boardProject", "board_example");
  store.setConfig(projectId, "scheduleSkill", "review");
  store.setConfig(projectId, "scheduleTime", "12:00");
  store.setConfig(projectId, "scheduleEnabled", true);
  const delivery = transport();
  const sweep = createSweep(store, delivery);
  await sweep.sweep(new Map([[projectId, { board: "board_example", id: manager }]]));
  expect(delivery.send).toHaveBeenCalledWith(projectId, manager, expect.stringContaining("scheduled Process Journal review"), expect.any(Function));
  const run = store.listRuns({ projectId, limit: 25, offset: 0 }).items[0]!;
  store.finishRun({ projectId, runId: run.id, status: "completed" }, manager);
  setTime(Date.parse("2026-10-31T12:00:00Z"));
  await sweep.sweep(new Map([[projectId, { board: "board_example", id: replacement }]]));
  expect(delivery.send).toHaveBeenCalledWith(projectId, replacement, expect.stringContaining("scheduled Process Journal review"), expect.any(Function));
  const rotated = store.listRuns({ projectId, limit: 25, offset: 0 }).items.find(item => item.managerId === replacement)!;
  store.finishRun({ projectId, runId: rotated.id, status: "completed" }, replacement);
  store.setConfig(projectId, "scheduleManager", other);
  setTime(Date.parse("2026-11-01T12:00:00Z"));
  await sweep.sweep(new Map([[projectId, { board: "board_example", id: manager }]]));
  expect(delivery.send).toHaveBeenCalledWith(projectId, other, expect.stringContaining("scheduled Process Journal review"), expect.any(Function));
});
