import type { BbPluginApi } from "@get-bb/plugin-sdk";

/**
 * A card that closes, is archived or moves stops waiting for its commit in the same write, so reopening or returning it between two
 * passes revives neither the watch nor its notices. An expired watch still owes its notices, so it is stopped by these too.
 */
export function stopCommitWatch(db: ReturnType<BbPluginApi["storage"]["database"]>, taskId: string, reason: "closed" | "archived" | "moved"): void {
  db.prepare("UPDATE commit_deliveries SET state='canceled', next_at=NULL WHERE state='pending' AND watch_id IN (SELECT id FROM commit_watches WHERE task_id=? AND (stopped IS NULL OR stopped='expired'))").run(taskId);
  db.prepare("UPDATE commit_watches SET stopped=? WHERE task_id=? AND (stopped IS NULL OR stopped='expired')").run(reason, taskId);
}
