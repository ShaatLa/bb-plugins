import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { readLinkedProjectManager } from "./work-board";

export type UnavailableOwner = "archived" | "deleted" | "in a different project";
type Notice = { id: string; projectId: string; plugin: string; ownerThreadId: string; reason: UnavailableOwner };
const noticeResult = z.object({ id: z.string(), created: z.boolean() });
const retryMs = 60_000;

export function createBuilderOwnerNotices(
  bb: BbPluginApi,
  db: ReturnType<BbPluginApi["storage"]["database"]>,
  currentOwner: (projectId: string, plugin: string) => string | undefined,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS gate_builder_owner_notices (
    id TEXT NOT NULL, projectId TEXT NOT NULL, plugin TEXT NOT NULL, ownerThreadId TEXT NOT NULL,
    reason TEXT NOT NULL, nextAt INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
    PRIMARY KEY (projectId, plugin, ownerThreadId)
  );`);
  const enqueueRow = db.prepare(`INSERT OR IGNORE INTO gate_builder_owner_notices
    (id, projectId, plugin, ownerThreadId, reason, nextAt) VALUES (?, ?, ?, ?, ?, ?)`);
  const pending = db.prepare<[number], Notice>(`SELECT id, projectId, plugin, ownerThreadId, reason
    FROM gate_builder_owner_notices WHERE state = 'pending' AND nextAt <= ?
    ORDER BY nextAt, rowid LIMIT 8`);
  const defer = db.prepare("UPDATE gate_builder_owner_notices SET nextAt = ? WHERE id = ? AND state = 'pending'");
  const claim = db.prepare("UPDATE gate_builder_owner_notices SET state = 'uncertain' WHERE id = ? AND state = 'pending'");
  const delivered = db.prepare("UPDATE gate_builder_owner_notices SET state = 'delivered' WHERE id = ?");
  const remove = db.prepare("DELETE FROM gate_builder_owner_notices WHERE id = ?");
  const forget = db.prepare("DELETE FROM gate_builder_owner_notices WHERE projectId = ? AND plugin = ? AND ownerThreadId = ?");
  const stop = new AbortController();
  let scanning = false;

  async function drain() {
    if (scanning || stop.signal.aborted) return;
    scanning = true;
    try {
      for (const item of pending.all(Date.now())) {
        if (stop.signal.aborted) break;
        // Move transient failures behind other pending rows, including after reload.
        defer.run(Date.now() + retryMs, item.id);
        try {
          if (currentOwner(item.projectId, item.plugin) !== item.ownerThreadId) {
            remove.run(item.id);
            continue;
          }
          const { target } = await readLinkedProjectManager(bb.sdk, item.projectId, stop.signal, "builder");
          const deadline = AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]);
          const peers = await bb.sdk.plugins.list({ signal: deadline });
          if (!peers.plugins.some(peer => peer.id === "agent-hub" && peer.enabled)) continue;
          if (currentOwner(item.projectId, item.plugin) !== item.ownerThreadId) {
            remove.run(item.id);
            continue;
          }
          deadline.throwIfAborted();
          // A lost response could already have created a notice. A claimed row is
          // retained and never sent again, even if the manager later changes.
          if (!claim.run(item.id).changes) continue;
          await bb.sdk.plugins.callRpc({
            pluginId: "agent-hub", method: "notice", outputSchema: noticeResult, signal: deadline,
            input: {
              source: "spawn-gate", tickId: item.id, projectId: item.projectId, threadId: target.id,
              title: "Spawn Gate builder owner unavailable",
              markdown: `${item.plugin}: @thread:${item.ownerThreadId} is ${item.reason}. Use spawn_gate_owner to update the owner registration.`,
            },
          }).then(value => noticeResult.parse(value));
          delivered.run(item.id);
        } catch { /* Pending rows retry. Claimed rows retain the ambiguous send. */ }
      }
    } finally { scanning = false; }
  }

  return {
    note(projectId: string, plugin: string, owner: string, reason: UnavailableOwner) {
      enqueueRow.run(randomUUID(), projectId, plugin, owner, reason, Date.now());
    },
    clear(projectId: string, plugin: string, owner: string) { forget.run(projectId, plugin, owner); },
    drain,
    start() {
      const scan = () => { void drain().catch(() => bb.log.warn("Could not check Spawn Gate builder owner notices")); };
      const timer = setInterval(scan, retryMs);
      timer.unref();
      bb.onDispose(() => { stop.abort(); clearInterval(timer); });
      scan();
    },
  };
}

export type BuilderOwnerNotices = Pick<ReturnType<typeof createBuilderOwnerNotices>, "note" | "clear">;
