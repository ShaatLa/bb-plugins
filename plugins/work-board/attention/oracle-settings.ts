import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishProjectsChanged } from "../api";
import { isSideChatShapedThread } from "../shared/side-chat";
import { ORACLE_CARD_SETTINGS, ORACLE_NAMES, type OracleAudience, type OracleCardSetting, type OracleReasoning, type OracleSessionType } from "../shared/oracle";
import { refreshOracleCard } from "../structured/oracle";

export type OracleMode = "test" | "autonomous";
type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type OracleSettings = {
  bbProjectId: string | null; threadId: string | null; mode: OracleMode; generation: number;
  sessionType: OracleSessionType; cardProjectId: string | null; tier: string; reasoning: OracleReasoning;
};

/** Both Oracles live in one row: the UI Oracle's columns carry this prefix. */
const prefixOf = (audience: OracleAudience) => audience === "ui" ? "ui_" : "";

export function readOracleSettings(db: Database, trackerId: string, audience: OracleAudience = "decision"): OracleSettings {
  const p = prefixOf(audience);
  const row = db.prepare<[string], { bb_project_id: string | null; thread_id: string | null; mode: OracleMode; generation: number; session_type: OracleSessionType; card_project_id: string | null; card_tier: string; card_reasoning: OracleReasoning }>(
    `SELECT ${["bb_project_id", "thread_id", "mode", "generation", "session_type", "card_project_id", "card_tier", "card_reasoning"].map(column => `${p}${column} AS ${column}`).join(", ")} FROM oracle_settings WHERE tracker_id=?`).get(trackerId);
  return {
    bbProjectId: row?.bb_project_id ?? null, threadId: row?.thread_id ?? null, mode: row?.mode ?? "test", generation: row?.generation ?? 0,
    sessionType: row?.session_type ?? "permanent", cardProjectId: row?.card_project_id ?? null, tier: row?.card_tier ?? "top", reasoning: row?.card_reasoning ?? "high",
  };
}

export const uiOracleEnabled = (db: Database, trackerId: string): boolean =>
  db.prepare<[string], { ui_enabled: number }>("SELECT ui_enabled FROM oracle_settings WHERE tracker_id=?").get(trackerId)?.ui_enabled === 1;

// One counter per tracker and Oracle for the owner's and the manager's binding writes: a write whose thread read a later write overtook is dropped.
const bindingWrites = new WeakMap<BbPluginApi, Map<string, number>>();
function writesOf(bb: BbPluginApi) {
  let writes = bindingWrites.get(bb);
  if (!writes) bindingWrites.set(bb, writes = new Map());
  return writes;
}

/** The cards whose questions this Oracle holds now: a committed binding or mode change returns them to the owner, and their counts, label and attention follow. */
function write(bb: BbPluginApi, trackerId: string, audience: OracleAudience, change: () => void, authorize?: () => void) {
  const db = bb.storage.database();
  const returned = db.transaction(() => {
    authorize?.();
    const live = db.prepare<[string, string], { task_id: string }>("SELECT DISTINCT task_id FROM oracle_routes WHERE tracker_id=? AND audience=? AND state IN ('pending','assigned')").all(trackerId, audience).map(row => row.task_id);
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
 * The one writer of an Oracle binding. A null thread clears the binding. `bbProjectId` is what the owner picked; without it (the manager's
 * change) it is read from the thread itself. `authorize` runs inside the write transaction. An owner's write supersedes earlier ones as it
 * arrives; an authorized write does so only once it is committed, so a refused one cannot drop another's write.
 */
export async function writeOracleBinding(bb: BbPluginApi, trackerId: string, { bbProjectId, threadId }: { bbProjectId?: string | null; threadId: string | null }, authorize?: () => void, audience: OracleAudience = "decision"): Promise<void> {
  const writes = writesOf(bb);
  const key = `${trackerId}\u0000${audience}`;
  const name = ORACLE_NAMES[audience];
  const seen = (writes.get(key) ?? 0) + (authorize ? 0 : 1);
  if (!authorize) writes.set(key, seen);
  let project: string | null = null;
  if (threadId !== null) {
    const thread = await bb.sdk.threads.get({ threadId });
    project = bbProjectId ?? thread?.projectId ?? null;
    if (!thread || thread.id !== threadId || !project || thread.projectId !== project || thread.archivedAt != null || thread.deletedAt != null || thread.status === "stopping" || isSideChatShapedThread(thread)) throw new Error(`${name} thread is unavailable or belongs to another project`);
  }
  if ((writes.get(key) ?? 0) !== seen) throw new Error(`${name} selection was superseded by a later change`);
  const p = prefixOf(audience);
  write(bb, trackerId, audience, () => {
    const db = bb.storage.database();
    if (threadId !== null && threadId === readOracleSettings(db, trackerId, audience === "ui" ? "decision" : "ui").threadId)
      throw new Error("One session cannot be both the Oracle and the UI Oracle");
    db.prepare(`INSERT INTO oracle_settings(tracker_id, ${p}bb_project_id, ${p}thread_id) VALUES (?, ?, ?) ON CONFLICT(tracker_id) DO UPDATE SET ${p}bb_project_id=excluded.${p}bb_project_id, ${p}thread_id=excluded.${p}thread_id`).run(trackerId, project, threadId);
  }, authorize);
  if (authorize) writes.set(key, seen + 1);
}

export function writeOracleMode(bb: BbPluginApi, trackerId: string, mode: OracleMode, authorize?: () => void, audience: OracleAudience = "decision"): void {
  const column = `${prefixOf(audience)}mode`;
  write(bb, trackerId, audience, () => {
    bb.storage.database().prepare(`INSERT INTO oracle_settings(tracker_id, ${column}) VALUES (?, ?) ON CONFLICT(tracker_id) DO UPDATE SET ${column}=excluded.${column}`).run(trackerId, mode);
  }, authorize);
}

export function writeUiOracleEnabled(bb: BbPluginApi, trackerId: string, enabled: boolean, authorize?: () => void): void {
  write(bb, trackerId, "ui", () => {
    bb.storage.database().prepare("INSERT INTO oracle_settings(tracker_id, ui_enabled) VALUES (?, ?) ON CONFLICT(tracker_id) DO UPDATE SET ui_enabled=excluded.ui_enabled").run(trackerId, enabled ? 1 : 0);
  }, authorize);
}

const CARD_COLUMNS: Record<OracleCardSetting, string> = { sessionType: "session_type", cardProject: "card_project_id", tier: "card_tier", reasoning: "card_reasoning" };

/** Writes one value of the per-card type, or the type itself. The linked project is refused: title discovery would attach the Oracle to its card. */
export function writeOracleCardSetting(bb: BbPluginApi, trackerId: string, key: OracleCardSetting, value: string | null, authorize?: () => void, audience: OracleAudience = "decision"): void {
  const parsed = ORACLE_CARD_SETTINGS[key].parse(value);
  const column = `${prefixOf(audience)}${CARD_COLUMNS[key]}`;
  write(bb, trackerId, audience, () => {
    const db = bb.storage.database();
    if (key === "cardProject" && parsed !== null && parsed === db.prepare<[string], { linked_bb_project_id: string | null }>("SELECT linked_bb_project_id FROM projects WHERE id=?").get(trackerId)?.linked_bb_project_id)
      throw new Error(`The ${ORACLE_NAMES[audience]} project cannot be the project's linked bb project: its sessions would be attached to the cards`);
    db.prepare(`INSERT INTO oracle_settings(tracker_id, ${column}) VALUES (?, ?) ON CONFLICT(tracker_id) DO UPDATE SET ${column}=excluded.${column}`).run(trackerId, parsed);
  }, authorize);
}
