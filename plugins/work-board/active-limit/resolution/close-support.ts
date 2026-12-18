import type { TasksApiStore } from "../../api";
import { BB_PROJECT } from "../../attention/fixtures";
import { questionSchema } from "../../shared/contract";
import { insertAttempt } from "../gate-store";
import { canonicalGrant, grantHash, grantInputSchema } from "./grant";

// Test support for the owner-approved close: the stored shapes of the live data it was approved for, built the way Work Board itself writes them.

type Db = ReturnType<import("@get-bb/plugin-sdk").BbPluginApi["storage"]["database"]>;
export interface Env { db: Db; store: TasksApiStore; tracker: { id: string } }
/** Synthetic: the grant a test installs. Nothing here is a live id. */
export const SYN = { decisionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", decisionRevision: 2, optionId: "01ARZ3NDEKTSV4RRFFQ69G5FAW", otherOptionId: "01ARZ3NDEKTSV4RRFFQ69G5FAX", otherQuestionId: "01ARZ3NDEKTSV4RRFFQ69G5FB0" } as const;
export interface TestPair { key: string; attemptId: string; reservationId: string; childThreadId: string; staffing: boolean }
export const PAIRS: readonly TestPair[] = [
  { key: "EXA-11", attemptId: "attempt-aaaa-0001", reservationId: "reservation-aaaa-0001", childThreadId: "thr_childone", staffing: false },
  { key: "EXA-22", attemptId: "attempt-bbbb-0002", reservationId: "reservation-bbbb-0002", childThreadId: "thr_childtwo", staffing: true },
  { key: "EXA-33", attemptId: "attempt-cccc-0003", reservationId: "reservation-cccc-0003", childThreadId: "thr_childthree", staffing: false },
];
/** The manager's grant file as text: the decision and the three tuples (no derived field), in whatever order and spacing the test wants. */
export const grantObject = (change: Record<string, unknown> = {}) => ({ decisionId: SYN.decisionId, decisionRevision: SYN.decisionRevision, optionId: SYN.optionId,
  pairs: PAIRS.map((pair) => ({ key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId })), ...change });
export const grantText = (change: Record<string, unknown> = {}) => JSON.stringify(grantObject(change));
/** The pin of the synthetic grant: the hash of its canonical bytes, as a release would carry for the production one. */
export const syntheticPin = (change: Record<string, unknown> = {}) => grantHash(canonicalGrant(grantInputSchema.parse(grantObject(change))));
export const PARENT = "thr_parent";
export const LEAD = "thr_lead";

export interface DecisionChanges { /** How the stored answer record reads: owner app (default), written by an agent with the same author label, answered for the owner, by a session, missing or twice. */ record?: "owner" | "agent-mark" | "for-owner" | "session" | "missing" | "twice" | "other-author" | "oracle"; option?: string; revision?: number; answeredBy?: string | null; withdrawn?: boolean; superseded?: boolean; selected?: string[] }
/** The owner's decision question as Work Board stores it (on any card), with changes for the cases that must not count. */
export function insertDecision(env: Env, changes: DecisionChanges = {}, holderId?: string): string {
  const holder = holderId ? { id: holderId } : env.store.tasks.createTask({ projectId: env.tracker.id, title: "Decision card" });
  const selected = changes.selected ?? [changes.option ?? SYN.optionId];
  const payload = questionSchema.parse({
    id: SYN.decisionId, taskId: holder.id, createdAt: new Date().toISOString(), history: [], kind: "decision", askedByThread: null, prompt: "Close the three attempts?", steps: [], mode: "single",
    options: [{ id: SYN.optionId, label: "Close them" }, { id: SYN.otherOptionId, label: "Keep them" }], allowOther: false,
    selectedOptionIds: selected, answerText: null, answeredBy: changes.answeredBy === undefined ? "You" : changes.answeredBy, revision: changes.revision ?? SYN.decisionRevision, updatedAt: new Date().toISOString(),
    ...(changes.withdrawn ? { withdrawnAt: new Date().toISOString(), withdrawnBy: "You", withdrawReason: "changed my mind" } : {}),
    ...(changes.superseded ? { supersededBy: SYN.otherQuestionId, supersededAt: new Date().toISOString() } : {}),
  });
  env.db.prepare("INSERT OR REPLACE INTO task_questions(id, task_id, payload) VALUES (?, ?, ?)").run(SYN.decisionId, holder.id, JSON.stringify(payload));
  // The record the answer wrote when it was saved (a system comment under the author's label), as the answer path writes it; the question itself only keeps the label.
  env.db.prepare("DELETE FROM comments WHERE task_id=? AND body LIKE ?").run(holder.id, `%\nQuestion ID: ${SYN.decisionId}; revision:%`);
  const kind = changes.record ?? "owner";
  if (kind !== "missing" && payload.answeredBy) {
    const body = [`Question: ${payload.prompt}`, "Answer: Close them", ...(kind === "for-owner" ? [`Answered by @thread:thr_manager for the owner`, "Owner request:", "> close them"] : []), ...(kind === "agent-mark" ? ["Answer source: agent"] : []), ...(kind === "oracle" ? ["Answer source: oracle"] : []), `Question ID: ${SYN.decisionId}; revision: ${payload.revision}`].join("\n");
    for (let n = 0; n < (kind === "twice" ? 2 : 1); n++)
      env.store.tasks.createComment({ taskId: holder.id, kind: "system", authorName: kind === "other-author" ? "Someone else" : payload.answeredBy, ...(kind === "session" ? { threadId: "thr_agent" } : {}), body });
  }
  return holder.id;
}

/** The pair's gate attempt as the live data has it: unknown, no child, admitted long before the journal. */
export function seedAttempt(env: Env, projectId: string, taskId: string, pair: TestPair) {
  insertAttempt(env.db, { attemptId: pair.attemptId, taskId, taskKey: pair.key, projectId, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor", launchId: null, slot: "new" });
  env.db.prepare("UPDATE active_card_gate_attempts SET reservation_id=?, state='unknown', created_at=?, updated_at=? WHERE attempt_id=?").run(pair.reservationId, "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:01.000Z", pair.attemptId);
}
/** Makes a session the card's current lead, retiring the previous one as Work Board's own records do. */
export function seedLead(env: Env, taskId: string, threadId: string) {
  env.store.tasks.upsertTaskThread({ taskId, threadId, presetName: "Lead", title: "Lead", liveStatus: "idle" } as never);
  env.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=? AND role='lead' AND thread_id<>?").run(taskId, threadId);
  env.db.prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE task_id=? AND thread_id=?").run(taskId, threadId);
}
/** The three journal records of the child: the attach by title, the completed turn and the missing detach. */
export function seedJournal(env: Env, taskId: string, child: string) {
  for (const body of [`Thread attached: @thread:${child} (automatic: title references ${taskId})`, `Thread "Worker" completed — final message posted · ${child}`, `Thread detached (missing): @thread:${child} (attached 2026-12-09T17:55:56.000Z)`])
    env.store.tasks.createComment({ taskId, threadId: child, kind: "system", authorName: "Work Board", body });
}
export function seedStaffingRow(env: Env, taskId: string, attemptId: string, state: string, threadId: string | null = null, role = "executor") {
  env.db.prepare("INSERT INTO staffing_attempts(attempt_id, task_id, round_id, role, kind, role_revision, scope_epoch, binding, state, thread_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(attemptId, taskId, "round_x", role, "automatic", 1, 0, "{}", state, threadId, "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
}
