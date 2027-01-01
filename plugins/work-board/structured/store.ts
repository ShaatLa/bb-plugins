import { checkOwnerRequest } from "./owner-answer";
import { answerIterationQuestion, drainIterationNotices, iterationQuestion } from "../plans/iteration-limit";
import { configuredManager } from "../attention/modes";
import { delegatedAnswerThread } from "../shared/thread-ref";
import { firstWords } from "../shared/first-words";
import { assertNotPlanApproval, assertQuestionShape, assertReopenKeepsScope, assertStepsAtomic, assertStepsSingleAction, checkGuidance, heldCheckWarning, isQuestionOpen, isWaitingOnOwner, normalizedPrompt, questionSnapshot, supersededRefusal } from "../shared/questions";
import { OWNER_QUESTION, UNANSWERED_QUESTION, WAITING_ON_OWNER, NEWEST_UNANSWERED } from "../db/waiting-on-owner";
import { refreshCheckFlow } from "../db/check-flow";
import { VISIBLE_ITERATION_QUESTION } from "../db/iteration-questions";
import { checkFlow, verdictOf } from "../shared/check-flow";
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { createUlid } from "../db/store";
import { getWorkflowPolicy, isClosedStatus } from "../shared/workflow-policy";
import { endPauses } from "../pause/store";
import { planningOn } from "../shared/project-settings";
import { defaultTaskThreadId, deliverCommentToLatestAgent, notifyThread } from "../steer";
import { beginOpinionRequest, completeOpinion, opinionRequest, answeredRoute, bindOracleHooks, captureOracle, dispatchOracle, isReservedOracleName, liveRoute, ORACLE_ANSWER_SOURCE_LINE, ORACLE_AUTHOR, ORACLE_BINDINGS, oracleAnswerProven, oracleHeldIds, oracleView, OracleRefusal, rebuildSnapshot, recoverOracle, releaseQuestionRoutes, type OracleCaller, type OracleSnapshot } from "./oracle";
import { cardOracleThread, isMockupLink, mockupSource, saveUiMark, uiMark } from "../db/oracle-routes";
import { isOracleName, ORACLE_NAMES, type OracleAudience } from "../shared/oracle";
import { checkOutbox } from "./check-outbox";
import { errorMessage } from "../shared/errors";
import { planReviewThread, wakeReviewer } from "../plans/delivery";
import { openDecisionIds, pausedOnOracle, reviewBinding, type ReviewBinding } from "../plans/pause";
import { planDebtService } from "../plan-debt/service";
import { openPlanDebt, recordPlanDebtEvent } from "../plan-debt/store";
import { planDebtCheckRefusal } from "../shared/plan-debt";
import { createPlanStore } from "../plans/store";
import { buildOwnerReviewSettledMessage, buildResultCopyMessage, buildReviewPausedMessage, buildReviewResumedMessage } from "../shared/plan-notes";
import {
  questionSchema,
  smokeSchema,
  templateSchema,
  type TaskQuestion,
  type PlanWake,
  type DescriptionTemplate,
  type tasksRpcContract,
} from "../shared/contract";
import {
  assertNoSecrets,
  assertNoSecretsInValue,
} from "../shared/secret-guard";

type AnswerHandler = PluginRpcHandlers<typeof tasksRpcContract>["answerQuestion"];
type AnswerInput = Parameters<AnswerHandler>[0];
/** An answer increments revision, but an edit or reopen starts a new content revision. */
function contentRevision(question: TaskQuestion): number {
  const states = [...question.history, question];
  let at = states.length - 1;
  while (at > 0 && (states[at]!.selectedOptionIds.length > 0 || states[at]!.answerText)) at--;
  return states[at]!.revision;
}
/** What happens after an Oracle answer is committed, reported apart from the saved revision: the asker's notice (transport) and the card's own bookkeeping. */
export type OracleEffects = { transport: "none" | "sent" | "suppressed" | "failed"; bookkeeping: "ok" | "failed" };

export function createStructuredStore(bb: BbPluginApi, store: TasksApiStore) {
  const db = bb.storage.database();
  const outbox = checkOutbox(bb, store);
  const changed = (taskId: string) => {
    const task = store.tasks.getTask(taskId)!;
    bb.realtime.publish("tasks:changed", { taskId, projectId: task.projectId });
  };
  const requireTask = (id: string) => {
    if (!store.tasks.getTask(id)) throw new Error(`Task not found: ${id}`);
  };
  type ReadinessWrite = {
    smoke?: string;
    beyondDesign?: string;
    askedByThread?: string | null;
    authorName?: string;
    supersedes?: { questionId: string; revision: number; taskId?: string };
    reopen?: boolean;
  };
  const recordReadiness = (question: TaskQuestion, input: ReadinessWrite, previous?: TaskQuestion) => {
    if (question.kind !== "check") return;
    if (input.smoke !== undefined) {
      const smoke = smokeSchema.parse(input.smoke);
      assertNoSecrets(smoke, "smoke test");
      store.tasks.createComment({
        taskId: question.taskId,
        kind: "system",
        authorName: input.askedByThread ? `agent (${input.askedByThread})` : input.authorName ?? "You",
        body: `Smoke test for check ${question.id} rev ${question.revision}: ${smoke}`,
      });
    }
  };
  const assertNotPlanQuestion = (taskId: string, prompt: string, steps: readonly string[]) => {
    const task = store.tasks.getTask(taskId)!;
    // With planning off the plan has no review, so a question about it is an ordinary question.
    if (!planningOn(store.tasks.getProject(task.projectId) ?? {})) return;
    assertNotPlanApproval(prompt, steps, task.key, db.prepare<[string], { found: number }>("SELECT 1 AS found FROM task_plans WHERE task_id = ?").get(taskId) !== undefined);
  };
  /** An owner check waits for an approved plan; decisions stay allowed because a plan often needs one. */
  const assertNoCheckDuringPlanDebt = (taskId: string) => {
    const debt = openPlanDebt(db, taskId);
    if (debt) throw new Error(planDebtCheckRefusal(store.tasks.getTask(taskId)!.key, debt));
  };
  const plans = createPlanStore(db, store.tasks);
  /**
   * The wake a question write owes the plan reviewer, read inside the write's own transaction from the open-decision count
   * before and after: only 0 → ≥1 (pause) and ≥1 → 0 (resume) count, and only while a review waits on the card. A resume also
   * fixes who is told about it, as of the attempt it settled.
   */
  type Wake = { event: PlanWake["event"]; taskId: string; binding: ReviewBinding; recipients: { actor: string | null; copy: string | null } } | null;
  const decisionTransition = (taskId: string, before: number): Wake => {
    const after = openDecisionIds(db, taskId).length;
    if ((before === 0) === (after === 0)) return null;
    const binding = reviewBinding(db, taskId);
    return binding ? { event: after > 0 ? "paused" : "resumed", taskId, binding, recipients: plans.resultRecipients(taskId, binding.version, binding.attemptId) } : null;
  };
  /** Sends the wake after the commit. A delivery failure never undoes the question; it comes back for the command to print. */
  async function announce(wake: Wake, settledBy?: "oracle"): Promise<PlanWake | undefined> {
    const task = wake && store.tasks.getTask(wake.taskId);
    const project = task && store.tasks.getProject(task.projectId);
    // With planning off the plan is not touched. An owner review has no thread to wake, but its author still hears a resume.
    if (!wake || !task || !project || !planningOn(project)) return undefined;
    const { reviewerThread, version, attemptId } = wake.binding;
    if (!reviewerThread && wake.event === "paused") return undefined;
    // Read again right before each append or send, and once more before a failure is reported: after an override, a
    // reassignment, a newer draft or a decision that changed again, a notice that went stale is dropped.
    // The live count must still match the event, in both directions: a delayed pause never follows its own resume.
    const wanted = () => reviewBinding(db, task.id)?.attemptId === attemptId && (openDecisionIds(db, task.id).length > 0) === (wake.event === "paused");
    if (!wanted()) return undefined;
    const failed: string[] = [];
    let hint: string | null = null;
    // A wake that went stale everywhere reports nothing.
    let sentAny = false;
    const oracle = wake.event === "paused" ? pausedOnOracle(db, task.id) : settledBy === "oracle";
    const text = (wake.event === "paused" ? buildReviewPausedMessage : reviewerThread ? buildReviewResumedMessage : buildOwnerReviewSettledMessage)({ taskKey: task.key, version, ...(oracle ? { oracle } : {}) });
    if (reviewerThread) {
      const woke = await wakeReviewer(bb, { taskId: task.id, taskKey: task.key, threadId: reviewerThread, text, wanted });
      if (woke.delivered === "failed") {
        failed.push(reviewerThread);
        hint = woke.hint;
      } else if (woke.delivered === "sent") sentAny = true;
    }
    if (wake.event === "resumed") {
      // The author hears about it for information, through the same routing as a review result, as of the settled attempt.
      const copy = buildResultCopyMessage({ taskKey: task.key, headline: text, actor: reviewerThread });
      const told = new Set<string>();
      for (const original of [wake.recipients.actor, wake.recipients.copy]) {
        // A recipient that cannot be reached at all is a failure; an author with no thread (a plan written in the app) is not.
        if (!original) continue;
        const thread = await planReviewThread(bb, original);
        if (!thread) {
          failed.push(original);
          continue;
        }
        if (thread === reviewerThread || told.has(thread)) continue;
        told.add(thread);
        try {
          if (await notifyThread(bb, thread, copy, wanted)) sentAny = true;
        } catch (error) {
          bb.log.warn(`failed to tell ${thread} that the decision on ${task.key} is settled: ${errorMessage(error)}`);
          failed.push(thread);
        }
      }
    }
    // Lookups and sends take time: a handoff warning is only for a notice that is still needed once they are done.
    if (failed.length && !wanted()) failed.length = 0;
    if (!failed.length && !sentAny) return undefined;
    return { event: wake.event, delivered: failed.length ? "failed" : "sent", failed, hint: failed.length ? hint : null };
  }
  const findQuestion = (id: string) => {
    const row = db
      .prepare<
        [string],
        { payload: string }
      >("SELECT payload FROM task_questions WHERE id = ?")
      .get(id);
    return row ? questionSchema.parse(JSON.parse(row.payload)) : undefined;
  };
  const getQuestion = (id: string) => {
    const question = findQuestion(id);
    if (!question) throw new Error(`Question not found: ${id}`);
    return question;
  };
  const taskKey = (taskId: string) => store.tasks.getTask(taskId)!.key;
  const assertNotWithdrawn = (question: TaskQuestion) => {
    if (question.withdrawnAt)
      throw new Error(`Question ${question.id} was withdrawn: ${question.withdrawReason}. Ask a new question if it is needed again.`);
  };
  /** Any change to a superseded check is redirected to its successor, before revision checks and no-op returns. */
  const assertQuestionCurrent = (question: TaskQuestion) => {
    assertNotWithdrawn(question);
    if (question.supersededBy) throw new Error(supersededRefusal(question, taskKey(question.taskId)));
  };
  const answerOf = (state: Pick<TaskQuestion, "options" | "selectedOptionIds" | "answerText">) => [
    ...state.options.filter((option) => state.selectedOptionIds.includes(option.id)).map((option) => option.label),
    ...(state.answerText ? [state.answerText] : []),
  ].join("; ");
  const stateOf = (question: TaskQuestion) => {
    const answer = answerOf(question);
    return isQuestionOpen(question) ? "open" : `answered "${answer.length > 80 ? `${answer.slice(0, 80)}…` : answer}"`;
  };
  /**
   * The check a cross-card replacement closes, after every fact it rests on is read again: two live cards of one tracker joined
   * by a direct related or dependency link, and on the named source card a current, rejected check at the revision the caller
   * read. It runs before the write and again inside it, so a change in between refuses the whole write.
   */
  const crossCardPredecessor = (targetId: string, ref: { questionId: string; revision: number; taskId: string }): TaskQuestion => {
    const target = store.tasks.getTask(targetId);
    const source = store.tasks.getTask(ref.taskId);
    if (!target || !source) throw new Error(`Task not found: ${!source ? ref.taskId : targetId}`);
    if (source.projectId !== target.projectId)
      throw new Error(`${source.key} is in another tracker than ${target.key}; --supersedes-task names a card of the same tracker.`);
    if (source.archivedAt || target.archivedAt)
      throw new Error(`${source.archivedAt ? source.key : target.key} is archived; restore it before a check is replaced across cards.`);
    const linkedBy = (table: "task_relations" | "task_dependencies") => db.prepare<[string, string, string, string], { found: number }>(
      table === "task_relations"
        ? "SELECT 1 AS found FROM task_relations WHERE (task_id = ? AND related_task_id = ?) OR (task_id = ? AND related_task_id = ?)"
        : "SELECT 1 AS found FROM task_dependencies WHERE (task_id = ? AND blocking_task_id = ?) OR (task_id = ? AND blocking_task_id = ?)",
    ).get(source.id, target.id, target.id, source.id) !== undefined;
    if (!linkedBy("task_relations") && !linkedBy("task_dependencies"))
      throw new Error(`${source.key} and ${target.key} are not linked; relate them or make one block the other first (bb work-board related add / dependency add).`);
    const predecessor = findQuestion(ref.questionId);
    if (!predecessor || predecessor.taskId !== source.id)
      throw new Error(`Question ${ref.questionId} is not on ${source.key}; --supersedes names a check on the card given in --supersedes-task (see \`bb work-board question list ${source.key}\`).`);
    assertNotWithdrawn(predecessor);
    if (predecessor.kind !== "check")
      throw new Error(`Question ${ref.questionId} is a decision; --supersedes replaces only a check.`);
    if (predecessor.supersededBy)
      throw new Error(`Question ${ref.questionId} is already superseded by ${predecessor.supersededBy}; supersede that check instead.`);
    if (predecessor.revision !== ref.revision)
      throw new Error(`Question ${ref.questionId} is now at revision ${predecessor.revision} (${stateOf(predecessor)}), not ${ref.revision}; read it with \`bb work-board question list ${source.key}\` and supersede the revision you mean to replace.`);
    if (verdictOf(predecessor) !== "problem")
      throw new Error(`Question ${ref.questionId} is ${isQuestionOpen(predecessor) ? "still open" : `not rejected (${stateOf(predecessor)})`}; a check is replaced across cards only after the owner rejected it.`);
    return predecessor;
  };
  /** The card on the other end of a supersede link, when it is not the question's own card. */
  const linkedTask = (question: TaskQuestion, otherId: string | undefined) => {
    const other = otherId ? db.prepare<[string], { task_id: string }>("SELECT task_id FROM task_questions WHERE id = ?").get(otherId) : undefined;
    const task = other && other.task_id !== question.taskId ? store.tasks.getTask(other.task_id) : undefined;
    return task ? { taskId: task.id, key: task.key, archived: Boolean(task.archivedAt) } : undefined;
  };
  const assertMockup = (taskId: string, mockup: string) => {
    assertNoSecretsInValue(mockup, "mockup");
    if (!mockupSource(db, taskId, mockup))
      throw new Error(`Attachment ${mockup} is not on ${taskKey(taskId)}; --mockup names a file attached to this card or to one of its comments, or an http(s) link.`);
  };
  const listQuestions = (taskId: string): TaskQuestion[] =>
    db
      .prepare<[string], { payload: string }>(
        `SELECT q.payload FROM task_questions q WHERE q.task_id=? AND ${VISIBLE_ITERATION_QUESTION} ORDER BY q.id`,
      )
      .all(taskId)
      .map((row) => questionSchema.parse(JSON.parse(row.payload)));
  // Keep the association in the exported system comment, without changing the archive schema.
  // The record of the exact saved revision, so an owner takeover never resolves to the answer comment it replaced.
  const answerCommentId = (question: TaskQuestion) => question.answeredBy ? db.prepare<[string, string, string], { id: string }>(
    "SELECT id FROM comments WHERE task_id = ? AND kind = 'system' AND (body LIKE ? OR body LIKE ?) ORDER BY id DESC LIMIT 1",
  ).get(question.taskId, `%\nQuestion ID: ${question.id}; revision: ${question.revision}`, `%\nQuestion ID: ${question.id}; revision: ${question.revision}\n%`)?.id ?? null : null;
  const agentAnswerAuditLine = "Answer source: agent";
  const takeoverLine = "Owner replaced the Oracle answer with the same choice";
  /** Written in the answer transaction of a takeover that sends nothing itself; a takeover with new files tells the asker and carries no such line. */
  const quietTakeoverLine = "Owner notice: none";
  const answerRevisionLine = (question: TaskQuestion) => `Question ID: ${question.id}; revision: ${question.revision}`;
  const answerAudit = (question: TaskQuestion) => db.prepare<[string, string, string], { id: string; body: string }>(
    "SELECT id, body FROM comments WHERE task_id = ? AND kind = 'system' AND author_name = ? AND body LIKE ? ORDER BY id DESC LIMIT 1",
  ).get(question.taskId, question.answeredBy ?? "", `%\n${answerRevisionLine(question)}`);
  // Called by every question write, inside its transaction, after the question state is saved.
  const syncDecisionLabel = (taskId: string) => {
    // The held checks come first: the label below reads them.
    refreshCheckFlow(db, taskId);
    // With no open check left, the answers held for the agent are due, whichever write closed the last one.
    outbox.release(taskId);
    const unanswered = db.prepare<[string], { id: string }>(`SELECT q.id FROM task_questions q WHERE q.task_id=? AND ${UNANSWERED_QUESTION} LIMIT 1`).get(taskId);
    if (!unanswered) endPauses(db, taskId, "signal_cleared", "system", { signal: "owner_question" });
    const task = store.tasks.getTask(taskId)!;
    const name = getWorkflowPolicy(store.tasks.getProject(task.projectId)!).ownerDecisionLabel;
    if (!name) return;
    const questions = listQuestions(taskId);
    const { held } = checkFlow(questions);
    // Owner action: a decision Oracle holds is not waited on from the owner; the end of the pause above still counts it as pending.
    const oracle = oracleHeldIds(db, taskId);
    const open = questions.some((question) => isWaitingOnOwner(question, held) && !oracle.has(question.id));
    let label = store.tasks.listLabels(task.projectId).find((item) => item.name === name);
    if (open) {
      label ??= store.tasks.createLabel({ projectId: task.projectId, name, color: "blue" });
      store.tasks.addTaskLabel(taskId, label.id);
    } else if (label) {
      store.tasks.removeTaskLabel(taskId, label.id);
    }
  };
  // One project-wide read grouped by task, in the same per-task order (id) as listQuestions.
  const listQuestionsForProject = (projectId: string, { archive = false } = {}) => {
    const byTask = new Map<string, TaskQuestion[]>();
    for (const row of db
      .prepare<[string], { task_id: string; payload: string }>(
        `SELECT q.task_id, q.payload FROM task_questions q JOIN tasks t ON t.id = q.task_id
         WHERE t.project_id = ? ${archive ? 'AND NOT EXISTS (SELECT 1 FROM plan_iteration_holds h WHERE h.question_id=q.id)' : ''} ORDER BY q.task_id, q.id`,
      )
      .all(projectId)) {
      const list = byTask.get(row.task_id) ?? [];
      list.push(questionSchema.parse(JSON.parse(row.payload)));
      byTask.set(row.task_id, list);
    }
    return byTask;
  };
  const listTemplates = (projectId: string): DescriptionTemplate[] =>
    db
      .prepare<
        [string],
        {
          id: string;
          project_id: string;
          name: string;
          body: string;
          label_id: string | null;
          created_at: string;
          updated_at: string;
        }
      >("SELECT * FROM description_templates WHERE project_id = ? ORDER BY id")
      .all(projectId)
      .map((row) =>
        templateSchema.parse({
          id: row.id,
          projectId: row.project_id,
          name: row.name,
          body: row.body,
          labelId: row.label_id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }),
      );
  const applyTemplate = (
    projectId: string,
    name: string | undefined,
    labelIds: readonly string[],
    description = "",
  ) => {
    assertNoSecrets(name, "template name");
    const templates = listTemplates(projectId);
    const matches = name
      ? templates.filter(
          (template) => template.name.toLowerCase() === name.toLowerCase(),
        )
      : templates.filter(
          (template) => template.labelId && labelIds.includes(template.labelId),
        );
    if (name && matches.length === 0) throw new Error("Template not found");
    if (matches.length > 1)
      throw new Error(
        "Several labels have description templates; choose --template explicitly",
      );
    return matches[0]
      ? `${matches[0].body}${description.trim() ? `\n\n${description}` : ""}`
      : description;
  };
  // The migration only writes durable data. Complete store-level withdrawal side effects once after startup.
  const reconcileRetirements = () => {
  const retiredTasks = store.transaction(() => {
    const rows = db.prepare<[], {question_id: string; task_id: string; project_id: string}>("SELECT question_id,task_id,project_id FROM plan_iteration_retirements").all();
    for (const row of rows) {
      if (store.tasks.getTask(row.task_id)) {
        const question = getQuestion(row.question_id);
        syncDecisionLabel(row.task_id);
        store.tasks.createComment({ taskId: row.task_id, kind: "system", authorName: "Work Board", body: `Question withdrawn by ${question.withdrawnBy} (revision ${question.revision}): ${firstWords(question.prompt)} — Reason: ${question.withdrawReason}` });
      }
      db.prepare("DELETE FROM plan_iteration_retirements WHERE question_id=?").run(row.question_id);
    }
    return rows;
  });
  for (const row of retiredTasks) {
    bb.realtime.publish("tasks:changed", { taskId: row.task_id, projectId: row.project_id });
    bb.realtime.publish("comments:changed", { taskId: row.task_id });
  }
  };

  // A return to the owner refreshes the card's counts, label and attention even though no revision changed.
  bindOracleHooks(bb, {
    refresh: (taskId) => { if (store.tasks.getTask(taskId)) store.transaction(() => syncDecisionLabel(taskId)); },
    lateOracle: async (closureId, threadId) => { store.tasks.closures.addOracle(closureId, threadId); await store.closures.lateLink(closureId, threadId); },
  });

  /** The route follows the saved answer in the same write: the new revision is the one Oracle answered, and only an unbroken route can take it. */
  const markOracleAnswered = (next: TaskQuestion, fromRevision: number, generation: number) => {
    const written = db.prepare("UPDATE oracle_routes SET revision=?, state='answered', answered_revision=?, updated_at=? WHERE question_id=? AND revision=? AND generation=? AND state IN ('pending','assigned','answered')")
      .run(next.revision, next.revision, new Date().toISOString(), next.id, fromRevision, generation).changes === 1;
    if (!written) throw new OracleRefusal("The question changed while the answer was being saved.");
  };
  /**
   * Inside the write transaction, before anything is changed: the verified caller may answer this exact revision of this question as Oracle.
   * `initial` answers an open revision Oracle holds; `change` revises Oracle's own answer on its current revision with the assignment unbroken.
   * Every failure leaves the question, route, comments and notifications untouched, and none names the binding.
   */
  const authorizeOracle = (current: TaskQuestion, input: AnswerInput, oracle: OracleCaller): { mode: "initial" | "change"; generation: number; audience: OracleAudience } => {
    const task = store.tasks.getTask(current.taskId);
    const project = task && store.tasks.getProject(task.projectId);
    if (!task || !project || task.id !== oracle.cardId) throw new OracleRefusal("This question is not on that card.");
    if (task.archivedAt || isClosedStatus(project, task.status)) throw new OracleRefusal("The card is closed; the owner decides.");
    // The route says which Oracle holds the question; only the UI Oracle's routes may hold a check.
    const audience = db.prepare<[string], { audience: OracleAudience }>("SELECT audience FROM oracle_routes WHERE question_id=?").get(current.id)?.audience ?? "decision";
    if (((current.kind ?? "decision") !== "decision" && audience !== "ui") || current.spec) throw new OracleRefusal("This kind of question is answered by the owner.");
    if (current.withdrawnAt || current.supersededBy) throw new OracleRefusal("This question was withdrawn or replaced.");
    const settings = db.prepare<[string, string], { mode: string; thread_id: string | null; bb_project_id: string | null; generation: number }>(`SELECT mode, thread_id, bb_project_id, generation FROM ${ORACLE_BINDINGS} WHERE task_id=? AND audience=?`).get(task.id, audience);
    const ref = { questionId: current.id, revision: current.revision, generation: settings?.generation ?? 0 };
    // The revision in the brief of a session that is not bound yet: the only refusal worth repeating the call after.
    if (settings?.mode === "autonomous" && !settings.thread_id && settings.bb_project_id === oracle.projectId && input.revision === current.revision && isQuestionOpen(current)) {
      const route = liveRoute(db, ref, ["pending"]);
      if (route?.delivery === "in_flight" && !route.thread_id) throw new OracleRefusal("Work Board has not registered this session yet. Nothing changed: make the same call again in a few seconds.");
    }
    if (!settings || settings.mode !== "autonomous" || settings.thread_id !== oracle.threadId || settings.bb_project_id !== oracle.projectId)
      throw new OracleRefusal("This session is not authorized to answer this question.");
    if (input.revision !== current.revision) throw new OracleRefusal("The revision is stale. Read the current question from the latest message and do not retry an old revision.");
    if (isQuestionOpen(current)) {
      const route = liveRoute(db, ref);
      if (!route || route.thread_id !== oracle.threadId || route.bb_project_id !== oracle.projectId || route.delivery === "queued")
        throw new OracleRefusal("This question is not assigned to this session.");
      return { mode: "initial", generation: settings.generation, audience };
    }
    const route = answeredRoute(db, ref);
    if (!route || route.answered_revision !== current.revision || route.thread_id !== oracle.threadId || route.bb_project_id !== oracle.projectId || current.answeredBy !== ORACLE_NAMES[audience])
      throw new OracleRefusal("This answer can no longer be changed by this session.");
    return { mode: "change", generation: settings.generation, audience };
  };

  async function answerQuestion(input: AnswerInput, delegation?: { threadId: string; request: string }, peer = false, oracle?: OracleCaller): Promise<Awaited<ReturnType<AnswerHandler>> & { effects?: Promise<OracleEffects> }> {
    if (!oracle && isReservedOracleName(input.authorName)) throw new Error(`The author name ${input.authorName!.trim().toLowerCase() === "oracle" ? ORACLE_NAMES.decision : ORACLE_NAMES.ui} is reserved for verified Oracle answers`);
    const iteration = iterationQuestion(db, input.questionId);
    if (iteration) {
      if (!oracle && (delegation || input.agentAnswer || peer)) throw new Error("Only the owner app answers a plan iteration decision");
      const [option] = input.selectedOptionIds;
      if (!option || input.selectedOptionIds.length !== 1 || (!oracle && input.answerText?.trim()) || input.attachmentIds?.length) throw new Error(oracle ? "Choose exactly one listed option" : "Choose Allow more revisions or Split card");
      const closureBefore = store.tasks.closures.currentId(iteration.task_id);
      const result = store.transaction(() => {
        let granted: { generation: number } | undefined;
        const current = getQuestion(iteration.question_id);
        if (oracle) {
          granted = authorizeOracle(current, input, oracle);
          // A same-choice replay is refused as it is for any Oracle answer; the owner's takeover with the same choice is handled below.
          if (current.selectedOptionIds[0] === option) throw new OracleRefusal("That answer is already saved.");
        }
        const answer = answerIterationQuestion(db, store.tasks, iteration, input.revision, option, oracle ? { name: ORACLE_AUTHOR, oracle: true } : { name: "Owner app", oracle: false },
          // Recorded inside the answer, before a Close answer's status move retires the route.
          oracle && granted ? (saved) => {
            if (input.answerText?.trim()) {
              const opinion = { questionId: current.id, revision: contentRevision(current), selectedOptionIds: [option], answerText: input.answerText };
              writeOpinion(current, opinion, "decision");
              writeOpinion(current, { ...opinion, revision: saved.revision }, "decision");
            }
            markOracleAnswered(saved, input.revision, granted.generation);
          } : undefined);
        if (answer.commentId) {
          if (!oracle) releaseQuestionRoutes(db, iteration.question_id, "owner_answer");
          syncDecisionLabel(iteration.task_id);
        }
        return answer;
      });
      const after = async () => {
        if (!result.commentId) return;
        changed(result.question.taskId);
        bb.realtime.publish("comments:changed", { taskId: result.question.taskId });
        void drainIterationNotices(bb);
        const closureAfter = store.tasks.closures.currentId(iteration.task_id);
        if (closureAfter && closureAfter !== closureBefore) await store.closures.onClosed(closureAfter);
      };
      if (!oracle) { await after(); return { question: result.question, commentId: result.commentId, attachmentIds: [] }; }
      // The committed decision is returned at once; what follows runs apart and is reported apart.
      const effects: OracleEffects = { transport: "none", bookkeeping: "ok" };
      return { question: result.question, commentId: result.commentId, attachmentIds: [], effects: after().catch((error: unknown) => {
        effects.bookkeeping = "failed";
        bb.log.warn(`oracle_answer_post_commit_failed question=${result.question.id} revision=${result.question.revision} cause=${errorMessage(error).slice(0, 80)}`);
      }).then(() => effects) };
    }
    if (!delegation && !oracle && delegatedAnswerThread(input.authorName)) throw new Error("Use the manager's session CLI to answer for the owner");
    // An Oracle answer takes the name of the Oracle that holds the question, known once it is authorized inside the write.
    let authorName = delegation ? `agent (${delegation.threadId}) for the owner` : input.authorName;
    let attribution = delegation ? `Answered by @thread:${delegation.threadId} for the owner` : null;
    let withdrawn = false;
    let debtEvent = false, sameAnswer = false, takeover = false;
    let notice = "";
    let comment: ReturnType<typeof store.tasks.createComment> | undefined;
    let wake: Wake = null;
    let outcome: "held" | "due" | "none" | undefined;
    const question = store.transaction(() => {
      const current = getQuestion(input.questionId);
      const granted = oracle ? authorizeOracle(current, input, oracle) : undefined;
      if (granted) {
        authorName = ORACLE_NAMES[granted.audience];
        attribution = `Answered by ${authorName} (autonomous mode)`;
      }
      assertQuestionCurrent(current);
      const before = openDecisionIds(db, current.taskId).length;
      const attachmentIds = input.attachmentIds ?? [];
      if (oracle && attachmentIds.length) throw new OracleRefusal("Attachments are not accepted from Oracle.");
      if (new Set(attachmentIds).size !== attachmentIds.length) throw new Error("Duplicate attachment IDs");
      for (const id of attachmentIds) {
        const attachment = store.tasks.getAttachment(id);
        if (!attachment || attachment.taskId !== current.taskId || attachment.commentId)
          throw new Error("Attachment must belong to this task and not to a comment");
      }
      if (attachmentIds.length && !input.selectedOptionIds.length && !input.answerText?.trim())
        throw new Error("Attachments require an answer");
      // A stored understanding question of release 0.126.0 can unlock a plan submit, so only the owner answers it.
      if ((delegation || input.agentAnswer) && current.spec) throw new Error("Only the owner answers an understanding question");
      if (input.revision !== current.revision)
        throw new Error("Question changed; reload it before answering");
      const clearing = !input.selectedOptionIds.length && !input.answerText?.trim();
      if (oracle && clearing) throw new OracleRefusal("Oracle cannot clear an answer.");
      if (granted && current.kind === "check") {
        if (input.selectedOptionIds.length !== 1) throw new OracleRefusal("A check takes exactly one listed option in selectedOptionIds.");
        if (!input.answerText?.trim() && verdictOf({ options: current.options, selectedOptionIds: input.selectedOptionIds, answerText: null }) === "problem")
          throw new OracleRefusal("A Reject needs your remarks in answerText.");
      }
      if (delegation) {
        const task = store.tasks.getTask(current.taskId)!;
        if (configuredManager(db, task.projectId) !== delegation.threadId)
          throw new Error("Only the card project's configured manager may answer for the owner");
        if (clearing) throw new Error("The manager can save an answer for the owner; clearing remains an owner action");
        if (!isQuestionOpen(current)) throw new Error("Only an open question may be answered for the owner");
      }
      const explanation = oracle && granted?.audience === "decision" && (current.kind ?? "decision") === "decision" && current.mode === "single" && input.selectedOptionIds.length === 1 ? input.answerText?.trim() : undefined;
      let next;
      try {
        next = questionSchema.parse({
          ...current,
          // Free text is always allowed now; stamping it keeps answered records valid under the pre-0.33 rule.
          allowOther: true,
          selectedOptionIds: input.selectedOptionIds,
          answerText: explanation ? null : input.answerText?.trim() || null,
          answeredBy:
            (input.selectedOptionIds.length || input.answerText?.trim())
              ? authorName
              : null,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
        });
      } catch (error) {
        if (oracle) throw new OracleRefusal("That answer does not fit this question: choose listed option IDs, at most one for a single-choice question.");
        throw error;
      }
      try { assertNoSecretsInValue(next, "question"); }
      catch (error) { if (oracle) throw new OracleRefusal("The answer looks like it contains a secret, so it was not saved."); throw error; }
      // Attachments make a save a change, but only options and text make it a new answer.
      sameAnswer = JSON.stringify([...current.selectedOptionIds].sort()) === JSON.stringify([...next.selectedOptionIds].sort()) && current.answerText === next.answerText;
      // The owner replacing Oracle's answer with the same choice is a deliberate takeover: its own attribution is saved, and no effect is repeated.
      takeover = !oracle && !delegation && sameAnswer && !clearing && isOracleName(current.answeredBy);
      if (sameAnswer && oracle) throw new OracleRefusal("That answer is already saved.");
      if (sameAnswer && !attachmentIds.length && !takeover) return current;
      next.history = [...current.history, questionSnapshot(current)];
      db.prepare<[string, string]>(
        "UPDATE task_questions SET payload = ? WHERE id = ?",
      ).run(JSON.stringify(next), next.id);
      // Withdrawing an answer changes its revision, not the question content.
      if (clearing) db.prepare(`INSERT INTO oracle_opinions(question_id, revision, payload)
        SELECT question_id, ?, payload FROM oracle_opinions WHERE question_id=? AND revision=?`)
        .run(next.revision, current.id, contentRevision(current));
      if (oracle && granted && explanation) writeOpinion(current, { questionId: current.id, revision: contentRevision(current), selectedOptionIds: input.selectedOptionIds, answerText: explanation }, granted.audience);
      if (oracle && granted) markOracleAnswered(next, current.revision, granted.generation);
      else releaseQuestionRoutes(db, next.id, "owner_answer");
      syncDecisionLabel(next.taskId);
      wake = decisionTransition(next.taskId, before);
      const answer = answerOf(next), previous = answerOf(current);
      // A saved, non-empty answer to a decision is a plan-debt trigger of the card's open episode.
      if ((next.kind ?? "decision") === "decision" && answer && !sameAnswer) debtEvent = recordPlanDebtEvent(db, next.taskId, `answer:${next.id}:${next.revision}`);
      withdrawn = !answer && Boolean(previous);
      comment = store.tasks.createComment({
        taskId: next.taskId,
        kind: "system",
        authorName,
        body: [
          `Question: ${next.prompt}`,
          answer ? `Answer: ${answer}` : withdrawn ? `Answer withdrawn (was: ${previous})` : "Answer: (cleared)",
          // Keep the request's lines distinct from the metadata read by answerCommentId and the outbox.
          ...(delegation ? [attribution, "Owner request:", ...delegation.request.split(/\r\n|\r|\n/).map(line => `> ${line}`)] : []),
          ...(input.agentAnswer ? [agentAnswerAuditLine] : []),
          ...(oracle ? [ORACLE_ANSWER_SOURCE_LINE] : []),
          ...(takeover ? [takeoverLine, ...(attachmentIds.length ? [] : [quietTakeoverLine])] : []),
          answerRevisionLine(next),
        ].join("\n"),
      });
      // Delivered as Markdown, so each part is its own paragraph instead of one run-on line.
      notice = [
        ...(attribution ? [attribution] : []),
        `**Question:** ${next.prompt}`,
        answer ? `**Answer:** ${answer}` : withdrawn ? `**Answer withdrawn** (was: ${previous})` : "**Answer:** (cleared)",
        ...(explanation ? [`**Oracle explanation:** ${explanation}`] : []),
        `Question ID: ${next.id}; revision: ${next.revision}`,
      ].join("\n\n");
      for (const id of attachmentIds) db.prepare<[string, string]>(
        "UPDATE attachments SET task_id = NULL, comment_id = ? WHERE id = ?",
      ).run(comment.id, id);
      // A check answer goes through the outbox, written with the answer; a decision is sent directly below.
      // A takeover of a check with the same choice and no files says nothing new: the Oracle's answer, sent or still held, stands.
      if (next.kind === "check" && takeover && !attachmentIds.length) outbox.release(next.taskId);
      else if (next.kind === "check") {
        const attachmentLines = store.tasks.listAttachmentsForComment(comment.id).map(a => `Attachment: ${a.fileName} (${a.sizeBytes} bytes) — \`bb work-board attachment get ${a.id} --out <path>\``);
        outcome = outbox.record({ question: next, previous: current, commentId: comment.id, authorName, block: notice, attachmentLines });
      }
      return next;
    });
    // Everything below runs after the commit. For Oracle it can fail without undoing the answer, so its failures are reported apart from the saved revision.
    const finish = async (effects: OracleEffects): Promise<Awaited<ReturnType<AnswerHandler>>> => {
      const commentId = comment?.id ?? answerCommentId(question);
      const attachments = commentId ? store.tasks.listAttachmentsForComment(commentId) : [];
      const result = { commentId, attachmentIds: attachments.map(a => a.id) };
      changed(question.taskId);
      if (!comment) return { ...result, question, notification: "unchanged" as const };
      bb.realtime.publish("comments:changed", { taskId: question.taskId });
      // Registered before any await, so a drain started by someone else cannot send the answer unseen.
      const delivered = outcome === "due" ? outbox.watch(comment.id) : undefined;
      const planWake = await announce(wake, oracle ? "oracle" : undefined);
      // Its own message, after the answer's delivery below and outside it: the reminder has its own receipts.
      const remind = () => (debtEvent ? planDebtService(bb, store.tasks).drain() : undefined);
      // A takeover with the same choice changes who decided, not what was decided: the asker already has the answer. New files are news, so they go out as for any answer.
      if (takeover && !(input.attachmentIds?.length)) { await remind(); return { ...result, question, notification: "none" as const, ...(planWake ? { planWake } : {}) }; }
      if (outcome === "held") return { ...result, question, notification: "held" as const, ...(planWake ? { planWake } : {}) };
      if (outcome === "none") { await remind(); return { ...result, question, notification: "none" as const, ...(planWake ? { planWake } : {}) }; }
      if (delivered) {
        await outbox.drain().catch((error: unknown) => bb.log.warn(`check answer delivery failed: ${errorMessage(error)}`));
        const sent = delivered();
        await remind();
        return { ...result, question, notification: sent ? ("sent" as const) : sent === undefined ? ("none" as const) : ("failed" as const), ...(planWake ? { planWake } : {}) };
      }
      const threadId = question.askedByThread ?? defaultTaskThreadId(store.tasks, question.taskId, comment.id);
      if (!threadId) { await remind(); return { ...result, question, notification: "none" as const, ...(planWake ? { planWake } : {}) }; }
      const key = taskKey(question.taskId);
      let fenced = false;
      const successor = () => findQuestion(question.id)?.supersededBy;
      // The committed answer revision is the fence. The only later revision that may still send it is the immediate same-choice owner takeover, which sends nothing of its own.
      const sameSavedAnswer = () => {
        const live = findQuestion(question.id);
        if (!live || live.withdrawnAt || isQuestionOpen(live)) return false;
        if (live.revision === question.revision) return true;
        return live.revision === question.revision + 1 && !isOracleName(live.answeredBy)
          && JSON.stringify([...live.selectedOptionIds].sort()) === JSON.stringify([...question.selectedOptionIds].sort()) && live.answerText === question.answerText
          && quietTakeover(live);
      };
      // The explicitly quiet takeover: its record, written with the answer, says it sent nothing, so this notice is the only one. Later changes to attachments do not matter.
      const quietTakeover = (live: TaskQuestion) => {
        const recordId = answerCommentId(live);
        const body = recordId ? db.prepare<[string], { body: string }>("SELECT body FROM comments WHERE id=?").get(recordId)?.body ?? "" : "";
        return body.includes(takeoverLine) && body.includes(quietTakeoverLine);
      };
      // A successor on another card is read there: the message names that card, not this one.
      const successorKey = () => { const other = successor() && findQuestion(successor()!); return other ? taskKey(other.taskId) : key; };
      const notifiedCount = await deliverCommentToLatestAgent(bb, store.tasks, {
        taskId: question.taskId,
        commentId: comment.id,
        // Built at dispatch, so a replacement committed by then is named; queued text cannot change later, so never call it open again.
        body: () => [
          notice,
          ...(withdrawn ? [`The owner withdrew this answer. Do not act on the earlier answer, and undo or report anything you already did because of it (for example, move the task back if you changed its status).${successor() ? ` This check is superseded by ${successor()}${successorKey() !== key ? ` on ${successorKey()}` : ""}: act on that question.` : ""} Before you act further, read this question's id, revision and \`supersededBy\` with \`bb work-board question list ${key}\`; when \`supersededBy\` is set, act on that successor instead${successorKey() !== key ? ` (\`bb work-board question list ${successorKey()}\`)` : ""}.`] : []),
          ...attachments.map(a => `Attachment: ${a.fileName} (${a.sizeBytes} bytes) — \`bb work-board attachment get ${a.id} --out <path>\``),
          `Read the current saved decision with \`bb work-board question list ${key} --json\` before continuing.`,
        ].join("\n\n"),
        authorName,
        threadId,
        mode: "queue-if-active",
        replyHint: false,
        // A positive answer to a check superseded after it was saved is stale and dropped; a withdrawal always goes out,
        // or the thread could keep acting on the answer it already received.
        // An Oracle notice not yet sent is checked against the latest committed answer: a different answer saved meanwhile (by the owner, or by Oracle itself) drops it,
        // while the owner taking over the identical choice keeps it, since that takeover sends nothing of its own.
        wanted: () => { const send = withdrawn || (!successor() && (!oracle || sameSavedAnswer())); if (!send) fenced = true; return send; },
      });
      effects.transport = notifiedCount ? "sent" : fenced ? "suppressed" : "failed";
      // Bookkeeping is its own outcome: a notice the host accepted stays sent when the card's record of it cannot be written.
      try {
        store.transaction(() =>
          store.tasks.updateComment(comment!.id, { notifiedCount }),
        );
        bb.realtime.publish("comments:changed", { taskId: question.taskId });
      } catch (error) {
        if (!oracle) throw error;
        effects.bookkeeping = "failed";
        bb.log.warn(`oracle_answer_bookkeeping_failed question=${question.id} revision=${question.revision} cause=${errorMessage(error).slice(0, 80)}`);
      }
      await remind();
      return {
        ...result,
        question,
        notification: notifiedCount ? ("sent" as const) : !withdrawn && successor() ? ("none" as const) : ("failed" as const),
        ...(planWake ? { planWake } : {}),
      };
    };
    if (!oracle) return finish({ transport: "none", bookkeeping: "ok" });
    // The committed revision goes back without waiting for the reviewer wake, the asker's notice or the bookkeeping; those run apart and report apart.
    const effects: OracleEffects = { transport: "none", bookkeeping: "ok" };
    return { commentId: comment?.id ?? null, attachmentIds: [], question, effects: finish(effects).then(() => effects, (error: unknown) => {
      effects.bookkeeping = "failed";
      bb.log.warn(`oracle_answer_post_commit_failed question=${question.id} revision=${question.revision} cause=${errorMessage(error).slice(0, 80)}`);
      return effects;
    }) };
  }

  async function answerQuestionFromSession(input: AnswerInput, threadId: string, ownerRequest: string | undefined, signal?: AbortSignal) {
    const question = getQuestion(input.questionId);
    if (question.spec) throw new Error("Only the owner answers an understanding question");
    if (iterationQuestion(db, question.id)) throw new Error("Only the owner app answers a plan iteration decision");
    const task = store.tasks.getTask(question.taskId)!;
    if (configuredManager(db, task.projectId) !== threadId)
      throw new Error("Only the card project's configured manager may answer for the owner");
    const request = await checkOwnerRequest(bb, ownerRequest, signal);
    return answerQuestion(input, { threadId, request });
  }

  const handlers: Pick<
    PluginRpcHandlers<typeof tasksRpcContract>,
    | "listQuestions"
    | "requestOracleOpinion"
    | "questionCounts"
    | "createQuestion"
    | "answerQuestion"
    | "updateQuestion"
    | "withdrawQuestion"
    | "deleteQuestion"
    | "listTemplates"
    | "setTemplate"
    | "deleteTemplate"
  > = {
    listQuestions: ({ taskId }) => { const oracleThreadId = cardOracleThread(db, taskId), uiOracleThreadId = cardOracleThread(db, taskId, "ui"); return { ...(oracleThreadId ? { oracleThreadId } : {}), ...(uiOracleThreadId ? { uiOracleThreadId } : {}), questions: listQuestions(taskId).map(question => {
      const commentId = answerCommentId(question);
      const supersedesTask = linkedTask(question, question.supersedes);
      const supersededByTask = linkedTask(question, question.supersededBy);
      const oracle = oracleView(db, question);
      const mockup = uiMark(db, question.id, question.revision)?.mockup;
      const opinionRow = db.prepare<[string, number], { payload: string }>("SELECT payload FROM oracle_opinions WHERE question_id=? AND revision=?").get(question.id, contentRevision(question));
      const opinion = opinionRow ? JSON.parse(opinionRow.payload) : undefined;
      const request = opinionRequest(bb, question.id, contentRevision(question));
      const eligible = isQuestionOpen(question) && !!captureOracle(db, question, true);
      const oracleOpinionRequest = eligible && !opinion ? (request?.state === "pending" ? { state: "pending" as const } : request?.state === "failed" ? { state: "failed" as const, reason: request.reason } : request?.state === "completed" ? undefined : { state: "available" as const }) : undefined;
      return { ...question, ...(oracleOpinionRequest ? { oracleOpinionRequest } : {}), ...(opinion ? { opinion } : {}), ...(mockup && isMockupLink(mockup) ? { mockupUrl: mockup } : {}), ...(supersedesTask ? { supersedesTask } : {}), ...(supersededByTask ? { supersededByTask } : {}), ...(oracle ? { oracle } : {}), answerCommentId: commentId,
        answerAttachments: commentId ? store.tasks.listAttachmentsForComment(commentId).map(({ id, fileName, mime, sizeBytes }) => ({ id, fileName, mime, sizeBytes })) : [] };
    }) }; },
    requestOracleOpinion: ({ questionId, revision }) => {
      const question = getQuestion(questionId);
      if (question.revision !== revision || !isQuestionOpen(question)) throw new Error("This question has changed or is no longer open.");
      const existing = opinionRequest(bb, questionId, revision);
      if (existing && existing.state !== "failed") return { ok: true as const };
      const snapshot = captureOracle(db, question, true);
      if (!snapshot) throw new Error("This question is not eligible for an Oracle opinion.");
      beginOpinionRequest(bb, snapshot, revision);
      return { ok: true as const };
    },
    questionCounts: ({ taskIds }) => ({
      counts: taskIds.length ? db.prepare<string[], { taskId: string; unanswered: number; decisions: number; checks: number; waitingOnOwner: number; newestUnansweredAt: string | null }>(`
        SELECT t.id AS taskId,
          (SELECT COUNT(*) FROM task_questions q WHERE q.task_id=t.id AND ${OWNER_QUESTION}) AS unanswered,
          (SELECT COUNT(*) FROM task_questions q WHERE q.task_id=t.id AND ${OWNER_QUESTION} AND COALESCE(json_extract(q.payload, '$.kind'), 'decision')='decision') AS decisions,
          (SELECT COUNT(*) FROM task_questions q WHERE q.task_id=t.id AND ${OWNER_QUESTION} AND json_extract(q.payload, '$.kind')='check') AS checks,
          (${WAITING_ON_OWNER}) AS waitingOnOwner,
          ${NEWEST_UNANSWERED} AS newestUnansweredAt
        FROM tasks t WHERE t.id IN (${taskIds.map(() => "?").join(",")})
      `).all(...taskIds).map(row => ({ ...row, waitingOnOwner: Boolean(row.waitingOnOwner) })) : [],
    }),
    async createQuestion(input) {
      requireTask(input.taskId);
      assertQuestionShape(input.prompt, input.steps ?? []);
      assertStepsAtomic(input.steps ?? []);
      assertStepsSingleAction(input.steps ?? []);
      assertNotPlanQuestion(input.taskId, input.prompt, input.steps ?? []);
      if (input.supersedes && input.kind !== "check")
        throw new Error("--supersedes replaces an owner check, so the new question must be --kind check; ask a decision without --supersedes.");
      if (input.mockup && !input.ui) throw new Error("--mockup requires --ui");
      if (input.ui && input.kind === "check" && !input.mockup)
        throw new Error("A --ui check needs --mockup ATTACHMENT_ID or an http(s) link, what the UI Oracle looks at. Acceptance of the installed product stays with the owner: ask it without --ui.");
      if (input.mockup) assertMockup(input.taskId, input.mockup);
      const now = new Date().toISOString();
      const question = questionSchema.parse({
        id: createUlid(),
        taskId: input.taskId,
        kind: input.kind ?? "decision",
        askedByThread: input.askedByThread ?? null,
        ...(input.kind === "check" && input.beyondDesign ? { beyondDesign: input.beyondDesign } : {}),
        prompt: input.prompt,
        steps: input.steps ?? [],
        mode: input.mode,
        allowOther: true,
        options: (input.kind === "check" && !input.options.length ? ["Approve", "Reject"] : input.options).map((option) => ({
          ...(typeof option === "string" ? { label: option } : option),
          id: createUlid(),
        })),
        selectedOptionIds: [],
        answeredBy: null,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        ...(input.supersedes ? { supersedes: input.supersedes.questionId } : {}),
      });
      assertNoSecretsInValue(question, "question");
      // A named source other than the target's own card replaces the check across cards; its facts are read here and again in the write.
      const cross = input.supersedes?.taskId && input.supersedes.taskId !== input.taskId ? { ...input.supersedes, taskId: input.supersedes.taskId } : undefined;
      const predecessor = cross ? crossCardPredecessor(input.taskId, cross) : input.supersedes ? findQuestion(input.supersedes.questionId) : undefined;
      if (input.supersedes && !cross && (!predecessor || predecessor.taskId !== input.taskId))
        throw new Error(`Question ${input.supersedes.questionId} is not on ${taskKey(input.taskId)}; --supersedes names a check on the same card (see \`bb work-board question list ${taskKey(input.taskId)}\`).`);
      const warnings: string[] = [];
      if (input.ui && !input.mockup)
        warnings.push("This question has no mockup, so it goes as an ordinary decision. The UI Oracle sees it only with a mockup: add --mockup ATTACHMENT_ID or an http(s) link with `question update`.");
      if (input.supersedes && !input.ui && predecessor && uiMark(db, predecessor.id, predecessor.revision))
        warnings.push(`Check ${predecessor.id} was asked with --ui; this one goes to the owner. To send it to the UI Oracle, pass --ui --mockup ATTACHMENT_ID or an http(s) link.`);
      let sourceTaskId: string | undefined;
      let oracleSnapshot: OracleSnapshot | undefined;
      const wake = store.transaction(() => {
        const before = openDecisionIds(db, question.taskId).length;
        const key = taskKey(question.taskId);
        if (cross) {
          // Every fact is read again in this write, so of two replacements only one wins and a refusal leaves both cards as they were.
          const target = crossCardPredecessor(question.taskId, cross);
          sourceTaskId = target.taskId;
          db.prepare<[string, string]>("UPDATE task_questions SET payload = ? WHERE id = ?")
            .run(JSON.stringify(questionSchema.parse({ ...target, supersededBy: question.id, supersededAt: now })), target.id);
          outbox.dropUnsent(target.id);
          releaseQuestionRoutes(db, target.id, "superseded");
        } else if (input.supersedes) {
          // Read and linked in the same write as the insert, so of two replacements of one check only one wins.
          const { questionId, revision } = input.supersedes;
          const target = findQuestion(questionId);
          if (!target || target.taskId !== question.taskId)
            throw new Error(`Question ${questionId} is not on ${key}; --supersedes names a check on the same card (see \`bb work-board question list ${key}\`).`);
          assertNotWithdrawn(target);
          if (target.kind !== "check")
            throw new Error(`Question ${questionId} is a decision; --supersedes replaces only a check. Change a decision with \`bb work-board question update ${key} --question ${questionId} --revision ${target.revision}\`.`);
          if (target.supersededBy)
            throw new Error(`Question ${questionId} is already superseded by ${target.supersededBy}; supersede that check instead.`);
          if (target.revision !== revision)
            throw new Error(`Question ${questionId} is now at revision ${target.revision} (${stateOf(target)}), not ${revision}; read it with \`bb work-board question list ${key}\` and supersede the revision you mean to replace.`);
          db.prepare<[string, string]>("UPDATE task_questions SET payload = ? WHERE id = ?")
            .run(JSON.stringify(questionSchema.parse({ ...target, supersededBy: question.id, supersededAt: now })), target.id);
          // The agent never saw an answer that was still waiting to be sent; the replacement is asked in its place.
          outbox.dropUnsent(target.id);
          releaseQuestionRoutes(db, target.id, "superseded");
        } else if (question.kind === "check") {
          // Two checks may share a prompt and differ in their step targets, so a duplicate is saved and only warned about.
          const prompt = normalizedPrompt(question.prompt);
          for (const existing of listQuestions(question.taskId))
            if (existing.kind === "check" && !existing.supersededBy && !existing.withdrawnAt && normalizedPrompt(existing.prompt) === prompt)
              warnings.push(`Check ${existing.id} (revision ${existing.revision}, ${stateOf(existing)}) on ${key} has the same prompt; both are saved. ${checkGuidance(key, existing, question)} Then delete this new one with \`bb work-board question delete ${key} --question ${question.id} --revision 1\` unless both are needed.`);
        }
        // Check in the same transaction as both the supersede link and the insert.
        if (question.kind === "check") assertNoCheckDuringPlanDebt(question.taskId);
        db.prepare<[string, string, string]>(
          "INSERT INTO task_questions (id, task_id, payload) VALUES (?, ?, ?)",
        ).run(question.id, question.taskId, JSON.stringify(question));
        recordReadiness(question, input);
        if (input.ui) saveUiMark(db, question.id, question.revision, input.mockup ?? null);
        if (question.kind === "check" && !input.supersedes) {
          const all = listQuestions(question.taskId);
          const heldBy = checkFlow(all).chainOf.get(question.id)!.heldBy;
          if (heldBy) warnings.push(heldCheckWarning(key, question, all.find((other) => other.id === heldBy.id)!, heldBy.number, input));
        }
        // Routed in the same write as the question, so no reader sees it as the owner's before it is Oracle's.
        oracleSnapshot = captureOracle(db, question);
        syncDecisionLabel(question.taskId);
        // The source card lost a rejection from its active checks: its holds, label and pauses follow in the same write.
        if (sourceTaskId) syncDecisionLabel(sourceTaskId);
        return decisionTransition(question.taskId, before);
      });
      if (input.smoke && question.kind === "check") bb.realtime.publish("comments:changed", { taskId: question.taskId });
      dispatchOracle(bb, oracleSnapshot);
      changed(question.taskId);
      if (sourceTaskId) changed(sourceTaskId);
      outbox.kick();
      const planWake = await announce(wake);
      return { question, ...(planWake ? { planWake } : {}), ...(warnings.length ? { warnings } : {}) };
    },
    answerQuestion: (input, context?: ExperimentalPluginRpcHandlerContext) => answerQuestion(input, undefined, context?.experimental_caller.kind === "plugin"),
    async updateQuestion(input) {
      const previous = getQuestion(input.questionId);
      if (iterationQuestion(db, previous.id)) throw new Error("This plan iteration decision cannot be edited or reopened");
      let wake: Wake = null;
      let oracleSnapshot: OracleSnapshot | undefined;
      const warnings: string[] = [];
      const question = store.transaction(() => {
        const current = getQuestion(input.questionId);
        assertQuestionCurrent(current);
        const before = openDecisionIds(db, current.taskId).length;
        if (current.revision !== input.revision)
          throw new Error("Question changed; reload it before editing");
        if (
          input.options.some(
            (option) =>
              option.id &&
              !current.options.some((existing) => existing.id === option.id),
          )
        )
          throw new Error("Option ID does not belong to this question");
        const options = input.options.map((option) => ({
          ...option,
          id: option.id ?? createUlid(),
          label: option.label.trim(),
        }));
        const content = {
          prompt: input.prompt.trim(),
          steps: input.steps?.map((step) => step.trim()) ?? current.steps,
          ...(current.kind === "check" && input.beyondDesign ? { beyondDesign: input.beyondDesign } : {}),
          mode: input.mode,
          options,
          allowOther: true,
        };
        const unchanged = Object.entries(content).every(
          ([key, value]) =>
            JSON.stringify(value) ===
            JSON.stringify(current[key as keyof typeof content]),
        );
        const mark = uiMark(db, current.id, current.revision);
        if (input.mockup) {
          if (!mark) throw new Error("--mockup applies to a question asked with --ui; ask a new question with --ui --mockup");
          assertMockup(current.taskId, input.mockup);
        }
        const newMockup = input.mockup !== undefined && input.mockup !== mark?.mockup;
        if (unchanged && !input.reopen && !newMockup) return current;
        if (current.answeredBy && !input.reopen)
          throw new Error(
            "Question has an answer; confirm reopen to clear it and request a new decision",
          );
        assertQuestionShape(content.prompt, content.steps);
        // Only new or changed steps must be single sentences, so an untouched legacy step does not block an edit.
        assertStepsAtomic(content.steps, current.steps ?? []);
        assertStepsSingleAction(content.steps, current.steps ?? []);
        assertNotPlanQuestion(current.taskId, content.prompt, content.steps);
        if (current.answeredBy) assertReopenKeepsScope(current, content, taskKey(current.taskId));
        if (current.answeredBy && current.kind === "check") assertNoCheckDuringPlanDebt(current.taskId);
        const next = questionSchema.parse({
          ...current,
          ...content,
          // Whoever reopens an answered question asks it now, so the new answer goes to them.
          ...(current.answeredBy && input.askedByThread ? { askedByThread: input.askedByThread } : {}),
          selectedOptionIds: [],
          answerText: null,
          answeredBy: null,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
          history: [...current.history, questionSnapshot(current)],
        });
        assertNoSecretsInValue(next, "question");
        recordReadiness(next, input, current);
        db.prepare<[string, string]>(
          "UPDATE task_questions SET payload = ? WHERE id = ?",
        ).run(JSON.stringify(next), next.id);
        outbox.dropUnsent(next.id);
        if (mark) {
          const mockup = input.mockup ?? mark.mockup;
          saveUiMark(db, next.id, next.revision, mockup);
          if (mockup && !mockupSource(db, next.taskId, mockup)) warnings.push(`The mockup ${mockup} is no longer on ${taskKey(next.taskId)}, so this question stays with the owner. To send it to the UI Oracle, pass --mockup ATTACHMENT_ID or an http(s) link.`);
        }
        // A new revision ends the earlier assignment; it is assigned again from scratch when the mode and binding allow.
        releaseQuestionRoutes(db, next.id, "reissued");
        oracleSnapshot = captureOracle(db, next);
        syncDecisionLabel(next.taskId);
        wake = decisionTransition(next.taskId, before);
        store.tasks.createComment({
          taskId: next.taskId,
          kind: "system",
          authorName: input.authorName,
          body: `Question revised (revision ${next.revision}): ${firstWords(next.prompt)}`,
        });
        return next;
      });
      if (question.revision !== previous.revision) dispatchOracle(bb, oracleSnapshot);
      changed(question.taskId);
      bb.realtime.publish("comments:changed", { taskId: question.taskId });
      outbox.kick();
      const planWake = await announce(wake);
      return { question, ...(planWake ? { planWake } : {}), ...(warnings.length ? { warnings } : {}) };
    },
    async withdrawQuestion(input) {
      if (iterationQuestion(db, input.questionId)) throw new Error("Use the card question to change this plan iteration decision");
      let wake: Wake = null;
      const question = store.transaction(() => {
        const current = getQuestion(input.questionId);
        if (current.taskId !== input.taskId) throw new Error("Question does not belong to this task");
        assertQuestionCurrent(current);
        if (current.revision !== input.revision) throw new Error("Question changed; reload it before withdrawing");
        const ownerDecision = input.ownerDecision;
        if (ownerDecision) {
          if (current.kind !== "check" || isQuestionOpen(current))
            throw new Error("An owner decision can only withdraw an answered check");
          const decision = getQuestion(ownerDecision.id);
          if (decision.taskId !== current.taskId || decision.kind !== "decision")
            throw new Error("Choose an owner decision on the same card");
          assertQuestionCurrent(decision);
          if (decision.revision !== ownerDecision.revision)
            throw new Error("The owner decision changed; reload it before withdrawing");
          if (isQuestionOpen(decision)) throw new Error("The owner decision is still open");
          // Legacy app answers use these names. An agent's own or delegated answer has a different author. A verified Oracle answer counts too:
          // the saved author, the server-written marker of that exact revision and the local route that recorded it must all agree.
          const oracleDecision = decision.answeredBy === ORACLE_AUTHOR && oracleAnswerProven(db, decision);
          const evidence = (decision.answeredBy === "You" || decision.answeredBy === "Owner" || oracleDecision) && answerAudit(decision);
          if (!evidence || evidence.body.endsWith(`\n${agentAnswerAuditLine}\n${answerRevisionLine(decision)}`) ||
              (oracleDecision && !evidence.body.endsWith(`\n${ORACLE_ANSWER_SOURCE_LINE}\n${answerRevisionLine(decision)}`)))
            throw new Error("The decision needs a recorded owner answer");
          const elapsed = Date.parse(decision.updatedAt) - Date.parse(current.updatedAt);
          if (!(elapsed > 0 || (elapsed === 0 && evidence.id > (answerAudit(current)?.id ?? evidence.id))))
            throw new Error("The owner decision must have been answered after the check");
        } else if (!isQuestionOpen(current)) {
          throw new Error("An answered question cannot be withdrawn without a later owner decision");
        }
        const next = questionSchema.parse({
          ...current, withdrawnAt: new Date().toISOString(), withdrawnBy: input.authorName, withdrawReason: input.reason,
          ...(ownerDecision ? { withdrawnByDecision: ownerDecision } : {}),
        });
        assertNoSecretsInValue(next, "question");
        const before = openDecisionIds(db, current.taskId).length;
        db.prepare<[string, string]>("UPDATE task_questions SET payload = ? WHERE id = ?").run(JSON.stringify(next), next.id);
        // Oracle's authority never survives a withdrawal; the saved answer stays visible.
        releaseQuestionRoutes(db, next.id, "withdrawn");
        syncDecisionLabel(next.taskId);
        wake = decisionTransition(next.taskId, before);
        store.tasks.createComment({
          taskId: next.taskId, kind: "system", authorName: input.authorName,
          body: `Question withdrawn by ${next.withdrawnBy} (revision ${next.revision}): ${firstWords(next.prompt)} — Reason: ${next.withdrawReason}` +
            (ownerDecision ? `\nOwner decision: ${ownerDecision.id} (revision ${ownerDecision.revision}). The check answer was retained.` : ""),
        });
        return next;
      });
      changed(question.taskId);
      bb.realtime.publish("comments:changed", { taskId: question.taskId });
      outbox.kick();
      const planWake = await announce(wake);
      return { question, ...(planWake ? { planWake } : {}) };
    },
    async deleteQuestion(input) {
      if (iterationQuestion(db, input.questionId)) throw new Error("Use the card question to change this plan iteration decision");
      let wake: Wake = null;
      let question!: TaskQuestion;
      const deleted = store.transaction(() => {
        question = getQuestion(input.questionId);
        assertNotWithdrawn(question);
        if (question.revision !== input.revision)
          throw new Error("Question changed; reload it before deleting");
        // A supersede chain is the record of how a check's state changed; removing one link would strand the other end.
        if (question.supersedes || question.supersededBy)
          throw new Error(`Question ${question.id} is part of a supersede chain (${[question.supersedes && `supersedes ${question.supersedes}`, question.supersededBy && `superseded by ${question.supersededBy}`].filter(Boolean).join(", ")}), so it cannot be deleted on its own. A superseded check is already closed; change the current check with \`bb work-board question update ${taskKey(question.taskId)}\` instead.`);
        const before = openDecisionIds(db, question.taskId).length;
        const result = db.prepare<[string]>("DELETE FROM task_questions WHERE id = ?")
          .run(question.id).changes > 0;
        outbox.dropUnsent(question.id);
        syncDecisionLabel(question.taskId);
        wake = decisionTransition(question.taskId, before);
        return result;
      });
      changed(question.taskId);
      outbox.kick();
      const planWake = await announce(wake);
      return { deleted, ...(planWake ? { planWake } : {}) };
    },
    listTemplates: ({ projectId }) => ({ templates: listTemplates(projectId) }),
    setTemplate(input) {
      if (!store.tasks.getProject(input.projectId))
        throw new Error("Project not found");
      if (
        input.labelId &&
        store.tasks.getLabel(input.labelId)?.projectId !== input.projectId
      )
        throw new Error("Template label must belong to the same project");
      assertNoSecrets(input.name, "template name");
      assertNoSecrets(input.body, "template body");
      const current = listTemplates(input.projectId).find(
        (template) => template.name.toLowerCase() === input.name.toLowerCase(),
      );
      if (
        current &&
        current.body === input.body &&
        current.labelId === input.labelId
      )
        return { template: current };
      const now = new Date().toISOString();
      const template = templateSchema.parse({
        ...input,
        name: current?.name ?? input.name,
        id: current?.id ?? createUlid(),
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
      });
      db.prepare<
        [string, string, string, string, string | null, string, string]
      >(
        "INSERT INTO description_templates (id, project_id, name, body, label_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, name) DO UPDATE SET body = excluded.body, label_id = excluded.label_id, updated_at = excluded.updated_at",
      ).run(
        template.id,
        template.projectId,
        template.name,
        template.body,
        template.labelId,
        template.createdAt,
        template.updatedAt,
      );
      bb.realtime.publish("projects:changed", { projectId: input.projectId });
      return { template };
    },
    deleteTemplate({ templateId }) {
      const row = db
        .prepare<
          [string],
          { project_id: string }
        >("SELECT project_id FROM description_templates WHERE id = ?")
        .get(templateId);
      const deleted =
        db
          .prepare<[string]>("DELETE FROM description_templates WHERE id = ?")
          .run(templateId).changes > 0;
      if (row)
        bb.realtime.publish("projects:changed", { projectId: row.project_id });
      return { deleted };
    },
  };
  type OpinionInput = { questionId: string; revision: number; selectedOptionIds?: string[]; answerText?: string; cannotDecide?: true };
  const buildOpinionPayload = (current: TaskQuestion, audience: OracleAudience, input: OpinionInput, testMode = false) => {
    const ids = input.selectedOptionIds ?? [];
    const answerText = input.answerText?.trim() || null;
    if (input.cannotDecide && (testMode ? input.selectedOptionIds !== undefined || !answerText : input.selectedOptionIds !== undefined ? !ids.length : !answerText))
      throw new OracleRefusal("Provide an opinion, or cannotDecide: true with a reason in answerText.");
    if (!input.cannotDecide && !ids.length && !answerText)
      throw new OracleRefusal("Provide an opinion, or cannotDecide: true with a reason in answerText.");
    const cannotDecide = !!input.cannotDecide && !ids.length;
    if (!cannotDecide) {
      if (current.kind === "check" && (ids.length !== 1 || (!answerText && verdictOf({ options: current.options, selectedOptionIds: ids, answerText: null }) === "problem")))
        throw new OracleRefusal("A check takes exactly one listed option; a Reject needs your remarks in answerText.");
      if (new Set(ids).size !== ids.length || ids.some(id => !current.options.some(option => option.id === id)) || (current.mode === "single" && ids.length > 1))
        throw new OracleRefusal("That opinion does not fit this question: choose listed option IDs, at most one for a single-choice question.");
    }
    const opinion = { audience, selectedOptionIds: ids, answerText, cannotDecide };
    try { assertNoSecretsInValue(opinion, "opinion"); } catch { throw new OracleRefusal("The opinion looks like it contains a secret, so it was not saved."); }
    return opinion;
  };
  const writeOpinion = (current: TaskQuestion, input: OpinionInput, audience: OracleAudience, testMode = false) => {
    const opinion = buildOpinionPayload(current, audience, input, testMode);
    db.prepare("INSERT INTO oracle_opinions(question_id, revision, payload) VALUES (?, ?, ?) ON CONFLICT(question_id, revision) DO UPDATE SET payload=excluded.payload")
      .run(current.id, input.revision, JSON.stringify(opinion));
  };
  /** The agent tool's entry: the caller is the host-attested thread and project, never a field of the input. */
  const saveOpinion = (input: OpinionInput, caller: OracleCaller) => {
    const saved = store.transaction(() => {
      const current = getQuestion(input.questionId);
      const task = store.tasks.getTask(current.taskId);
      if (!task || task.id !== caller.cardId) throw new OracleRefusal("This question is not on that card.");
      const audience: OracleAudience = uiMark(db, current.id, contentRevision(current))?.mockup && db.prepare<[string], { audience: string }>(`SELECT audience FROM ${ORACLE_BINDINGS} WHERE task_id=? AND audience='ui'`).get(task.id) ? "ui" : "decision";
      const binding = db.prepare<[string, string], { mode: string; thread_id: string; bb_project_id: string | null; session_type: string; generation: number }>(`SELECT mode, thread_id, bb_project_id, session_type, generation FROM ${ORACLE_BINDINGS} WHERE task_id=? AND audience=?`).get(task.id, audience);
      const ownerCheck = current.kind === "check" && !uiMark(db, current.id, contentRevision(current))?.mockup;
      const requested = ownerCheck && !current.withdrawnAt && !current.supersededBy && contentRevision(current) === input.revision && opinionRequest(bb, current.id, input.revision)?.state === "pending";
      if ((requested || binding?.mode === "test") && binding?.session_type === "card" && !binding.thread_id && binding.bb_project_id === caller.projectId)
        throw new OracleRefusal("Work Board has not registered this session yet. Nothing changed: make the same call again in a few seconds.");
      if (binding?.mode === "autonomous" && !requested) {
        if (oracleView(db, current)) return undefined;
        if (binding.thread_id !== caller.threadId || binding.bb_project_id !== caller.projectId || current.spec)
          throw new OracleRefusal("This session is not authorized to answer this question.");
        const project = store.tasks.getProject(task.projectId);
        if (!project || task.archivedAt || isClosedStatus(project, task.status)) throw new OracleRefusal("The card is closed; the owner decides.");
        if (current.withdrawnAt || current.supersededBy) throw new OracleRefusal("This question was withdrawn or replaced.");
        if (!isQuestionOpen(current)) throw new OracleRefusal("This question already has an answer.");
        if (input.revision !== current.revision) throw new OracleRefusal("The revision is stale. Read the current question from the latest message and do not retry an old revision.");
      } else {
        if (!binding || (binding.mode !== "test" && !requested)) return undefined;
        if (binding.thread_id !== caller.threadId || binding.bb_project_id !== caller.projectId || (audience !== "ui" && current.kind !== "decision" && !ownerCheck) || current.spec)
          throw new OracleRefusal("This session is not authorized to answer this question.");
        if (current.withdrawnAt || current.supersededBy || input.revision !== contentRevision(current))
          throw new OracleRefusal("The revision is stale. Read the current question from the latest message and do not retry an old revision.");
      }
      writeOpinion(current, input, audience, binding.mode === "test" || requested);
      return { questionId: current.id, revision: input.revision, taskId: current.taskId };
    });
    if (saved) { completeOpinion(bb, saved.questionId, saved.revision); changed(saved.taskId); }
    return saved;
  };
  const answerAsOracle = (input: AnswerInput, caller: OracleCaller) => answerQuestion(input, undefined, false, caller);
  /** Oracle says it cannot decide: the same open revision goes back to the owner, if and only if this session still holds it. */
  const declineAsOracle = (input: OpinionInput, caller: OracleCaller) => {
    const result = store.transaction(() => {
      const current = getQuestion(input.questionId);
      const granted = authorizeOracle(current, { ...input, selectedOptionIds: [], authorName: ORACLE_AUTHOR }, caller);
      if (!isQuestionOpen(current)) throw new OracleRefusal("This question already has an answer.");
      if (granted.audience === "decision" && !input.answerText?.trim()) throw new OracleRefusal("Nothing changed; the question remains with you. Repeat the call with the same revision and explain in answerText why you cannot decide. If you have a preferred option, include it in selectedOptionIds.");
      const moved = db.prepare("UPDATE oracle_routes SET state='released', reason='cannot_decide', updated_at=? WHERE question_id=? AND revision=? AND state IN ('pending','assigned')").run(new Date().toISOString(), current.id, current.revision).changes === 1;
      if (!moved) throw new OracleRefusal("This question is not assigned to this session.");
      const opinion = input.selectedOptionIds !== undefined || input.answerText !== undefined;
      if (opinion) writeOpinion(current, { ...input, cannotDecide: true }, granted.audience);
      syncDecisionLabel(current.taskId);
      return { current, opinion };
    });
    const { current, opinion } = result;
    changed(current.taskId);
    bb.realtime.publish("comments:changed", { taskId: current.taskId });
    bb.log.info(`oracle_returned_to_owner question=${current.id} revision=${current.revision} reason=cannot_decide`);
    return { questionId: current.id, revision: current.revision, opinion };
  };
  // Called inside the status transaction, after a successful move to the canceled role.
  const withdrawForCancellation = (taskId: string) => {
    const open = db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE task_id = ? ORDER BY id").all(taskId)
      .map(row => questionSchema.parse(JSON.parse(row.payload))).filter(isQuestionOpen);
    const task = store.tasks.getTask(taskId)!;
    const reason = store.tasks.getProject(task.projectId)?.ownerLanguage === "ru" ? "карточка отменена" : "Card canceled";
    for (const current of open) {
      const next = questionSchema.parse({ ...current, withdrawnAt: new Date().toISOString(), withdrawnBy: "Work Board", withdrawReason: reason });
      db.prepare<[string, string]>("UPDATE task_questions SET payload = ? WHERE id = ?").run(JSON.stringify(next), next.id);
      releaseQuestionRoutes(db, next.id, "withdrawn");
      // A reopened card must ask a fresh iteration decision rather than reuse this withdrawn one.
      db.prepare("UPDATE plan_iteration_holds SET terminal_outcome='cancel' WHERE question_id=? AND choice IS NULL AND terminal_outcome IS NULL").run(next.id);
      db.prepare("UPDATE plan_iteration_notices SET state='canceled', next_at=NULL WHERE hold_id IN (SELECT id FROM plan_iteration_holds WHERE question_id=? AND terminal_outcome='cancel') AND state='pending'").run(next.id);
      store.tasks.createComment({ taskId, kind: "system", authorName: "Work Board", body: `Question withdrawn by Work Board (revision ${next.revision}): ${firstWords(next.prompt)} — Reason: ${reason}` });
    }
    if (open.length) syncDecisionLabel(taskId);
    return open.length;
  };
  store.tasks.onCancellation((taskId) => {
    if (withdrawForCancellation(taskId)) queueMicrotask(() => outbox.kick());
  });
  /** Once per activation: submits what was never sent and reads the assigned thread of every still-open route. */
  const recoverOracleRoutes = () => recoverOracle(bb, (questionId) => { const question = findQuestion(questionId); return question ? rebuildSnapshot(db, question) : undefined; });
  return { handlers, saveOpinion, answerAsOracle, declineAsOracle, recoverOracleRoutes, answerQuestionFromSession, listQuestions, listQuestionsForProject, listTemplates, applyTemplate, reconcileRetirements };
}
