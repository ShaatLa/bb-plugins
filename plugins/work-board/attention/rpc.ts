import type { BbPluginApi, ExperimentalPluginRpcHandlerContext, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishProjectsChanged } from "../api";
import { managerProblemText, type ManagerLookup } from "../shared/attention";
import type { tasksRpcContract } from "../shared/contract";
import { leadIdleService } from "./lead-idle";
import { assignManager, currentManagerClaim, readManagerRow, registerManagerClaim, revertManagerClaim } from "./manager-claim";
import { getModeRow, kindState } from "./modes";
import { attentionService } from "./service";
import { isSideChatShapedThread } from "../shared/side-chat";
import { refreshOracleCard } from "../structured/oracle";

interface AttemptRow { attempt_id: string; tracker_id: string; recipient_thread_id: string; started_at: string; error: string | null }

/** Starts the attention service: its listeners, receipt recovery, scheduled reconciliation and the initial drain. */
export function registerAttention(bb: BbPluginApi): void {
  attentionService(bb).register();
  leadIdleService(bb).register();
  registerManagerClaim(bb);
}

/** The owner's settings calls, served on the app's tasks contract. */
export function attentionUiHandlers(bb: BbPluginApi, store: TasksApiStore): Pick<PluginRpcHandlers<typeof tasksRpcContract>, "getOracleSettings" | "updateOracleBinding" | "updateOracleMode" | "getAttentionSettings" | "updateAttentionMode" | "updateAttentionManager" | "revertAttentionManagerClaim" | "resolveAttentionAttempt"> {
  const db = bb.storage.database();
  const oracleWrites = new Map<string, number>();
  /** The cards whose questions Oracle holds now: a committed binding or mode change returns them to the owner, and their counts, label and attention follow. */
  const oracleLive = (trackerId: string) => db.prepare<[string], { task_id: string }>("SELECT DISTINCT task_id FROM oracle_routes WHERE tracker_id=? AND state IN ('pending','assigned')").all(trackerId).map(row => row.task_id);
  const oracleReturned = (trackerId: string, taskIds: string[]) => {
    for (const taskId of taskIds) {
      refreshOracleCard(bb, taskId);
      bb.realtime.publish("tasks:changed", { taskId, projectId: trackerId });
    }
  };
  const service = attentionService(bb);
  const requireTracker = (projectId: string) => {
    const project = store.tasks.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    return project;
  };
  return {
    getOracleSettings({ projectId }) {
      requireTracker(projectId);
      const row = db.prepare<[string], { bb_project_id: string | null; thread_id: string | null; mode: "test" | "autonomous" }>("SELECT bb_project_id, thread_id, mode FROM oracle_settings WHERE tracker_id=?").get(projectId);
      return { bbProjectId: row?.bb_project_id ?? null, threadId: row?.thread_id ?? null, mode: row?.mode ?? ("test" as const) };
    },
    async updateOracleBinding({ projectId, bbProjectId, threadId }, context?: ExperimentalPluginRpcHandlerContext) {
      if (context?.experimental_caller.kind === "plugin") throw new Error("Only the owner app can change Oracle settings");
      requireTracker(projectId);
      if ((bbProjectId === null) !== (threadId === null)) throw new Error("Oracle project and thread must be set together");
      const revision = (oracleWrites.get(projectId) ?? 0) + 1;
      oracleWrites.set(projectId, revision);
      if (bbProjectId && threadId) {
        const thread = await bb.sdk.threads.get({ threadId });
        if (!thread || thread.id !== threadId || thread.projectId !== bbProjectId || thread.archivedAt != null || thread.deletedAt != null || thread.status === "stopping" || isSideChatShapedThread(thread)) throw new Error("Oracle thread is unavailable or belongs to another project");
      }
      if (oracleWrites.get(projectId) !== revision) throw new Error("Oracle selection was superseded by a later change");
      const returned = oracleLive(projectId);
      db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?) ON CONFLICT(tracker_id) DO UPDATE SET bb_project_id=excluded.bb_project_id, thread_id=excluded.thread_id").run(projectId, bbProjectId, threadId);
      oracleReturned(projectId, returned);
      publishProjectsChanged(bb, projectId);
      return { ok: true as const };
    },
    updateOracleMode({ projectId, mode }, context?: ExperimentalPluginRpcHandlerContext) {
      if (context?.experimental_caller.kind === "plugin") throw new Error("Only the owner app can change Oracle settings");
      requireTracker(projectId);
      const returned = oracleLive(projectId);
      db.prepare("INSERT INTO oracle_settings(tracker_id, mode) VALUES (?, ?) ON CONFLICT(tracker_id) DO UPDATE SET mode=excluded.mode").run(projectId, mode);
      oracleReturned(projectId, returned);
      publishProjectsChanged(bb, projectId);
      return { ok: true as const };
    },
    async getAttentionSettings({ projectId }) {
      const project = requireTracker(projectId);
      const managerRow = () => readManagerRow(db, projectId);
      const read = async () => { const id = managerRow()?.manager || null; return { id, lookup: await service.lookupManager(id) }; };
      // Everything after the lookup is read in one synchronous snapshot, so the mode and the warning cannot disagree. If the
      // manager changed while it was read, the read is made once more; a second change reports it as unverified for now.
      let result = await read();
      if ((managerRow()?.manager || null) !== result.id) result = await read();
      const manager = managerRow();
      // A second change leaves the read for another manager: an empty setting is "none", anything else is unverified for now.
      const lookup: ManagerLookup = (manager?.manager || null) === result.id ? result.lookup
        : !manager?.manager ? { status: "unusable", cause: "none", detectedAt: new Date().toISOString() } : { status: "unavailable", error: "The manager changed while it was read" };
      const row = getModeRow(db, projectId);
      const state = kindState(db, projectId);
      return {
        trackerId: projectId, linkedBbProjectId: project.linkedBbProjectId ?? null, state, changedAt: row.changed_at, previousMode: row.previous_mode,
        manager: manager?.manager ?? null, managerChangedAt: manager?.changed_at ?? null, managerPrevious: manager?.previous ?? null,
        managerClaimId: currentManagerClaim(db, projectId, manager),
        managerLookup: lookup.status === "usable" ? { status: "usable" as const } : lookup.status === "unusable" ? { status: "unusable" as const, cause: lookup.cause, detectedAt: lookup.detectedAt } : { status: "unavailable" as const },
        managerWarning: managerProblemText(lookup, state.effective.mode),
        unresolvedAttempts: db.prepare<[string], AttemptRow>("SELECT * FROM attention_attempts WHERE tracker_id=? AND kind='stale-status' AND outcome='unknown' AND disposition IS NULL ORDER BY started_at").all(projectId).map((attempt) => ({
          attemptId: attempt.attempt_id,
          occurrenceIds: db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=? ORDER BY occurrence_id").all(attempt.attempt_id).map((item) => item.occurrence_id),
          recipientThreadId: attempt.recipient_thread_id, startedAt: attempt.started_at, error: attempt.error, canRetry: service.canRetry(attempt),
        })),
      };
    },
    async updateAttentionMode({ projectId, mode }) {
      requireTracker(projectId);
      if (mode === "shadow") throw new Error("Shadow mode was removed: stale-status notices are either on (live) or off.");
      const state = await service.setMode({ trackerId: projectId, mode });
      publishProjectsChanged(bb, projectId);
      return state;
    },
    updateAttentionManager({ projectId, manager }) {
      requireTracker(projectId);
      return assignManager(bb, projectId, manager);
    },
    revertAttentionManagerClaim({ projectId, claimId }, context?: ExperimentalPluginRpcHandlerContext) {
      if (context?.experimental_caller.kind === "plugin") throw new Error("Only the owner app can revert a manager claim");
      requireTracker(projectId);
      return revertManagerClaim(bb, projectId, claimId);
    },
    async resolveAttentionAttempt({ attemptId, disposition }) {
      await service.resolveAttempt(attemptId, disposition);
      return { ok: true as const };
    },
  };
}
