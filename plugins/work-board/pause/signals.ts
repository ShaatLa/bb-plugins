import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { inPilotScope, projectPolicies, staleRows } from "../attention/observe";
import { endPauses, expireDuePauses, pauseMode, startSignalPause, type PauseRow } from "./store";
import { sweepReturns } from "../queue/auto-dispatch";
import { returnProjects } from "./returners";
import { ORACLE_HELD, UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { doneSql } from "../db/status-sql";
import { drainPauseExpiryNotices } from "./expiry";
import { ORACLE_WAIT } from "./reason";
import { beginHandoff, observeEpisode } from "../active-limit/background-episodes";
import { readFactsIfLimited } from "../active-limit/admission";
import { backgroundEvidence, linkSignature } from "../active-limit/occupancy";
import { activityService, type BackgroundView } from "../activity";
import type { TasksApiStore } from "../api";
import { focusRevision, lifecycleRevision } from "../activity/lifecycle-revision";

/** Reconcile a single snapshot in one transaction; a failed SDK read leaves signal state untouched. */
export async function sweepPauseSignals(bb: BbPluginApi, store?: TasksApiStore): Promise<void> {
  const db = bb.storage.database();
  const hosts = new Map<string, Awaited<ReturnType<typeof readFactsIfLimited>>>();
  // Ready cards come back first: expiry below goes row by row, and must see each cleared card's place in line as it is now.
  if (store && returnProjects(db).length) await sweepReturns(bb, store);
  if (store) for (const { project_id } of db.prepare<[], { project_id: string }>("SELECT DISTINCT t.project_id FROM task_pauses x JOIN tasks t ON t.id=x.task_id").all()) hosts.set(project_id, await readFactsIfLimited(bb, store, project_id));
  // With a store a return pass follows each write below: in a limited project it, not the row by row ends here, brings a card back.
  const toPass = store !== undefined;
  db.transaction(() => {
    expireDuePauses(db, new Date().toISOString(), undefined, projectId => hosts.get(projectId), toPass);
  })();
  // After the commit, and without holding up the signal sweep below.
  void drainPauseExpiryNotices(bb);
  if (store && returnProjects(db).length) await sweepReturns(bb, store);
  const modes = new Map(db.prepare<[], { project_id: string; mode: string }>("SELECT project_id,mode FROM pause_modes WHERE mode<>'off'").all().map(row => [row.project_id, row.mode]));
  const policies = projectPolicies(db);
  const cards = staleRows(db).filter(row => modes.has(row.project_id) && !row.archived && policies.has(row.project_id) && inPilotScope(policies.get(row.project_id)!, row.status));
  const ids = cards.map(card => card.id);
  const links = ids.length ? db.prepare<[string], { task_id: string; thread_id: string }>("SELECT task_id,thread_id FROM task_threads WHERE task_id IN (SELECT value FROM json_each(?)) AND live_status NOT IN ('completed','failed')").all(JSON.stringify(ids)) : [];
  const threadIds = [...new Set(links.map(link => link.thread_id))];
  const revisions = new Map(threadIds.map(id => [id, lifecycleRevision(bb, id)]));
  const snapshots = new Map<string, Awaited<ReturnType<typeof bb.sdk.threads.list>>[number]>();
  try {
    for (let i = 0; i < threadIds.length; i += 200) {
      const batch = threadIds.slice(i, i + 200);
      for (const thread of await bb.sdk.threads.list({ threadIds: batch, limit: batch.length, includeHidden: true })) snapshots.set(thread.id, thread);
    }
  } catch (error) {
    bb.log.warn(`Pause signal read failed: ${String(error)}`);
    return;
  }
  const running = (thread: NonNullable<ReturnType<typeof snapshots.get>>) => !thread.archivedAt && !thread.deletedAt && thread.activity.activeBackgroundCommandCount + thread.activity.activeBackgroundAgentCount + thread.activity.activeWorkflowCount > 0;
  const pauseOf = (taskId: string, threadId: string) => db.prepare<[string, string], PauseRow>("SELECT * FROM task_pauses WHERE task_id=? AND signal='background' AND thread_id=?").get(taskId, threadId);
  // May a background pause start on this link? Its session is idle with work running, and neither a pause nor a latch is there.
  const startable = (taskId: string, threadId: string) => {
    const thread = snapshots.get(threadId);
    return Boolean(thread && thread.status === "idle" && running(thread) && !pauseOf(taskId, threadId)
      && db.prepare<[string, string]>("SELECT 1 FROM task_threads WHERE task_id=? AND thread_id=? AND live_status='idle'").get(taskId, threadId)
      && !db.prepare<[string, string]>("SELECT 1 FROM pause_latches WHERE task_id=? AND thread_id=?").get(taskId, threadId));
  };
  if (store) for (const projectId of new Set(cards.map(card => card.project_id))) if (!hosts.has(projectId)) hosts.set(projectId, await readFactsIfLimited(bb, store, projectId));
  // A new pause is written with the episode it was seen for, so a command that ends before the card is next counted still leaves its handoff.
  const starting = links.filter(link => startable(link.task_id, link.thread_id)).map(link => link.thread_id);
  const views = store && starting.length ? await activityService(bb, store).background(starting) : new Map<string, BackgroundView>();
  db.transaction(() => {
    const currentCards = new Map(staleRows(db, ids).map(card => [card.id, card]));
    for (const original of cards) {
      const card = currentCards.get(original.id);
      if (!card || card.archived || card.project_id !== original.project_id || !policies.has(card.project_id) || !inPilotScope(policies.get(card.project_id)!, card.status)) continue;
      if (pauseMode(db, card.project_id) === "off") continue;
      const applied = true;
      for (const [signal, present] of [["held", card.held], ["owner_question", card.waiting_owner]] as const) {
        const existing = db.prepare<[string, string], PauseRow>("SELECT * FROM task_pauses WHERE task_id=? AND signal=?").get(card.id, signal);
        if (present && !existing) {
          const detail = signal === "held"
            ? db.prepare<[string], { value: string }>(`SELECT p.prefix || '-' || b.number AS value FROM task_dependencies d JOIN tasks b ON b.id=d.blocking_task_id JOIN projects p ON p.id=b.project_id WHERE d.task_id=? AND NOT ${doneSql("b", "p")} LIMIT 1`).get(card.id)?.value
            : db.prepare<[string], { value: string }>(`SELECT q.id AS value FROM task_questions q WHERE q.task_id=? AND ${UNANSWERED_QUESTION} ORDER BY ${ORACLE_HELD} LIMIT 1`).get(card.id)?.value;
          // The stored signal stays owner_question; the reason names who holds the question when the pause begins.
          const waiting = signal === "owner_question" && detail && db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM task_questions q WHERE q.id=? AND ${ORACLE_HELD}`).get(detail) ? ORACLE_WAIT : "waiting on owner question";
          startSignalPause(db, card.id, signal, "system", signal === "held" ? `waiting on ${detail ?? "a predecessor"}` : `${waiting} ${detail ?? "unknown"}`, true);
        }
        if (!present && existing) endPauses(db, card.id, "signal_cleared", "system", { signal }, undefined, hosts.get(card.project_id));
        // A signal that came back is not waiting for a slot any more.
        if (present && existing) db.prepare<[string]>("UPDATE task_pauses SET cleared_at=NULL WHERE id=?").run(existing.id);
      }
      for (const link of links.filter(link => link.task_id === card.id)) {
        if (!db.prepare<[string, string]>("SELECT 1 FROM task_threads WHERE task_id=? AND thread_id=? AND live_status NOT IN ('completed','failed')").get(link.task_id, link.thread_id)) continue;
        const thread = snapshots.get(link.thread_id);
        if (!thread || lifecycleRevision(bb, link.thread_id) !== revisions.get(link.thread_id)) continue;
        const busy = running(thread);
        const existing = pauseOf(card.id, link.thread_id);
        if (busy && existing) db.prepare<[string]>("UPDATE task_pauses SET cleared_at=NULL WHERE id=?").run(existing.id);
        if (!busy) {
          db.prepare<[string, string]>("DELETE FROM pause_latches WHERE task_id=? AND thread_id=? AND release_on='cleared'").run(card.id, link.thread_id);
          // The command is gone: an admitted episode ends here and keeps its handoff window for the report that follows, whatever happens to the pause row.
          if (existing) { beginHandoff(db, existing.id); endPauses(db, card.id, "signal_cleared", link.thread_id, { signal: "background", threadId: link.thread_id, toPass }, undefined, hosts.get(card.project_id)); }
        } else if (startable(card.id, link.thread_id)) {
          const seen = views.get(link.thread_id);
          const view = seen?.readable && lifecycleRevision(bb, link.thread_id) === seen.revision && focusRevision(bb, link.thread_id) === seen.focusRevision ? seen : undefined;
          // Nothing runs any more: the command ended since the list above was read.
          if (view?.liveCount === 0) continue;
          const pauseId = startSignalPause(db, card.id, "background", link.thread_id, `background work in @thread:${link.thread_id}`, applied);
          if (view && backgroundEvidence(db, card.project_id, new Date().toISOString()).some(row => row.id === pauseId))
            observeEpisode(db, { pauseId, projectId: card.project_id, taskId: card.id, threadId: link.thread_id, link: linkSignature(db, card.id, link.thread_id), view });
        }
      }
    }
    // A removed or terminal link cannot keep its old background episode alive.
    for (const row of db.prepare<[], PauseRow>("SELECT * FROM task_pauses WHERE source='auto'").all()) {
      // A card outside the pilot is cleaned up here: the return pass would keep its pause for as long as the background work runs.
      const eligible = ids.includes(row.task_id);
      if (!eligible || (row.signal === "background" && !db.prepare<[string, string]>("SELECT 1 FROM task_threads WHERE task_id=? AND thread_id=? AND live_status NOT IN ('completed','failed')").get(row.task_id, row.thread_id)))
        endPauses(db, row.task_id, "signal_cleared", row.thread_id, { signal: row.signal, threadId: row.thread_id, toPass: toPass && eligible }, undefined, hosts.get(db.prepare<[string], { project_id: string }>("SELECT project_id FROM tasks WHERE id=?").get(row.task_id)?.project_id ?? ""));
    }
  })();
  // A signal that cleared just now may free its card, or put it in line for a slot.
  if (store && returnProjects(db).length) await sweepReturns(bb, store);
}
