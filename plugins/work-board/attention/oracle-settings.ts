import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishProjectsChanged } from "../api";
import { isSideChatShapedThread } from "../shared/side-chat";
import { ORACLE_CARD_SETTINGS, type OracleCardSetting, type OracleReasoning, type OracleSessionType } from "../shared/oracle";
import { refreshOracleCard } from "../structured/oracle";

export type OracleMode = "test" | "autonomous";
type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type OracleSettings = {
  bbProjectId: string | null; threadId: string | null; mode: OracleMode; generation: number;
  sessionType: OracleSessionType; cardProjectId: string | null; tier: string; reasoning: OracleReasoning;
};

export function readOracleSettings(db: Database, trackerId: string): OracleSettings {
  const row = db.prepare<[string], { bb_project_id: string | null; thread_id: string | null; mode: OracleMode; generation: number; session_type: OracleSessionType; card_project_id: string | null; card_tier: string; card_reasoning: OracleReasoning }>(
    "SELECT bb_project_id, thread_id, mode, generation, session_type, card_project_id, card_tier, card_reasoning FROM oracle_settings WHERE tracker_id=?").get(trackerId);
  return {
    bbProjectId: row?.bb_project_id ?? null, threadId: row?.thread_id ?? null, mode: row?.mode ?? "test", generation: row?.generation ?? 0,
    sessionType: row?.session_type ?? "permanent", cardProjectId: row?.card_project_id ?? null, tier: row?.card_tier ?? "top", reasoning: row?.card_reasoning ?? "high",
  };
}

// One counter per tracker for the owner's and the manager's binding writes: a write whose thread read a later write overtook is dropped.
const bindingWrites = new WeakMap<BbPluginApi, Map<string, number>>();
function writesOf(bb: BbPluginApi) {
  let writes = bindingWrites.get(bb);
  if (!writes) bindingWrites.set(bb, writes = new Map());
  return writes;
}

/** The cards whose questions Oracle holds now: a committed binding or mode change returns them to the owner, and their counts, label and attention follow. */
function write(bb: BbPluginApi, trackerId: string, change: () => void, authorize?: () => void) {
  const db = bb.storage.database();
  const returned = db.transaction(() => {
    authorize?.();
    const live = db.prepare<[string], { task_id: string }>("SELECT DISTINCT task_id FROM oracle_routes WHERE tracker_id=? AND state IN ('pending','assigned')").all(trackerId).map(row => row.task_id);
    change();
    return live;
  })();
  for (const taskId of returned) {
    refreshOracleCard(bb, taskId);
    bb.realtime.publish("tasks:changed", { taskId, projectId: trackerId });
  }
  publishProjectsChanged(bb, trackerId);
}

/**
 * The one writer of the Oracle binding. A null thread clears the binding. `bbProjectId` is what the owner picked; without it (the manager's
 * change) it is read from the thread itself. `authorize` runs inside the write transaction. An owner's write supersedes earlier ones as it
 * arrives; an authorized write does so only once it is committed, so a refused one cannot drop another's write.
 */
export async function writeOracleBinding(bb: BbPluginApi, trackerId: string, { bbProjectId, threadId }: { bbProjectId?: string | null; threadId: string | null }, authorize?: () => void): Promise<void> {
  const writes = writesOf(bb);
  const seen = (writes.get(trackerId) ?? 0) + (authorize ? 0 : 1);
  if (!authorize) writes.set(trackerId, seen);
  let project: string | null = null;
  if (threadId !== null) {
    const thread = await bb.sdk.threads.get({ threadId });
    project = bbProjectId ?? thread?.projectId ?? null;
    if (!thread || thread.id !== threadId || !project || thread.projectId !== project || thread.archivedAt != null || thread.deletedAt != null || thread.status === "stopping" || isSideChatShapedThread(thread)) throw new Error("Oracle thread is unavailable or belongs to another project");
  }
  if ((writes.get(trackerId) ?? 0) !== seen) throw new Error("Oracle selection was superseded by a later change");
  write(bb, trackerId, () => {
    bb.storage.database().prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?) ON CONFLICT(tracker_id) DO UPDATE SET bb_project_id=excluded.bb_project_id, thread_id=excluded.thread_id").run(trackerId, project, threadId);
  }, authorize);
  if (authorize) writes.set(trackerId, seen + 1);
}

export function writeOracleMode(bb: BbPluginApi, trackerId: string, mode: OracleMode, authorize?: () => void): void {
  write(bb, trackerId, () => {
    bb.storage.database().prepare("INSERT INTO oracle_settings(tracker_id, mode) VALUES (?, ?) ON CONFLICT(tracker_id) DO UPDATE SET mode=excluded.mode").run(trackerId, mode);
  }, authorize);
}

const CARD_COLUMNS: Record<OracleCardSetting, string> = { sessionType: "session_type", cardProject: "card_project_id", tier: "card_tier", reasoning: "card_reasoning" };

/** Writes one value of the per-card type, or the type itself. The linked project is refused: title discovery would attach the Oracle to its card. */
export function writeOracleCardSetting(bb: BbPluginApi, trackerId: string, key: OracleCardSetting, value: string | null, authorize?: () => void): void {
  const parsed = ORACLE_CARD_SETTINGS[key].parse(value);
  write(bb, trackerId, () => {
    const db = bb.storage.database();
    if (key === "cardProject" && parsed !== null && parsed === db.prepare<[string], { linked_bb_project_id: string | null }>("SELECT linked_bb_project_id FROM projects WHERE id=?").get(trackerId)?.linked_bb_project_id)
      throw new Error("The Oracle project cannot be the project's linked bb project: its sessions would be attached to the cards");
    db.prepare(`INSERT INTO oracle_settings(tracker_id, ${CARD_COLUMNS[key]}) VALUES (?, ?) ON CONFLICT(tracker_id) DO UPDATE SET ${CARD_COLUMNS[key]}=excluded.${CARD_COLUMNS[key]}`).run(trackerId, parsed);
  }, authorize);
}
