import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { readLinkedProjectManager } from "./work-board";

type Resolution = { projectId: string; strength: string; providerId: string; familyKey: string; modelId: string; device?: string };
type Notice = Resolution & { id: string; previous: string };
const receipt = z.object({ id: z.string(), created: z.boolean() });

export function createFamilyNotices(bb: BbPluginApi, db: ReturnType<BbPluginApi["storage"]["database"]>) {
  db.exec(`CREATE TABLE IF NOT EXISTS gate_family_models (
    project_id TEXT NOT NULL, strength TEXT NOT NULL, provider_id TEXT NOT NULL, family_key TEXT NOT NULL,
    device TEXT NOT NULL, model_id TEXT NOT NULL, PRIMARY KEY (project_id, strength, provider_id, family_key, device)
  );
  CREATE TABLE IF NOT EXISTS gate_family_model_notices (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, strength TEXT NOT NULL, provider_id TEXT NOT NULL, family_key TEXT NOT NULL,
    device TEXT NOT NULL, model_id TEXT NOT NULL, previous TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
  );`);
  type Key = [string, string, string, string, string];
  const get = db.prepare<Key, { model_id: string }>(
    "SELECT model_id FROM gate_family_models WHERE project_id = ? AND strength = ? AND provider_id = ? AND family_key = ? AND device = ?");
  const put = db.prepare(`INSERT INTO gate_family_models VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, strength, provider_id, family_key, device) DO UPDATE SET model_id = excluded.model_id`);
  const enqueue = db.prepare("INSERT INTO gate_family_model_notices VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)");
  const pending = db.prepare<[], Notice>(`SELECT id, project_id AS projectId, strength, provider_id AS providerId,
    family_key AS familyKey, device, model_id AS modelId, previous FROM gate_family_model_notices
    WHERE delivered = 0 ORDER BY rowid LIMIT 8`);
  const mark = db.prepare("UPDATE gate_family_model_notices SET delivered = 1 WHERE id = ?");
  const stop = new AbortController();
  let scanning = false;

  async function drain() {
    if (scanning || stop.signal.aborted) return;
    scanning = true;
    try {
      const managers = new Map<string, ReturnType<typeof readLinkedProjectManager>>();
      for (const row of pending.all()) {
        if (stop.signal.aborted) break;
        try {
          let manager = managers.get(row.projectId);
          if (!manager) {
            manager = readLinkedProjectManager(bb.sdk, row.projectId, stop.signal);
            managers.set(row.projectId, manager);
          }
          const target = await manager;
          if (target.status !== "assigned") continue;
          await bb.sdk.plugins.callRpc({
            pluginId: "agent-hub", method: "notice",
            outputSchema: receipt, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]),
            input: {
              source: "spawn-gate", tickId: row.id, projectId: row.projectId, threadId: target.manager.threadId,
              title: "Spawn Gate selected a new family version",
              markdown: `${row.providerId} / ${row.familyKey} (${row.strength}${row.device ? ` on ${row.device}` : ""}): ${row.previous} → ${row.modelId}.`,
            },
          }).then(result => receipt.parse(result));
          mark.run(row.id);
        } catch { /* Re-resolve the current manager and retry the same notice ID. */ }
      }
    } finally { scanning = false; }
  }

  return {
    note: db.transaction(({ projectId, strength, providerId, familyKey, modelId, device }: Resolution) => {
      const key: Key = [projectId, strength, providerId, familyKey, device ?? ""];
      const previous = get.get(...key)?.model_id;
      if (previous === modelId) return;
      put.run(...key, modelId);
      if (previous) enqueue.run(randomUUID(), ...key, modelId, previous);
    }),
    start() {
      const scan = () => { void drain().catch(() => bb.log.warn("Could not check Spawn Gate model family notices")); };
      const timer = setInterval(scan, 60_000);
      timer.unref();
      bb.onDispose(() => { stop.abort(); clearInterval(timer); });
      scan();
    },
  };
}
