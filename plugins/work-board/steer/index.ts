import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isLeadIdleText } from "../notices/lead-idle-text";
import type { TasksStore } from "../db";
import { reconcileTaskThreads, reconcileTaskThreadsStrict, threadUnavailable } from "../lifecycle/thread-links";
import { errorMessage } from "../shared/errors";
import { isSideChatShapedThread } from "../shared/side-chat";
import { deliveredTexts } from "../shared/delivered-texts";
import { assertSessionDeliverable, noteThreadEnvironment, SessionEnvironmentGoneError } from "./environment";

export { assertSessionDeliverable, SessionEnvironmentGoneError, sessionEnvironmentState } from "./environment";

interface DeliverCommentInput {
  taskId: string;
  commentId: string;
  /** A function is read when the thread's turn to receive comes, so the text reflects the state at dispatch. */
  body: string | (() => string);
  authorName: string;
  threadId?: string;
  mode?: "steer-if-active" | "queue-if-active";
  /** Question answers carry their own next step, so they skip the reply hint. */
  replyHint?: boolean;
  /** Checked right before the transport call; a notice that went stale is dropped and counts as not delivered. */
  wanted?: () => boolean;
  /** The key to name in the header instead of the card's current one, for a message whose text was fixed earlier. */
  taskKey?: string;
}

function steerPrompt(
  taskKey: string,
  authorName: string,
  body: string,
  replyHint = true,
): string {
  return (
    "`New comment`\n" +
    `- Task: [${taskKey}](/plugins/work-board/work-board/task/${taskKey})\n` +
    `- From: ${authorName}\n\n${body}` +
    (replyHint
      ? "\n\nTreat this as updated context for your work on this task. Reflect it in Current state " +
        `(\`bb work-board update ${taskKey} --progress ...\`); comment only results or evidence, and ask the owner ` +
        `on the task, not in chat, with \`bb work-board question add ${taskKey}\` when you need a decision.`
      : "")
  );
}

/**
 * The thread a message about a task goes to when nothing names one: the first linked session, else the thread of the
 * latest agent comment (other than `excludeCommentId`). Question answers and plan reviews use the same rule.
 */
export function defaultTaskThreadId(store: TasksStore, taskId: string, excludeCommentId = ""): string | undefined {
  return store.listTaskThreads(taskId)[0]?.threadId ?? store.getLatestAgentComment(taskId, excludeCommentId)?.threadId;
}

export const QUEUED_NOTICE_SEPARATOR = "\n\n---\n\n";

/** An executor reminder carries one of these markers; its queue row is never merged into or extended, so its markers always describe one card. */
export const EXECUTOR_MARKER_PREFIX = "<!-- work-board-executor:";
export const executorMarker = (occurrenceId: string) => `${EXECUTOR_MARKER_PREFIX}${occurrenceId} -->`;
export const isExecutorReminderText = (text: string) => text.includes(EXECUTOR_MARKER_PREFIX);
/** The marker of a reminder about a card that is worked on while not started; like an executor reminder its queue row is never extended. */
export const WORKING_NOT_STARTED_MARKER_PREFIX = "<!-- work-board-working-not-started:";

/** The marker of a commit build notice; like the reminders above its queue row is never extended, so it stays apart from real input. */
export const COMMIT_MARKER_PREFIX = "<!-- work-board-commit-watch:";
export const commitMarker = (deliveryId: string, attempt: number) => `${COMMIT_MARKER_PREFIX}${deliveryId}:${attempt} -->`;
export const isCommitNotice = (text: string) => text.includes(COMMIT_MARKER_PREFIX);

/** The marker of a resume notice; its queue row is never extended either, so it can be judged and removed on its own. */
export const RESUME_MARKER_PREFIX = "<!-- work-board-pause-resumed:";
export const resumeMarker = (taskId: string, logId: number) => `${RESUME_MARKER_PREFIX}${taskId}:${logId} -->`;
export const isResumeNotice = (text: string) => text.includes(RESUME_MARKER_PREFIX);

/** bb's origin line, so the receiving agent reads a Work Board message as the plugin's, not the owner's words. */
export const withPluginHeader = (pluginId: string, text: string) => `[bb message from plugin:${pluginId}]\n\n${text}`;
export const isOracleCopy = (text: string) => text.startsWith("[bb message from plugin:work-board]\n\n[work-board:oracle-question:v1]\n");

// Extend our own notice when it is still the last queued row, so a busy thread
// gets one message instead of a stack of them; that message already starts with the header. Any doubt falls back to send.
async function appendToQueuedNotice(
  bb: BbPluginApi,
  threadId: string,
  text: () => string,
  wanted?: () => boolean,
): Promise<"appended" | "skipped" | "none"> {
  // A conflict means the row changed under us, so list once more before giving up.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const last = (await bb.sdk.threads.queuedMessages.list({ threadId })).at(-1);
      const part = last?.content.length === 1 ? last.content[0] : undefined;
      if (
        !last ||
        !part ||
        part.type !== "text" ||
        isOracleCopy(part.text) ||
        isExecutorReminderText(part.text) || isLeadIdleText(part.text) ||
        isCommitNotice(part.text) || isResumeNotice(part.text) ||
        part.text.includes(WORKING_NOT_STARTED_MARKER_PREFIX) ||
        part.text.includes("<!-- work-board-pause-expiry:") ||
        last.originPluginId !== bb.pluginId ||
        // bb marks a row held for a busy thread `waiting`; both states are still unsent.
        (last.state !== "queued" && last.state !== "waiting") ||
        !last.editable
      )
        return "none";
      // Right before the transport call: a notice that went stale is dropped, and said so.
      if (wanted && !wanted()) return "skipped";
      await bb.sdk.threads.queuedMessages.update({
        threadId,
        queuedMessageId: last.id,
        expectedUpdatedAt: last.updatedAt,
        input: [{ ...part, text: part.text + QUEUED_NOTICE_SEPARATOR + text() }],
      });
      return "appended";
    } catch {
      // Retry once, then fall back to a normal send.
    }
  }
  return "none";
}

// Concurrent deliveries to one thread would both see the same last row, so each thread's append-or-send runs in turn.
const threadChains = new Map<string, Promise<unknown>>();
export function serialPerThread<T>(threadId: string, job: () => Promise<T>): Promise<T> {
  const run = (threadChains.get(threadId) ?? Promise.resolve()).then(job);
  const tail = run.then(() => undefined, () => undefined);
  threadChains.set(threadId, tail);
  void tail.then(() => {
    if (threadChains.get(threadId) === tail) threadChains.delete(threadId);
  });
  return run;
}

/** Merge into the thread's queued notice, else send a new message; throws when the send fails. */
function appendOrSend(
  bb: BbPluginApi,
  threadId: string,
  message: string | (() => string),
  mode: "steer-if-active" | "queue-if-active",
  wanted?: () => boolean,
  merge = true,
): Promise<boolean> {
  return serialPerThread(threadId, async () => {
    // The check runs inside the serialized job, right before each transport call, so a notice that went stale while it
    // waited for its turn or for the queue read is dropped.
    if (wanted && !wanted()) return false;
    // A session whose environment is gone is refused before any queue write, the merge into a queued notice included.
    await assertSessionDeliverable(bb, threadId);
    // The check awaited the host: a notice that went stale meanwhile is dropped before any append or send.
    if (wanted && !wanted()) return false;
    // Built right before each transport call, retries included, so it reflects the state after every await.
    const text = () => (typeof message === "function" ? message() : message);
    // The outcome is the transport's own: once the update or send has started, its success is a delivery.
    // A steered verdict never joins a queued notice: it would wait behind the running turn it is meant to reach.
    const appended = merge ? await appendToQueuedNotice(bb, threadId, text, wanted) : "none";
    if (appended === "appended") return true;
    if (appended === "skipped" || (wanted && !wanted())) return false;
    await bb.sdk.threads.send({
      threadId,
      originPluginId: bb.pluginId,
      input: [{ type: "text", text: withPluginHeader(bb.pluginId, text()), mentions: [] }],
      mode,
    });
    return true;
  });
}

/**
 * Wake one known thread, merged into its queued Work Board notice when there is one. Throws on failure. With `wanted`,
 * the notice is dropped (false) when it says no right before the transport call. A `text` function is called right
 * after `wanted`, inside the same serialized delivery.
 */
export function notifyThread(
  bb: BbPluginApi,
  threadId: string,
  text: string | (() => string),
  wanted?: () => boolean,
): Promise<boolean> {
  return appendOrSend(bb, threadId, text, "queue-if-active", wanted);
}

/** Send a separate queued notice without appending to an existing queue row. */
export function notifyThreadSeparate(bb: BbPluginApi, threadId: string, text: string, wanted?: () => boolean): Promise<boolean> {
  return appendOrSend(bb, threadId, text, "queue-if-active", wanted, false);
}

/**
 * Like `notifyThread` for a reviewer verdict a project chose to steer: it joins the thread's running turn, and no queued notice
 * is merged into or extended, so an earlier queued report of the same sender stays as it is. Throws on failure.
 */
export function steerThread(bb: BbPluginApi, threadId: string, text: string | (() => string), wanted?: () => boolean): Promise<boolean> {
  return appendOrSend(bb, threadId, text, "steer-if-active", wanted, false);
}

/** Reports preserve the original payload, but never retry an ambiguous write. */
export function deliverReport(bb: BbPluginApi, threadId: string, text: string, steer: boolean, wanted: () => boolean): Promise<"sent" | "skipped" | "failed" | "unavailable" | "unknown"> {
  return serialPerThread(threadId, async () => {
    if (!wanted()) return "skipped";
    const available = async () => {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        if (threadUnavailable(thread)) return false;
        await assertSessionDeliverable(bb, threadId, thread);
        return true;
      } catch { return false; }
    };
    if (!await available()) return wanted() ? "unavailable" : "skipped";
    if (!wanted()) return "skipped";
    let appendRejected = false;
    const disabled = () => appendRejected ? "failed" as const : "skipped" as const;
    if (!steer) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let last: Awaited<ReturnType<typeof bb.sdk.threads.queuedMessages.list>>[number] | undefined;
        try { last = (await bb.sdk.threads.queuedMessages.list({ threadId })).at(-1); }
        catch { if (!wanted()) return disabled(); continue; }
        if (!wanted()) return disabled();
        const part = last?.content.length === 1 ? last.content[0] : undefined;
        if (!last || !part || part.type !== "text" || isOracleCopy(part.text) || isExecutorReminderText(part.text) || isLeadIdleText(part.text) || isCommitNotice(part.text) || isResumeNotice(part.text) || part.text.includes(WORKING_NOT_STARTED_MARKER_PREFIX) || part.text.includes("<!-- work-board-pause-expiry:") || last.originPluginId !== bb.pluginId || (last.state !== "queued" && last.state !== "waiting") || !last.editable) break;
        if (!await available()) return wanted() ? "unavailable" : disabled();
        if (!wanted()) return disabled();
        try {
          await bb.sdk.threads.queuedMessages.update({ threadId, queuedMessageId: last.id, expectedUpdatedAt: last.updatedAt, input: [{ ...part, text: part.text + QUEUED_NOTICE_SEPARATOR + text }] });
          return "sent";
        } catch (error) {
          if (isPreconditionRejection(error)) { if (!wanted()) return disabled(); continue; }
          if (!isDefiniteSendFailure(error)) return "unknown";
          // Preserve a known rejection even if routing changes before the fallback.
          appendRejected = true;
          if (!wanted()) return "failed";
          continue;
        }
      }
    }
    if (!wanted()) return disabled();
    if (!await available()) return wanted() ? "unavailable" : disabled();
    if (!wanted()) return disabled();
    try {
      await bb.sdk.threads.send({ threadId, originPluginId: bb.pluginId, input: [{ type: "text", text: withPluginHeader(bb.pluginId, text), mentions: [] }], mode: steer ? "steer-if-active" : "queue-if-active" });
      return "sent";
    } catch (error) { return isDefiniteSendFailure(error) ? "failed" : "unknown"; }
  });
}

export async function deliverCommentToLatestAgent(
  bb: BbPluginApi,
  store: TasksStore,
  input: DeliverCommentInput,
): Promise<number> {
  const task = store.getTask(input.taskId);
  if (!task) throw new Error(`Task not found: ${input.taskId}`);

  const previous = store.listTaskThreads(input.taskId);
  const links = await reconcileTaskThreads(bb, store, input.taskId);
  const preferred =
    input.threadId ??
    store.getLatestAgentComment(input.taskId, input.commentId)?.threadId;
  const detached = store
    .listComments(input.taskId)
    .filter(
      (comment) =>
        comment.kind === "system" && comment.body.startsWith("Thread detached"),
    );
  const canUsePreferred =
    input.threadId ||
    (!detached.some((comment) => comment.threadId === preferred) &&
      (links.length > 0 || (previous.length === 0 && detached.length === 0)));
  const candidates = [
    ...new Set([
      ...(preferred && canUsePreferred ? [preferred] : []),
      ...links.map((link) => link.threadId),
    ]),
  ];
  const prompt = () => steerPrompt(input.taskKey ?? task.key, input.authorName, typeof input.body === "function" ? input.body() : input.body, input.replyHint);
  const at: { threadId?: string } = {};
  try {
    const threadId = await firstReachable(bb, candidates, at);
    if (!threadId) return 0;
    return (await appendOrSend(bb, threadId, prompt, input.mode ?? "steer-if-active", input.wanted)) ? 1 : 0;
  } catch (error) {
    bb.log.warn(
      `failed to deliver comment ${input.commentId} to thread ${at.threadId}: ${errorMessage(error)}`,
    );
    return 0;
  }
}

/** Ordinary comment notification uses the selected recipient only, without climbing to its parent. */
export async function deliverOrdinaryComment(bb: BbPluginApi, store: TasksStore, input: DeliverCommentInput) {
  const task = store.getTask(input.taskId);
  if (!task) throw new Error(`Task not found: ${input.taskId}`);
  const previous = store.listTaskThreads(input.taskId);
  const preferred = store.getLatestAgentComment(input.taskId, input.commentId)?.threadId;
  const detached = store.listComments(input.taskId).filter(comment => comment.kind === "system" && comment.body.startsWith("Thread detached"));
  const priorDetach = [...detached].reverse().find(comment => comment.threadId === preferred);
  const stillAttached = previous.some(link => link.threadId === preferred);
  if (preferred && !stillAttached && priorDetach && /^Thread detached \((archived|deleted|missing|private)\):/.test(priorDetach.body))
    return { outcome: "recipient_unavailable" as const, targetThreadId: preferred, reason: "The recipient is unavailable" };
  // Check a selected archived recipient before reconciliation detaches it; it must not fall through to a parent.
  const canUsePreferred = preferred && !detached.some(comment => comment.threadId === preferred) && (previous.length > 0 || detached.length === 0);
  const links = await reconcileTaskThreads(bb, store, input.taskId);
  const fallbackIds = store.parentFallbackThreadIds(input.taskId);
  const threadId = (canUsePreferred ? preferred : links.find(link => !fallbackIds.has(link.threadId))?.threadId) ?? null;
  if (!threadId) return { outcome: "no_lead" as const, targetThreadId: null, reason: null };
  return serialPerThread(threadId, async () => {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (threadUnavailable(thread) || thread.status === "stopping") return { outcome: "recipient_unavailable" as const, targetThreadId: threadId, reason: "The recipient is unavailable" };
      try { await assertSessionDeliverable(bb, threadId, thread); }
      catch { return { outcome: "recipient_unavailable" as const, targetThreadId: threadId, reason: "The recipient environment is unavailable" }; }
      const current = await bb.sdk.threads.get({ threadId });
      if (threadUnavailable(current) || current.status === "stopping") return { outcome: "recipient_unavailable" as const, targetThreadId: threadId, reason: "The recipient is unavailable" };
      const body = typeof input.body === "function" ? input.body() : input.body;
      try {
        await bb.sdk.threads.send({ threadId, originPluginId: bb.pluginId, input: [{ type: "text", text: withPluginHeader(bb.pluginId, steerPrompt(task.key, input.authorName, body)), mentions: [] }], mode: "steer-if-active" });
      } catch (error) {
        return { outcome: "failed" as const, targetThreadId: threadId, reason: isDefiniteSendFailure(error) ? errorMessage(error) : `Delivery unconfirmed: ${errorMessage(error)}` };
      }
      return { outcome: "sent" as const, targetThreadId: threadId, reason: null };
    } catch (error) { return { outcome: (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "recipient_unavailable" : "failed") as "recipient_unavailable" | "failed", targetThreadId: threadId, reason: errorMessage(error) }; }
  });
}

/** The first candidate that can take a message; `candidates` grows with the parents of archived ones unless `climb` is false. Throws when a read fails. */
export async function firstReachable(bb: BbPluginApi, candidates: string[], at: { threadId?: string } = {}, skipMissing = false, climb = true): Promise<string | undefined> {
  for (const threadId of candidates) {
    at.threadId = threadId;
    let thread: Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
    try {
      thread = await bb.sdk.threads.get({ threadId });
    } catch (error) {
      // The platform's authoritative "no such thread" rules a candidate out; any other failure is transient and still throws.
      if (skipMissing && typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") continue;
      throw error;
    }
    noteThreadEnvironment(thread);
    if (isSideChatShapedThread(thread)) continue;
    if (thread.archivedAt != null || thread.deletedAt != null) {
      // An archived asker's work moved up to its parent, so the message follows it there.
      if (climb && thread.parentThreadId && !candidates.includes(thread.parentThreadId)) candidates.push(thread.parentThreadId);
      continue;
    }
    if (thread.status === "stopping") continue;
    return threadId;
  }
  return undefined;
}

/**
 * The session a PR message goes to, `hold` when no single session can be told apart, undefined when the card has none. `linked` is
 * the sorted linked thread ids the choice was made from, unset when the owner was chosen.
 */
export type PrRecipient = { threadId: string; linked?: string[] } | "hold" | undefined;

/**
 * The session a PR message goes to: the card's lead, never through a parent. That is the explicitly designated owner when live, else the
 * card's only linked thread, else the one root of the card's session tree, else the one linked thread whose environment is on the PR
 * after a complete lookup. A thread counts only if it is live itself (an archived one does not hand over to its parent), and a link
 * that is only a parent fallback is no candidate. Anything else holds: a reviewer that checked out the branch, or a lookup that could
 * not finish, must not take the author's messages. `undefined` means no live lead: the message is not sent to anyone else. `onPr` returns
 * the linked threads on the PR, or null when the lookup is incomplete. Throws when a thread read or the reconcile fails, so the row backs off.
 */
export async function resolvePrRecipient(
  bb: BbPluginApi,
  store: TasksStore,
  taskId: string,
  pr: { ownerThreadId?: string; onPr: (threadIds: string[]) => Promise<Set<string> | null> },
): Promise<PrRecipient> {
  if (pr.ownerThreadId) {
    const owner = await firstReachable(bb, [pr.ownerThreadId], {}, true, false);
    return owner ? { threadId: owner } : undefined;
  }
  // Reconciling first detaches archived threads (and attaches the parent fallback), so the count below is of live links.
  const reachable = (await reconcileTaskThreadsStrict(bb, store, taskId)).map((link) => link.threadId);
  const all = store.listTaskThreads(taskId).map((link) => link.threadId);
  const fallback = store.parentFallbackThreadIds(taskId);
  const linked = all.filter((threadId) => !fallback.has(threadId));
  if (!linked.length) return undefined;
  let chosen = linked.length === 1 ? linked[0] : await treeRoot(bb, linked);
  if (!chosen) {
    const on = await pr.onPr(linked);
    if (on?.size === 1) chosen = [...on][0];
  }
  if (!chosen) return "hold";
  // A stopping session is still the one the message belongs to, so the row waits for it instead of going elsewhere.
  if (!reachable.includes(chosen)) throw new Error(`Thread ${chosen} is stopping`);
  const threadId = await firstReachable(bb, [chosen], {}, true, false);
  return threadId ? { threadId, linked: [...all].sort() } : undefined;
}

/**
 * The one linked thread with no other linked thread among its ancestors (unlinked threads in between do not count), or undefined
 * when there are several or none. Throws when a read fails, and when a linked thread is gone: the reconcile did not finish.
 */
async function treeRoot(bb: BbPluginApi, linked: string[]): Promise<string | undefined> {
  type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
  const reads = new Map<string, Promise<Thread | null>>();
  const read = (threadId: string) => {
    let thread = reads.get(threadId);
    if (!thread) {
      thread = bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") return null;
        throw error;
      });
      reads.set(threadId, thread);
    }
    return thread;
  };
  const roots: string[] = [];
  for (const threadId of linked) {
    const thread = await read(threadId);
    if (!thread || threadUnavailable(thread)) throw new Error(`Thread ${threadId} is still linked after it became unavailable`);
    const visited = new Set([threadId]);
    let ancestorId: string | null | undefined = thread.parentThreadId, root = true;
    while (ancestorId && !visited.has(ancestorId)) {
      if (linked.includes(ancestorId)) { root = false; break; }
      visited.add(ancestorId);
      ancestorId = (await read(ancestorId))?.parentThreadId;
    }
    if (root) roots.push(threadId);
  }
  return roots.length === 1 ? roots[0] : undefined;
}

export type Receipt =
  | { outcome: "appended" | "queued"; queuedMessageId: string }
  | { outcome: "inline"; inlineEventRef: string }
  /** Sent to an idle thread; its accepted-input event has not arrived yet. */
  | { outcome: "pending" }
  /** The write may or may not have happened and nothing proves either; it is never resent automatically. */
  | { outcome: "unknown"; error: string }
  /** Definitely not delivered: an explicit rejection, so a later pass may send again. */
  /** `terminal` marks a failure no later pass can change: the session's own environment is gone. */
  | { outcome: "failed"; error: string; status?: number; terminal?: "session_environment_gone"; skipped?: true; prewrite?: true };

/** How long an inline send waits for its accepted-input event before it stays `sending`; tests shorten it. */
export const receiptPolling = { tries: 3, delayMs: 300 };

const statusOf = (error: unknown) => (typeof error === "object" && error !== null && "status" in error && typeof error.status === "number" ? error.status : undefined);
// An update refused on its precondition (the row changed under us) proves the write did not commit; a 404 does not, since a dispatched row also vanishes.
const isPreconditionRejection = (error: unknown) => [409, 412].includes(statusOf(error) ?? 0);
// Any explicit 4xx response is a rejection by the server: nothing was written. A missing status (a lost response) is not.
export const isDefiniteSendFailure = (error: unknown) => { const status = statusOf(error) ?? 0; return status >= 400 && status <= 499; };

type QueueRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["queuedMessages"]["list"]>>[number];
const rowText = (row: QueueRow) => row.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

const HISTORY_PAGE = 50;
/** Page budgets of one search pass; a longer history takes several passes, resumed from the cursor. Tests shrink them to make the bounds bite. */
export const historyLimits = { passPages: 40, acceptancePages: 10, readTimeoutMs: 5000 };

/*
 * Receipt recovery: the history search for one attempt's marker, one bounded pass at a time.
 *
 * Every wait is bounded by a value fixed on the FIRST pass and never moved afterwards, and every completion test is computed
 * from the cursor, never remembered in a flag that outlives its inputs:
 *
 *   input / loop                         fixed bound (first pass)               done when (derived from the cursor)           later arrivals
 *   -----------------------------------  -------------------------------------  --------------------------------------------  ------------------------------------
 *   requests, newest to attempt start    `high` of pass 1 (gaps above it are    no saved gap that is not `late`               `late` gaps: searched, never block
 *                                        marked `late`)
 *   acceptances after a matching request `accBound`: newest acceptance present  `hit.after >= accBound` (the pointer has    acceptances above `accBound`: scanned
 *                                        on pass 1                              passed every acceptance of the window)        as late evidence, never block
 *   a new candidate request              (adds its id; the pointer rewinds to   the pointer is below `accBound` again, so   a candidate above `accBound` cannot
 *                                        min(pointer, its seq))                 the decision waits for its acceptance         have an acceptance inside the window
 *   history read errors                  5 failed passes over 30 minutes        the service records unknown, cursor kept      later success clears the count
 *
 * Ranges: the saved ranges are loaded before any read and are only ever dropped by reading them through (each range once, even if a
 * pass fails); a failed read of one range leaves the others their chance in the same pass, and is counted once at the end.
 *
 * Concurrency model: Work Board runs as ONE plugin instance per bb server; a reload disposes the old instance and the SDK aborts its
 * callers. In-flight sends, the pending-inline grace period and the per-attempt lock are therefore process-local on purpose. The
 * database guards (conditional cursor write, outcome only moves forward) are defence in depth, not cross-process coordination.
 *
 * Decision: `complete` = every non-late request gap is read AND (no candidate OR the acceptance pointer reached `accBound`).
 * A receipt found at any time, in or after the window, wins. Per pass the newest traffic takes at most half the budget while older
 * gaps wait, a stored acceptance scan goes first, so no stream of new events can postpone the decision.
 */
const headShare = () => historyLimits.passPages / 2;

/** `late` marks traffic that arrived after the decision window was fixed: it is searched as late evidence and never delays the decision. */
type Gap = { from?: number; to?: number; late?: boolean };
/** The search cursor persisted per attempt; see the table above. */
export interface HistoryCursor {
  high?: number;
  gaps?: Gap[];
  /** Newest acceptance seq present on the first pass: the upper bound of the acceptance window. */
  accBound?: number;
  hit?: { requestIds: string[]; after: number };
  errors?: { count: number; since: string; last: string };
}
export interface MarkerSearch {
  receipt: Receipt | null;
  cursor: HistoryCursor;
  /** The decision window is read: no receipt in it means none exists. False while it is unread, or when the read failed. */
  complete: boolean;
  /** Set when the history could not be read at all this pass; the cursor is unchanged. */
  error?: string;
}

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A marker is evidence only in the recipient's own queue or in its accepted-input history, never in a send response, and only as
 * text Work Board delivered: a queue row must carry our origin, and a request must carry the marker in a text block (and our origin
 * where the event states one). The history is read back to `since` (default five minutes ago), at most `historyLimits.passPages`
 * pages per pass, continuing from `cursor`. Progress is kept page by page: a failed read returns the cursor as far as it got.
 */
export async function searchAttentionMarker(bb: BbPluginApi, threadId: string, marker: string, since?: string, cursor: HistoryCursor = {}, deadRowId?: string): Promise<MarkerSearch> {
  let queueError: string | undefined;
  try {
    for (const row of await bb.sdk.threads.queuedMessages.list({ threadId, signal: AbortSignal.timeout(historyLimits.readTimeoutMs) })) {
      // A row the host will never send is no evidence of delivery.
      if (row.originPluginId !== bb.pluginId || row.id === deadRowId) continue;
      const text = rowText(row);
      const at = text.indexOf(marker);
      if (at >= 0) return { receipt: { outcome: text.slice(0, at).includes(QUEUED_NOTICE_SEPARATOR) ? "appended" : "queued", queuedMessageId: row.id }, cursor, complete: true };
    }
  } catch (error) {
    // Positive history evidence is still welcome, but without it an unreadable queue leaves the question open.
    queueError = failure(error);
  }
  const floor = since ? Date.parse(since) : Date.now() - 5 * 60_000;
  const next: HistoryCursor = { ...cursor };
  delete next.errors;
  let budget = historyLimits.passPages;
  const requestIds = new Set(cursor.hit?.requestIds ?? []);
  let hitAfter = cursor.hit?.after;
  let high = cursor.high;
  let fresh = false;
  type Work = Gap & { done?: boolean };
  const work: Work[] = [];
  const key = (gap: Gap) => `${gap.from ?? ""}:${gap.to ?? ""}:${gap.late ? 1 : 0}`;
  /** Every range not yet read through, each once: a saved range is only ever dropped by reading it. */
  const unfinished = (): Gap[] => {
    const seen = new Set<string>();
    return work.filter((gap) => !gap.done).map((gap) => ({ ...(gap.from !== undefined ? { from: gap.from } : {}), ...(gap.to !== undefined ? { to: gap.to } : {}), ...(gap.late ? { late: true as const } : {}) })).filter((gap) => !seen.has(key(gap)) && seen.add(key(gap)));
  };
  /** The cursor as far as this pass got, kept per page so a later failing page loses nothing. */
  const progress = (): HistoryCursor => ({ ...next, high, gaps: unfinished(), ...(requestIds.size && hitAfter !== undefined ? { hit: { requestIds: [...requestIds], after: hitAfter } } : {}) });

  // The saved ranges are loaded before any read, so a failure anywhere in the pass cannot erase one.
  const saved = [...(cursor.gaps ?? [])].sort((a, b) => (a.from ?? Infinity) - (b.from ?? Infinity));
  const head: Work | undefined = cursor.high !== undefined && !saved.some((gap) => gap.from === undefined && gap.to === cursor.high && gap.late) ? { to: cursor.high, late: true } : undefined;
  if (head) work.push(head);
  work.push(...saved.map((gap) => ({ ...gap })));
  if (cursor.high === undefined && !saved.length) work.push({});

  // The acceptance follows its request, so page forward from the earliest matching request; the pointer only moves forward, except
  // that a newly found candidate rewinds it to its own seq.
  const scanAcceptance = async (cap: number): Promise<Receipt | null> => {
    fresh = false;
    let after = hitAfter!;
    for (let page = 0; page < cap && budget > 0; page++) {
      budget--;
      const accepted = await bb.sdk.threads.events.list({ threadId, types: ["turn/input/accepted"], order: "asc", limit: String(HISTORY_PAGE), afterSeq: String(after), signal: AbortSignal.timeout(historyLimits.readTimeoutMs) });
      const hit = accepted.find((event) => event.type === "turn/input/accepted" && requestIds.has((event.data as { clientRequestId?: string }).clientRequestId ?? ""));
      if (hit) return { outcome: "inline", inlineEventRef: `${threadId}:${hit.seq}` };
      if (accepted.length) after = hitAfter = accepted.at(-1)!.seq;
      if (accepted.length < HISTORY_PAGE) return null;
    }
    return null;
  };

  // Reads one stretch of requests newest first, spending at most `cap` pages and moving `gap.from` down after each page.
  const scanRequests = async (gap: Work, cap: number): Promise<void> => {
    let first = gap.from === undefined;
    for (let page = 0; ; page++) {
      if (page >= cap || budget <= 0) return;
      budget--;
      const events = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: String(HISTORY_PAGE), ...(gap.from !== undefined ? { beforeSeq: String(gap.from) } : {}), signal: AbortSignal.timeout(historyLimits.readTimeoutMs) });
      let before = gap.from;
      for (const event of events) {
        if (gap.to !== undefined && event.seq <= gap.to) { gap.done = true; return; }
        if (first) { high = Math.max(high ?? 0, event.seq); first = false; }
        const data = event.data as { requestId?: string; originPluginId?: unknown };
        const ours = typeof data.originPluginId !== "string" || data.originPluginId === bb.pluginId;
        if (event.type === "client/turn/requested" && ours && deliveredTexts(event.data).some((text) => text.includes(marker))) {
          const requestId = data.requestId;
          if (requestId && !requestIds.has(requestId)) {
            requestIds.add(requestId);
            // A new candidate: its acceptance may lie anywhere after it, so the pointer rewinds to it.
            hitAfter = Math.min(hitAfter ?? event.seq, event.seq);
            fresh = true;
          }
        }
        before = event.seq;
      }
      gap.from = before;
      if (events.length < HISTORY_PAGE || (events.at(-1)?.createdAt ?? Infinity) < floor) { gap.done = true; return; }
    }
  };

  // Independent reads: a failure of one leaves the others their chance, and is reported once the pass is over.
  let readError: unknown;
  const guarded = async <T>(job: () => Promise<T>): Promise<T | undefined> => {
    try { return await job(); } catch (error) { readError ??= error; return undefined; }
  };

  if (cursor.accBound === undefined) {
    // Pass 1 fixes the acceptance window: whatever acceptances exist now. One page of the budget.
    budget--;
    await guarded(async () => {
      const newest = await bb.sdk.threads.events.list({ threadId, types: ["turn/input/accepted"], order: "desc", limit: "1", signal: AbortSignal.timeout(historyLimits.readTimeoutMs) });
      next.accBound = newest[0]?.seq ?? 0;
    });
  }
  if (cursor.hit) {
    const found = await guarded(() => scanAcceptance(historyLimits.acceptancePages));
    if (found) return { receipt: found, cursor: progress(), complete: true };
  }
  // Requests newer than the last pass first, but only up to their share while older ranges wait.
  if (head) {
    const spent = historyLimits.passPages - budget;
    await guarded(() => scanRequests(head, saved.length ? Math.max(0, headShare() - spent) : budget));
  }
  for (const gap of work) if (gap !== head) await guarded(() => scanRequests(gap, budget));
  if (requestIds.size && hitAfter !== undefined && fresh && budget > 0) {
    // A request found in this pass: look for its acceptance with whatever pages are left.
    const found = await guarded(() => scanAcceptance(budget));
    if (found) return { receipt: found, cursor: progress(), complete: true };
  }
  const result = progress();
  if (readError !== undefined) return { receipt: null, cursor: result, complete: false, error: failure(readError) };
  // The queue could not be read and nothing positive turned up: that is a failed read, not an absence.
  if (queueError !== undefined) return { receipt: null, cursor: result, complete: false, error: `Queue unreadable: ${queueError}` };
  const complete = result.accBound !== undefined && (result.gaps ?? []).every((gap) => gap.late) && (!result.hit || result.hit.after >= result.accBound);
  return { receipt: null, cursor: result, complete };
}

export async function findAttentionMarker(bb: BbPluginApi, threadId: string, marker: string, since?: string): Promise<Receipt | null> {
  return (await searchAttentionMarker(bb, threadId, marker, since)).receipt;
}

type AppendResult = { kind: "none" } | { kind: "done"; receipt: Receipt };

// Like appendToQueuedNotice, but a failed update is judged by re-reading the row, never by guessing.
async function appendMarked(bb: BbPluginApi, threadId: string, text: string, marker: string, guard?: () => boolean, verify?: () => Promise<boolean>, onWrite?: () => void): Promise<AppendResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let last: QueueRow | undefined;
    try {
      last = (await bb.sdk.threads.queuedMessages.list({ threadId, signal: AbortSignal.timeout(historyLimits.readTimeoutMs) })).at(-1);
    } catch (error) {
      // Nothing has been written yet, so a failed or timed-out read is a definite failure: the batch is retried later, not sent blind.
      return { kind: "done", receipt: { outcome: "failed", error: `Queue unreadable: ${errorMessage(error)}`, ...(onWrite ? { prewrite: true as const } : {}) } };
    }
    const part = last?.content.length === 1 ? last.content[0] : undefined;
    if (!last || !part || part.type !== "text" || isOracleCopy(part.text) || isExecutorReminderText(part.text) || isLeadIdleText(part.text) || isCommitNotice(part.text) || isResumeNotice(part.text) || part.text.includes("<!-- work-board-pause-expiry:") || last.originPluginId !== bb.pluginId || (last.state !== "queued" && last.state !== "waiting") || !last.editable) return { kind: "none" };
    if (verify && !(await verify())) return { kind: "done", receipt: SKIPPED };
    if (guard && !guard()) return { kind: "done", receipt: SKIPPED };
    try {
      onWrite?.();
      await bb.sdk.threads.queuedMessages.update({ threadId, queuedMessageId: last.id, expectedUpdatedAt: last.updatedAt, input: [{ ...part, text: part.text + QUEUED_NOTICE_SEPARATOR + text }] });
      return { kind: "done", receipt: { outcome: "appended", queuedMessageId: last.id } };
    } catch (error) {
      if (isPreconditionRejection(error)) continue;
      const message = errorMessage(error);
      // An explicit 4xx response is a definite rejection whatever the readback says; only a missing or lost response is ambiguous.
      const definite = isDefiniteSendFailure(error);
      let again: QueueRow | undefined;
      try {
        again = (await bb.sdk.threads.queuedMessages.list({ threadId, signal: AbortSignal.timeout(historyLimits.readTimeoutMs) })).find((row) => row.id === last.id);
      } catch {
        return { kind: "done", receipt: definite ? { outcome: "failed", error: message } : { outcome: "unknown", error: message } };
      }
      if (again && rowText(again).includes(marker)) return { kind: "done", receipt: { outcome: "appended", queuedMessageId: again.id } };
      if (definite) return { kind: "done", receipt: { outcome: "failed", error: message } };
      // A row that left the queue may have dispatched with our text, so the accepted-input history decides; otherwise nothing more is written.
      const found = again ? null : await findAttentionMarker(bb, threadId, marker);
      return { kind: "done", receipt: found ?? { outcome: "unknown", error: message } };
    }
  }
  return { kind: "none" };
}

/**
 * `fresh` never merges into a queued notice: the message is its own queue row, so it stays apart from what is already queued.
 * `queued` puts a new message on the host's queue even when the session is idle, so the dispatch hook judges it before any turn.
 * `guard` is read under the per-thread lock after each queue read and before each write. `distinctSkip` distinguishes a
 * definitely unwritten guard skip from a transport failure while preserving older callers' receipt behavior.
 */
export type DeliverOptions = { fresh?: boolean; queued?: boolean; guard?: () => boolean; verify?: () => Promise<boolean>; onWrite?: () => void; distinctSkip?: boolean };
/** How far ahead a queued-only message is timed: far enough to still be ahead when the host takes it. */
const QUEUED_SEND_DELAY_MS = 5_000;
const STALE: Receipt = { outcome: "failed", error: "The message is no longer due; nothing was sent" };
const SKIPPED: Receipt = { ...STALE, skipped: true };

/**
 * Deliver `text` carrying `marker` and report what is provable: `appended` (merged into our queued notice, with its row id),
 * `queued` (a new row), `inline` (accepted-input event seen), `pending` (sent inline, event not yet seen), `failed` (explicitly
 * rejected) or `unknown` (possibly written, never resent). Runs under the same per-thread serialization as the other notice writers.
 */
export function deliverWithReceipt(bb: BbPluginApi, threadId: string, text: string, marker: string, options: DeliverOptions = {}): Promise<Receipt> {
  const body = `${text}\n\n${marker}`;
  return serialPerThread(threadId, async (): Promise<Receipt> => {
    const skipped = () => options.distinctSkip ? SKIPPED : STALE;
    if (options.guard && !options.guard()) return skipped();
    try { await assertSessionDeliverable(bb, threadId); } catch (error) {
      if (error instanceof SessionEnvironmentGoneError) return { outcome: "failed", error: error.message, terminal: "session_environment_gone" };
      throw error;
    }
    // The check awaited the host: the guard is read again before any append or send.
    if (options.guard && !options.guard()) return skipped();
    const appended = options.fresh ? ({ kind: "none" } as AppendResult) : await appendMarked(bb, threadId, body, marker, options.guard, options.verify, options.onWrite);
    if (appended.kind === "done") return appended.receipt.outcome === "failed" && appended.receipt.skipped ? skipped() : appended.receipt;
    if (options.verify && !(await options.verify())) return skipped();
    if (options.guard && !options.guard()) return skipped();
    try {
      options.onWrite?.();
      const sent = await bb.sdk.threads.send({ threadId, originPluginId: bb.pluginId, input: [{ type: "text", text: withPluginHeader(bb.pluginId, body), mentions: [] }], mode: "queue-if-active", ...(options.queued ? { sendAt: Date.now() + QUEUED_SEND_DELAY_MS } : {}) });
      if (sent.delivery === "queued") return { outcome: "queued", queuedMessageId: sent.queuedMessage.id };
      for (let attempt = 0; attempt < receiptPolling.tries; attempt++) {
        const found = await findAttentionMarker(bb, threadId, marker);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, receiptPolling.delayMs));
      }
      return { outcome: "pending" };
    } catch (error) {
      if (isDefiniteSendFailure(error)) return { outcome: "failed", error: errorMessage(error), status: statusOf(error) };
      return (await findAttentionMarker(bb, threadId, marker)) ?? { outcome: "unknown", error: errorMessage(error) };
    }
  });
}
