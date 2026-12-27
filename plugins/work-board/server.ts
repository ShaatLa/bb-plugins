import { configureAgents } from "./agent-configuration";
import { registerDodRpc } from "./dod/rpc";
import { registerDodTool } from "./dod/service";
import { migrateSettings } from "./settings";
import { registerGlobalSettings } from "./global-settings";
import { storageService } from "./storage";
import { gitSyncService } from "./git-sync/service";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { createStore, publishProjectsChanged, registerTasksApi } from "./api";
import { drainIterationNotices, drainPlanReductionNotices } from "./plans/iteration-limit";
import { registerAttachments } from "./attachments";
import { registerAttention } from "./attention/rpc";
import { registerQueue } from "./queue";
import { registerQueueHygiene } from "./queue-hygiene";
import { registerWorkingNotStarted } from "./working-not-started/service";
import { registerDispatchGate } from "./attention/dispatch-gate";
import { registerTasksCli } from "./cli";
import { registerDelegation } from "./delegate";
import { registerLifecycle } from "./lifecycle";
import { registerCardSessionRoleTool } from "./session-roles/card-tool";
import { registerCreatedCardTools } from "./created-cards/tools";
import { registerProjectSettingAuthorizeTool } from "./config/manager-settings-tool";
import { registerSessionRoleAuthorizeTool } from "./session-roles/tool";
import { registerDecisionAuthorizeTool } from "./decision/tool";
import { registerPlanExemptionAuthorizeTool } from "./plan-exemption/tool";
import { registerTriageTool } from "./triage/tool";
import { registerPlanDefectTool } from "./plans/defect";
import { registerReviewTool } from "./review/tool";
import { registerReportTool } from "./api/report-tool";
import { TASK_LINK_INSTRUCTIONS } from "./shared/task-link";
import { registerMentions } from "./mentions";
import { planDebtService } from "./plan-debt/service";
import { repairExemptPlanDebt } from "./plan-debt/store";
import { checkOutbox } from "./structured/check-outbox";
import { autoArchiveTasks } from "./lifecycle/task-archive";
import { sweepPauseSignals } from "./pause/signals";
import { sweepActiveLimits } from "./active-limit";
import { sweepAutoLimits } from "./active-limit/auto";
import { registerActiveCardGate } from "./active-limit/gate-rpc";
import { registerCloseApprovedAttemptTool } from "./active-limit/resolution/tool";
import { registerCloseGrantTool } from "./active-limit/resolution/grant-tool";
import { onThreadFailed, onThreadGone, onThreadIdle } from "./structured/oracle";
import { registerOracleAnswerTool } from "./structured/oracle-tool";
import { recoverScheduledStarts, sweepScheduledStarts } from "./schedule/service";
import { cancelPendingSchedules } from "./schedule/store";
import { samplePauses } from "./pause/sample";
import { syncCapacityWaits } from "./attention/capacity-wait";
import pkg from "./package.json" with { type: "json" };

const WORK_BOARD_PLUGIN_NAME = "Work Board";
export const WORK_BOARD_PLUGIN_VERSION: string = pkg.version;

const tasksRpcContract = defineRpcContract({
  ping: {
    input: z.null(),
    output: z.object({ ok: z.literal(true), version: z.string() }),
  },
});

function statusPayload() {
  return { name: WORK_BOARD_PLUGIN_NAME, version: WORK_BOARD_PLUGIN_VERSION };
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info(`${WORK_BOARD_PLUGIN_NAME} ${WORK_BOARD_PLUGIN_VERSION} loaded`);

  const store = createStore(bb);
  // An interrupted send may have reached the lead. Do not retry an ambiguous delivery.
  bb.storage.database().prepare("UPDATE decision_deliveries SET payload=json_set(payload,'$.outcome','failed','$.reason','Delivery unconfirmed after restart') WHERE json_extract(payload,'$.outcome')='pending'").run();
  repairExemptPlanDebt(bb.storage.database());
  // Before anything sweeps a queue or a start: a pending scheduled start is cancelled, never launched.
  const unscheduled = cancelPendingSchedules(bb.storage.database());
  if (unscheduled) bb.log.warn(`${unscheduled} pending scheduled start(s) were cancelled: Work Board no longer starts cards on a schedule`);
  await migrateSettings(bb);
  await registerGlobalSettings(bb, () => {
    bb.realtime.publish("badge:changed", {});
    publishProjectsChanged(bb, null);
  });
  registerTasksApi(bb, store);
  registerDodRpc(bb, store);
  registerDodTool(bb, store);
  bb.background.schedule("plan-iteration-notices", "* * * * *", () => drainIterationNotices(bb));
  bb.background.schedule("plan-reduction-notices", "* * * * *", () => drainPlanReductionNotices(bb));
  registerAttention(bb);
  registerDispatchGate(bb, store);
  registerQueue(bb, store);
  registerQueueHygiene(bb);
  registerWorkingNotStarted(bb, store);
  registerAttachments(bb, store.tasks);
  registerTasksCli(bb, store, statusPayload());
  registerDelegation(bb, store);
  registerActiveCardGate(bb, store);
  registerCloseApprovedAttemptTool(bb, store);
  registerCloseGrantTool(bb, store);
  // Autonomous Oracle: the native answer tool, the host's lifecycle announcements, and one recovery pass per activation. No timers and no polling.
  const oracle = registerOracleAnswerTool(bb, store);
  for (const event of ["thread.archived", "thread.deleted"] as const) bb.events.on(event, ({ thread }) => onThreadGone(bb, thread, event === "thread.archived" ? "archived" : "deleted"));
  bb.events.on("thread.failed", ({ thread }) => onThreadFailed(bb, thread));
  bb.events.on("thread.idle", ({ thread }) => onThreadIdle(bb, thread.id));
  void oracle.recoverOracleRoutes().catch((error: unknown) => bb.log.warn(`Oracle recovery failed: ${String(error)}`));
  registerMentions(bb, store);
  planDebtService(bb, store.tasks).register();
  // Check answers held for the agent: a per-minute safety timer, and a drain at startup for batches left by a restart.
  checkOutbox(bb, store).register();
  registerSessionRoleAuthorizeTool(bb, store);
  registerProjectSettingAuthorizeTool(bb, store);
  registerDecisionAuthorizeTool(bb, store);
  registerCardSessionRoleTool(bb, store);
  registerCreatedCardTools(bb, store);
  registerPlanExemptionAuthorizeTool(bb, store);
  registerTriageTool(bb, store);
  registerPlanDefectTool(bb, store);
  registerReviewTool(bb, store);
  registerReportTool(bb, store);
  gitSyncService(bb, store).registerManagerTool();
  configureAgents(bb);
  // Read when a provider session starts, so only threads started or resumed after install see it.
  bb.agents.contributeInstructions(({ projectId }) =>
    store.tasks.listProjects().some((project) => project.linkedBbProjectId === projectId)
      ? TASK_LINK_INSTRUCTIONS
      : null,
  );
  // Reconciling every attached thread takes one SDK call each; doing it before load completes
  // made the plugin miss bb's 30 s load deadline on a busy server. Event handlers register synchronously.
  void registerLifecycle(bb, store).catch((error) => bb.log.warn(`Thread reconcile failed: ${String(error)}`));
  bb.background.schedule("archive-finished-reviews", "* * * * *", () => store.closures.archiveFinishedReviews());
  bb.background.schedule("auto-archive-tasks", "0 * * * *", async () => {
    const count = autoArchiveTasks(bb, store);
    if (count) bb.log.info(`Automatically archived ${count} tasks`);
  });

  bb.background.schedule("git-pr-sync", "* * * * *", () => gitSyncService(bb, store).runDue());
  // Card starts: a launch a restart interrupted is unknown (never relaunched), then a pass at startup and one a minute attaches and notifies.
  const interrupted = recoverScheduledStarts(bb.storage.database());
  if (interrupted) bb.log.warn(`${interrupted} start(s) were interrupted by a restart; their outcome is unknown and they are not launched again`);
  void sweepScheduledStarts(bb, store);
  bb.background.schedule("scheduled-starts", "* * * * *", () => sweepScheduledStarts(bb, store));
  bb.background.schedule("active-card-limits", "* * * * *", () => sweepActiveLimits(bb, store));
  bb.background.schedule("active-card-auto-limit", "*/10 * * * *", () => sweepAutoLimits(bb, store));
  bb.background.schedule("pause-signals", "* * * * *", () => sweepPauseSignals(bb, store));
  bb.background.schedule("capacity-waits", "* * * * *", () => syncCapacityWaits(bb, store.tasks));
  bb.background.schedule("pause-samples", "*/10 * * * *", () => samplePauses(bb));
  bb.events.on("thread.idle", () => { void sweepPauseSignals(bb, store); });
  bb.events.on("thread.idle", () => { void syncCapacityWaits(bb, store.tasks); });
  bb.background.schedule("storage-maintenance", "17 3 * * *", async () => {
    const result = await storageService(bb).run(false);
    if (result.removedFiles || result.removedRows) bb.log.info(`Storage cleanup removed ${result.removedFiles} files and ${result.removedRows} cache rows`);
  });

  bb.rpc.register(tasksRpcContract, {
    ping(): { ok: true; version: string } {
      return { ok: true, version: WORK_BOARD_PLUGIN_VERSION };
    },
  });
}
