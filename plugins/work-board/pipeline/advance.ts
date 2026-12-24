/**
 * What the pipeline does after a step's session is attached and after it stops: brief the planner, submit the plan to the critic, ask the
 * owner when a step ends without its output, end a run Ready for Dev or Blocked, start the next run and archive the sessions that are done.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { needsCardEdit, type PipelineStep } from "../schedule/store";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged, registerHandlers } from "../api";
import { reconcileTaskThreads } from "../lifecycle/thread-links";
import { hasCurrentLead } from "../queue/auto-eligibility";
import { rowOf, START_QUEUE } from "../queue/store";
import { UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { errorMessage } from "../shared/errors";
import { isClosedStatus } from "../shared/workflow-policy";
import { deliverReport } from "../steer";
import { createStructuredStore } from "../structured/store";
import { defectReport } from "./defect";
import { awaitsCritic, BLOCKED_ON_QUESTION, discoveryPack, markBlocked, nextStep, openQuestion, pipelineRun, planState, runPlanSaver, splitChosen, stepOf, stepStarts, type Run, type StepStart } from "./state";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Task = NonNullable<ReturnType<TasksApiStore["tasks"]["getTask"]>>;
type Session = "ended" | "gone" | "busy";

const JOURNAL = "Work Board";

export function journal(bb: BbPluginApi, store: TasksApiStore, task: { id: string; projectId: string }, body: string): void {
  store.tasks.createComment({ taskId: task.id, kind: "system", authorName: JOURNAL, body });
  publishCommentsChanged(bb, task.id);
  publishTasksChanged(bb, task.id, task.projectId);
}

/** Whether a session has finished its work for now: idle or failed, nothing running behind it and nothing waiting to be delivered to it. */
async function sessionState(bb: BbPluginApi, threadId: string): Promise<Session> {
  try {
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.archivedAt != null || thread.deletedAt != null) return "gone";
    if (thread.status !== "idle" && thread.status !== "error") return "busy";
    const activity = (thread as { activity?: Record<string, number> }).activity;
    if (activity && (activity.activeBackgroundCommandCount || activity.activeBackgroundAgentCount || activity.activeWorkflowCount)) return "busy";
    return (await bb.sdk.threads.queuedMessages.list({ threadId })).length ? "busy" : "ended";
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "gone" : "busy";
  }
}

/** When the session was last asked for something in a message (the brief, requested changes, the review); 0 for one that has only its spawn prompt. */
function askedAt(db: Database, taskId: string, row: StepStart): number {
  const at = (value: string | null | undefined) => Date.parse(value ?? "") || 0;
  if (row.step === "critic") {
    return at(db.prepare<[string, string], { submitted_at: string }>("SELECT submitted_at FROM task_plan_reviews WHERE task_id=? AND reviewer_thread=? AND outcome='pending'").get(taskId, row.threadId!)?.submitted_at);
  }
  if (row.step !== "planner") return 0;
  const plan = db.prepare<[string], { updated_at: string }>("SELECT updated_at FROM task_plans WHERE task_id=? AND state='changes_requested'").get(taskId);
  return Math.max(at(row.afterAttach), at(plan?.updated_at));
}

/**
 * Whether a message sent at `since` reached the session. bb leaves a queued message out of the queue while it dispatches it, so an empty
 * queue does not prove it; a turn requested since then does.
 */
async function arrived(bb: BbPluginApi, threadId: string, since: number): Promise<boolean> {
  if (!since) return true;
  try {
    const [request] = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "1" });
    return request !== undefined && request.createdAt >= since;
  } catch {
    return false;
  }
}

const linked = (db: Database, taskId: string, threadId: string) =>
  Boolean(db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM task_threads WHERE task_id=? AND thread_id=?").get(taskId, threadId));

/** The action a step's start owes once, recorded before it is made. */
const setAfterAttach = (db: Database, startId: string, value: string | null) =>
  db.prepare<[string | null, string]>("UPDATE scheduled_starts SET after_attach=? WHERE id=?").run(value, startId);

async function tell(bb: BbPluginApi, threadId: string, text: string): Promise<boolean> {
  const outcome = await deliverReport(bb, threadId, text, false, () => true);
  return outcome === "sent" || outcome === "unknown";
}

function plannerBrief(db: Database, task: Task): string {
  const key = task.key;
  const plan = planState(db, task.id);
  return [
    `Planning pipeline, ${key}.`,
    ...(splitChosen(db, task.id) ? ["The owner chose to split this card: decompose it instead of revising the plan."] : []),
    ...(plan?.state === "changes_requested" ? [`Plan v${plan.version} has changes requested: read them with \`bb work-board plan notes ${key} --all\` and revise it.`] : []),
    ...(defectReport(db, task.id) ? [`A development plan defect was reported. Read defectReport in \`bb work-board show ${key} --with-plan --json\` and save the revision against v${plan?.version} with \`--kind defect\`.`] : []),
    "Save the plan and end your turn; Work Board sends it to the critic. After an owner's answer, save a new version even if only a detail changes.",
    `Ask questions on the card with \`bb work-board question add ${key} --kind decision\`, then end your turn: an answer starts a new planning session.`,
    `If the card is too large for one plan, split it instead: write a JSON file [{"title":"…","description":"…","dod":["…"],"dependsOn":[0]}] with 2 to 4 subcards (dependsOn holds indexes in that array) and run \`bb work-board plan decompose ${key} --file PATH\`.`,
  ].join("\n\n");
}

/** Records the Ready for Dev end once. The lead may start before this pass, so it does not depend on the card still waiting. */
function recordReady(bb: BbPluginApi, store: TasksApiStore, task: Task): void {
  const db = bb.storage.database();
  const plan = planState(db, task.id);
  if (plan?.state !== "approved" || !stepStarts(db, task.id).length) return;
  // Read from the record itself: a card that already has its lead is no longer the pipeline's.
  const triage = db.prepare<[string], { outcome: Run["outcome"] }>("SELECT outcome FROM task_triage WHERE task_id=? AND route='planning'").get(task.id);
  if (!triage || triage.outcome === "ready") return;
  db.prepare<[string]>("UPDATE task_triage SET outcome='ready' WHERE task_id=?").run(task.id);
  journal(bb, store, task, `Planning: Ready for Dev — plan v${plan.version} is approved and the planning sessions end`);
}

/** Ends a run Blocked and starts the next one once its question is settled. */
function settle(bb: BbPluginApi, store: TasksApiStore, task: Task, run: Run, starts: readonly StepStart[]): void {
  const db = bb.storage.database();
  if (planState(db, task.id)?.state === "approved") return;
  const ran = starts.some((row) => row.createdAt >= run.at);
  // An approval taken back: the run is at work again.
  if (run.outcome === "ready") { db.prepare<[string]>("UPDATE task_triage SET outcome=NULL WHERE task_id=?").run(task.id); return; }
  if (run.outcome === "blocked") {
    if (openQuestion(db, task.id) || leftToOwner(db, run)) return;
    // Later than every launch of the run that ends, so none of them counts for the new one.
    const at = new Date(Math.max(Date.now(), ...starts.map((row) => Date.parse(row.createdAt) + 1))).toISOString();
    db.prepare<[string, string]>("UPDATE task_triage SET run_at=?, outcome=NULL, question_id=NULL WHERE task_id=?").run(at, task.id);
    journal(bb, store, task, `Planning: the question is settled; a new run starts at ${discoveryPack(db, task.id, starts) ? "the planner" : "discovery"}`);
    return;
  }
  if (ran && openQuestion(db, task.id)) {
    const asked = db.prepare<[string], { thread_id: string | null }>(
      `SELECT json_extract(q.payload,'$.askedByThread') AS thread_id FROM task_questions q WHERE q.task_id=? AND ${UNANSWERED_QUESTION}`,
    ).get(task.id);
    markBlocked(db, task.id, stepOf(db, task.id, asked?.thread_id));
    journal(bb, store, task, BLOCKED_ON_QUESTION);
  }
}

/** The owner answered Work Board's question with its second option: the card stays blocked. */
function leftToOwner(db: Database, run: Run): boolean {
  if (!run.questionId) return false;
  const row = db.prepare<[string], { leave: number }>(
    "SELECT json_extract(payload,'$.selectedOptionIds[0]')=json_extract(payload,'$.options[1].id') AS leave FROM task_questions WHERE id=?",
  ).get(run.questionId);
  return row?.leave === 1;
}

/** The action owed after an attach: the planner's brief, or the submission of the plan to the critic. */
async function act(bb: BbPluginApi, store: TasksApiStore, task: Task, run: Run, starts: readonly StepStart[]): Promise<void> {
  const db = bb.storage.database();
  const current = starts.filter((row) => row.createdAt >= run.at && row.threadId && linked(db, task.id, row.threadId));
  const planner = current.filter((row) => row.step === "planner").at(-1);
  if (planner && planner.afterAttach === null) {
    setAfterAttach(db, planner.id, new Date().toISOString());
    if (!await tell(bb, planner.threadId!, plannerBrief(db, task))) setAfterAttach(db, planner.id, null);
  }
  const critic = current.filter((row) => row.step === "critic").at(-1);
  const plan = planState(db, task.id);
  // A critic that replaces one without a decision also takes over the review of the saved version.
  const again = run.owes === "critic";
  if (!critic || !plan || !(plan.state === "draft" || (again && awaitsCritic(db, task.id))) || critic.afterAttach === `v${plan.version}`) return;
  if (db.prepare<[string, number, string]>("SELECT 1 FROM task_plan_reviews WHERE task_id=? AND version=? AND reviewer_thread=?").get(task.id, plan.version, critic.threadId!)) return;
  const saver = runPlanSaver(db, task.id, run, starts);
  const author = saver ?? (again ? starts.filter((row) => row.step === "planner" && row.threadId).at(-1)?.threadId : undefined);
  if (!author || await sessionState(bb, author) === "busy") return;
  setAfterAttach(db, critic.id, `v${plan.version}`);
  const result = await registerHandlers(bb, store).submitTaskPlan({ taskId: task.id, author: { kind: "agent", threadId: author, name: JOURNAL }, reviewer: critic.threadId!, dedicatedReviewer: true });
  if (result.ok) return;
  journal(bb, store, task, `Planning: plan v${plan.version} could not be submitted to the critic: ${result.error.message}`);
  // Nobody of this run wrote the version that was refused: a planner takes over.
  if (!saver) { db.prepare<[string]>("UPDATE task_triage SET owes=NULL WHERE task_id=?").run(task.id); return; }
  await tell(bb, author, `${task.key} plan v${plan.version} was not submitted to the critic: ${result.error.message}\n\nFix it, then run \`bb work-board plan submit ${task.key} --reviewer ${critic.threadId}\`.`);
}

const COPY = {
  en: {
    discovery: "Discovery ended without a Context Pack", planner: "the planner ended without a new plan version", critic: "the critic ended without a decision",
    refused: (step: PipelineStep) => `the ${step} session could not be started`,
    prompt: (key: string, what: string) => `Planning of ${key} stopped: ${what}. Retry it?`, retry: "Retry planning", leave: "Leave the card to me (it stays blocked)",
  },
  ru: {
    discovery: "сессия Discovery закончилась без Context Pack", planner: "планировщик закончил без новой версии", critic: "критик закончил без решения",
    refused: (step: PipelineStep) => `не удалось запустить сессию ${{ discovery: "Discovery", planner: "планировщика", critic: "критика" }[step]}`,
    prompt: (key: string, what: string) => `Планирование ${key} остановилось: ${what}. Повторить?`, retry: "Повторить планирование", leave: "Оставить карточку мне (она остаётся заблокированной)",
  },
};

/** Stops the run and leaves the owner a question; nothing runs while it is open. */
async function askOwner(bb: BbPluginApi, store: TasksApiStore, task: Task, step: PipelineStep, what: "ended" | "refused", entry: string): Promise<void> {
  const db = bb.storage.database();
  const copy = COPY[store.tasks.getProject(task.projectId)?.ownerLanguage === "ru" ? "ru" : "en"];
  markBlocked(db, task.id, step);
  const { question } = await createStructuredStore(bb, store).handlers.createQuestion({
    taskId: task.id, kind: "decision", askedByThread: null, mode: "single",
    prompt: copy.prompt(task.key, what === "refused" ? copy.refused(step) : copy[step]), options: [copy.retry, copy.leave],
  });
  db.prepare<[string, string]>("UPDATE task_triage SET question_id=? WHERE task_id=?").run(question.id, task.id);
  journal(bb, store, task, `Planning: Blocked — ${entry}; the owner is asked on the card`);
}

/** A step that ended without its output, or that can never start, is the owner's to judge. */
async function stalled(bb: BbPluginApi, store: TasksApiStore, task: Task, run: Run, starts: readonly StepStart[]): Promise<void> {
  const db = bb.storage.database();
  if (openQuestion(db, task.id)) return;
  // A launch refused for good would otherwise stay at the head of the queue and hold the cards behind it. One the manager can fix by editing
  // the card is not the owner's question: the card is skipped and the same step starts after the edit.
  const next = nextStep(db, task.id);
  const last = next?.kind === "step" ? starts.filter((row) => row.step === next.step && row.createdAt >= run.at).at(-1) : undefined;
  if (last && last.state === "refused" && !last.threadId && last.retryAfter === null && !needsCardEdit(last)) {
    const reason = db.prepare<[string], { error: string | null }>("SELECT error FROM scheduled_starts WHERE id=?").get(last.id)?.error;
    await askOwner(bb, store, task, last.step, "refused", `the ${last.step} session could not be started${reason ? ` (${reason.slice(0, 200)})` : ""}`);
    return;
  }
  const plan = planState(db, task.id);
  const reviewing = (threadId: string) => Boolean(db.prepare<[string, string]>("SELECT 1 FROM task_plan_reviews WHERE task_id=? AND reviewer_thread=? AND outcome='pending'").get(task.id, threadId));
  for (const row of starts) {
    // A child stopped before it could attach ran too: its start ends refused with the session recorded.
    if (row.createdAt < run.at || !row.threadId || (row.state !== "launched" && row.state !== "refused")) continue;
    // Only the latest session of a step owes its output.
    if (starts.filter((other) => other.step === row.step && other.threadId).at(-1) !== row) continue;
    const owes = () => row.step === "discovery" ? !discoveryPack(db, task.id, starts)
      : row.step === "planner" ? !runPlanSaver(db, task.id, run, starts) || planState(db, task.id)?.state === "changes_requested"
      : reviewing(row.threadId!) || (awaitsCritic(db, task.id) && !linked(db, task.id, row.threadId!));
    if (!owes()) continue;
    // Read before the state: bb marks the session busy in the same write as the request, so a request found and an idle session mean its turn ended.
    const heard = await arrived(bb, row.threadId, askedAt(db, task.id, row));
    const session = await sessionState(bb, row.threadId);
    // A session that is gone gets no message any more.
    if (session === "busy" || (session === "ended" && !heard)) continue;
    // The host read took time: the output may have arrived, or a question or a new run with it.
    if (!owes() || openQuestion(db, task.id) || pipelineRun(db, task.id)?.at !== run.at || plan?.version !== planState(db, task.id)?.version) return;
    await askOwner(bb, store, task, row.step, "ended", `the ${row.step} session @thread:${row.threadId} ended without its output`);
    return;
  }
}

/** Archives the step sessions whose part is over, once they are idle. */
async function endSessions(bb: BbPluginApi, task: Task, run: Run | null, starts: readonly StepStart[]): Promise<void> {
  const db = bb.storage.database();
  for (const row of starts) {
    if (!row.threadId || row.state !== "launched" || !linked(db, task.id, row.threadId)) continue;
    const over = !run || row.createdAt < run.at || run.outcome !== null || (row.step === "discovery" && discoveryPack(db, task.id, starts) !== null);
    if (!over || await sessionState(bb, row.threadId) !== "ended") continue;
    try { await bb.sdk.threads.archive({ threadId: row.threadId }); } catch (error) { bb.log.warn(`Planning session ${row.threadId} of ${task.key} was not archived: ${errorMessage(error)}`); }
  }
}

async function advanceCard(bb: BbPluginApi, store: TasksApiStore, taskId: string): Promise<void> {
  const db = bb.storage.database();
  if (!store.tasks.getTask(taskId)) return;
  if (stepStarts(db, taskId).length) await reconcileTaskThreads(bb, store.tasks, taskId);
  const task = store.tasks.getTask(taskId);
  const project = task && store.tasks.getProject(task.projectId);
  if (!task || !project) return;
  /** The run while the card still waits for it: queued without a lead and open. */
  const waiting = () => rowOf(db, taskId)?.thread_id === START_QUEUE && !hasCurrentLead(db, taskId) && !task.archivedAt && !isClosedStatus(project, task.status)
    ? pipelineRun(db, taskId) : null;
  recordReady(bb, store, task);
  let run = waiting();
  if (run) {
    settle(bb, store, task, run, stepStarts(db, taskId));
    run = waiting();
  }
  if (run && run.outcome === null && planState(db, taskId)?.state !== "approved") {
    await act(bb, store, task, run, stepStarts(db, taskId));
    run = waiting();
    if (run) await stalled(bb, store, task, run, stepStarts(db, taskId));
    run = waiting();
  }
  await endSessions(bb, task, run, stepStarts(db, taskId));
}

const running = new WeakMap<BbPluginApi, { dirty: boolean; promise: Promise<void> }>();

/** The cards the pipeline may owe something: queued `planning` cards and cards with a step session still linked. */
const candidates = (db: Database) =>
  db.prepare<[string], { task_id: string }>(
    `SELECT q.task_id FROM task_queue q JOIN task_triage tr ON tr.task_id=q.task_id WHERE q.thread_id=? AND tr.route='planning'
     UNION SELECT s.task_id FROM scheduled_starts s JOIN task_threads x ON x.task_id=s.task_id AND x.thread_id=s.thread_id WHERE s.step IS NOT NULL`,
  ).all(START_QUEUE);

/** One pass over those cards; a trigger that arrives meanwhile runs one more. Nothing to do answers at once, so a sweep does not wait on it. */
export function advancePipelines(bb: BbPluginApi, store: TasksApiStore): Promise<void> | undefined {
  const existing = running.get(bb);
  if (existing) { existing.dirty = true; return existing.promise; }
  if (!candidates(bb.storage.database()).length) return undefined;
  const entry = { dirty: false, promise: Promise.resolve() };
  running.set(bb, entry);
  entry.promise = (async () => {
    do {
      entry.dirty = false;
      for (const { task_id } of candidates(bb.storage.database())) {
        try { await advanceCard(bb, store, task_id); } catch (error) { bb.log.warn(`Planning pipeline of ${task_id} failed: ${errorMessage(error)}`); }
      }
    } while (entry.dirty);
  })().finally(() => { running.delete(bb); });
  return entry.promise;
}
