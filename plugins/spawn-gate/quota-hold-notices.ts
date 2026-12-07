import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Three refresh intervals of the Tokenomos room evidence.
export const quotaHoldNoticeAfterMs = 180_000;
type Hold = { attemptId: string; projectId: string; parentThreadId: string };

export function createQuotaHoldNotices(bb: BbPluginApi, db: ReturnType<BbPluginApi["storage"]["database"]>,
  now = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS gate_quota_hold_notices (
    attempt_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT NOT NULL,
    due_at INTEGER, claimed INTEGER NOT NULL DEFAULT 0
  )`);
  const add = db.prepare(`INSERT INTO gate_quota_hold_notices (attempt_id, project_id, parent_id, due_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(attempt_id) DO UPDATE SET due_at = excluded.due_at
    WHERE claimed = 0 AND due_at IS NULL
      AND project_id = excluded.project_id AND parent_id = excluded.parent_id`);
  const clearRow = db.prepare("UPDATE gate_quota_hold_notices SET due_at = NULL WHERE attempt_id = ?");
  const pending = db.prepare<[number], Hold>(`SELECT attempt_id AS attemptId, project_id AS projectId,
    parent_id AS parentThreadId FROM gate_quota_hold_notices
    WHERE due_at <= ? AND claimed = 0 ORDER BY due_at LIMIT 32`);
  const next = db.prepare<[], { due: number | null }>("SELECT MIN(due_at) AS due FROM gate_quota_hold_notices WHERE claimed = 0");
  const claim = db.prepare(`UPDATE gate_quota_hold_notices SET claimed = 1
    WHERE attempt_id = ? AND claimed = 0 AND due_at <= ?`);
  const stop = new AbortController();
  let scanning = false;

  async function drain() {
    if (scanning || stop.signal.aborted) return;
    scanning = true;
    try {
      for (const hold of pending.all(now())) {
        if (stop.signal.aborted) break;
        if (!claim.run(hold.attemptId, now()).changes) continue;
        try {
          await bb.sdk.threads.send({
            threadId: hold.parentThreadId, originPluginId: bb.pluginId, mode: "queue-if-active",
            input: [{ type: "text", mentions: [],
              text: "[bb message from plugin:spawn-gate]\n\nSpawn Gate could not verify quota room or a free local-model slot within three minutes. The same staffing attempt remains held before admission." }],
          });
        } catch {
          // A lost response may have queued the message. Keep the claim to prevent a duplicate.
        }
      }
    } finally { scanning = false; }
  }

  let live = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (!live || scanning || stop.signal.aborted) return;
    clearTimeout(timer);
    const due = next.get()?.due;
    if (due == null) return;
    timer = setTimeout(() => {
      void drain().catch(() => bb.log.warn("Could not check Spawn Gate quota hold notices")).finally(schedule);
    }, Math.min(2_147_483_647, Math.max(0, due - now())));
    timer.unref();
  }

  return {
    note({ attemptId, projectId, parentThreadId }: Hold) {
      add.run(attemptId, projectId, parentThreadId, now() + quotaHoldNoticeAfterMs);
      schedule();
    },
    clear(attemptId: string) { clearRow.run(attemptId); schedule(); },
    drain,
    start() {
      live = true;
      bb.onDispose(() => { stop.abort(); clearTimeout(timer); });
      schedule();
    },
  };
}
