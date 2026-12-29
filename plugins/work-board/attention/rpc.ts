import type { BbPluginApi, ExperimentalPluginRpcHandlerContext, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { refusePluginWrite } from "../config/manager-settings";
import { ORACLE_CONFIG_KEYS } from "../shared/oracle";
import { managerProblemText, type ManagerLookup } from "../shared/attention";
import type { tasksRpcContract } from "../shared/contract";
import { leadIdleService } from "./lead-idle";
import { assignManager, currentManagerClaim, readManagerRow, registerManagerClaim, revertManagerClaim } from "./manager-claim";
import { dismissRotationFailure, registerManagerRotation, rotationStatus, startRotation } from "./manager-rotation";
import { attentionService } from "./service";
import { readOracleSettings, uiOracleEnabled, writeOracleBinding, writeOracleCardSetting, writeOracleMode, writeUiOracleEnabled } from "./oracle-settings";
import { readModelTiers } from "../schedule/policy";

/** Starts the attention service: its listeners, receipt recovery, scheduled reconciliation and the initial drain. */
export function registerAttention(bb: BbPluginApi): void {
  attentionService(bb).register();
  leadIdleService(bb).register();
  registerManagerClaim(bb);
  registerManagerRotation(bb);
}

/** The owner's settings calls, served on the app's tasks contract. */
export function attentionUiHandlers(bb: BbPluginApi, store: TasksApiStore): Pick<PluginRpcHandlers<typeof tasksRpcContract>, "getOracleSettings" | "updateOracleBinding" | "updateOracleMode" | "updateOracleCardSetting" | "updateUiOracleEnabled" | "listOracleTiers" | "getAttentionSettings" | "updateAttentionManager" | "rotateManager" | "dismissRotationFailure" | "revertAttentionManagerClaim"> {
  const db = bb.storage.database();
  const service = attentionService(bb);
  const requireTracker = (projectId: string) => {
    const project = store.tasks.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    return project;
  };
  return {
    getOracleSettings({ projectId, audience }) {
      const linkedBbProjectId = requireTracker(projectId).linkedBbProjectId ?? null;
      const { generation: _, ...settings } = readOracleSettings(db, projectId, audience);
      return { ...settings, linkedBbProjectId, ...(audience === "ui" ? { enabled: uiOracleEnabled(db, projectId) } : {}) };
    },
    updateOracleCardSetting({ projectId, key, value, audience = "decision" }, context?: ExperimentalPluginRpcHandlerContext) {
      refusePluginWrite(context, { [ORACLE_CONFIG_KEYS[audience][key]]: value });
      requireTracker(projectId);
      writeOracleCardSetting(bb, projectId, key, value, undefined, audience);
      return { ok: true as const };
    },
    updateUiOracleEnabled({ projectId, enabled }, context?: ExperimentalPluginRpcHandlerContext) {
      refusePluginWrite(context, { uiOracleEnabled: enabled ? "on" : "off" });
      requireTracker(projectId);
      writeUiOracleEnabled(bb, projectId, enabled);
      return { ok: true as const };
    },
    async listOracleTiers({ projectId }) {
      const linked = requireTracker(projectId).linkedBbProjectId;
      return { tiers: linked ? await readModelTiers(bb, linked) : [] };
    },
    async updateOracleBinding({ projectId, bbProjectId, threadId, audience = "decision" }, context?: ExperimentalPluginRpcHandlerContext) {
      refusePluginWrite(context, { [ORACLE_CONFIG_KEYS[audience].thread]: threadId });
      requireTracker(projectId);
      if ((bbProjectId === null) !== (threadId === null)) throw new Error("Oracle project and thread must be set together");
      await writeOracleBinding(bb, projectId, { bbProjectId, threadId }, undefined, audience);
      return { ok: true as const };
    },
    updateOracleMode({ projectId, mode, audience = "decision" }, context?: ExperimentalPluginRpcHandlerContext) {
      refusePluginWrite(context, { [ORACLE_CONFIG_KEYS[audience].mode]: mode });
      requireTracker(projectId);
      writeOracleMode(bb, projectId, mode, undefined, audience);
      return { ok: true as const };
    },
    async getAttentionSettings({ projectId }) {
      const project = requireTracker(projectId);
      const managerRow = () => readManagerRow(db, projectId);
      const read = async () => { const id = managerRow()?.manager || null; return { id, lookup: await service.lookupManager(id) }; };
      // Everything after the lookup is read in one synchronous snapshot, so the manager and the warning cannot disagree. If the
      // manager changed while it was read, the read is made once more; a second change reports it as unverified for now.
      let result = await read();
      if ((managerRow()?.manager || null) !== result.id) result = await read();
      const manager = managerRow();
      // A second change leaves the read for another manager: an empty setting is "none", anything else is unverified for now.
      const lookup: ManagerLookup = (manager?.manager || null) === result.id ? result.lookup
        : !manager?.manager ? { status: "unusable", cause: "none", detectedAt: new Date().toISOString() } : { status: "unavailable", error: "The manager changed while it was read" };
      return {
        trackerId: projectId, linkedBbProjectId: project.linkedBbProjectId ?? null,
        manager: manager?.manager ?? null, managerChangedAt: manager?.changed_at ?? null, managerPrevious: manager?.previous ?? null,
        managerClaimId: currentManagerClaim(db, projectId, manager),
        managerLookup: lookup.status === "usable" ? { status: "usable" as const } : lookup.status === "unusable" ? { status: "unusable" as const, cause: lookup.cause, detectedAt: lookup.detectedAt } : { status: "unavailable" as const },
        managerWarning: managerProblemText(lookup),
        rotation: rotationStatus(db, projectId, manager?.revision ?? 0),
      };
    },
    updateAttentionManager({ projectId, manager }, context?: ExperimentalPluginRpcHandlerContext) {
      requireTracker(projectId);
      refusePluginWrite(context, { manager });
      return assignManager(bb, projectId, manager);
    },
    rotateManager({ projectId }, context?: ExperimentalPluginRpcHandlerContext) {
      if (context?.experimental_caller.kind === "plugin") throw new Error("Only the owner app can rotate the manager");
      requireTracker(projectId);
      return startRotation(bb, projectId);
    },
    dismissRotationFailure({ projectId }, context?: ExperimentalPluginRpcHandlerContext) {
      if (context?.experimental_caller.kind === "plugin") throw new Error("Only the owner app can dismiss a rotation warning");
      requireTracker(projectId);
      return dismissRotationFailure(bb, projectId);
    },
    revertAttentionManagerClaim({ projectId, claimId }, context?: ExperimentalPluginRpcHandlerContext) {
      if (context?.experimental_caller.kind === "plugin") throw new Error("Only the owner app can revert a manager claim");
      requireTracker(projectId);
      return revertManagerClaim(bb, projectId, claimId);
    },
  };
}
