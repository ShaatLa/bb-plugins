import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishProjectsChanged } from "../api";
import { verifyDelivery } from "../queue/delivery-hold";
import { resolveGatePolicy } from "../schedule/policy";
import { notifyThread, notifyThreadSeparate } from "../steer";
import { rotationInstruction } from "./manager-rotation-text";
import { attentionService } from "./service";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
export interface RotationRow { id: string; tracker_id: string; manager: string; successor: string | null; state: "active" | "done" | "failed"; reason: string | null; started_at: string; expires_at: string; ended_at: string | null; ended_revision: number | null; dismissed_at: string | null }
export const MANUAL_CHANGE_REASON = "The manager was changed manually.";
export const activeRotation = (db: Database, tracker: string) => db.prepare<[string], RotationRow>("SELECT * FROM manager_rotations WHERE tracker_id=? AND state='active'").get(tracker);
const now = () => new Date().toISOString();
const marker = (id: string) => `<!-- work-board-rotation:${id} -->`;

export function rotationStatus(db: Database, tracker: string, revision: number) {
  const active = activeRotation(db, tracker);
  if (active) return { state: "active" as const };
  const failed = db.prepare<[string, number, string], RotationRow>("SELECT * FROM manager_rotations WHERE tracker_id=? AND state='failed' AND ended_revision=? AND ended_at>=? AND dismissed_at IS NULL ORDER BY ended_at DESC LIMIT 1")
    .get(tracker, revision, new Date(Date.now() - 86_400_000).toISOString());
  if (!failed) return null;
  if (failed.reason === MANUAL_CHANGE_REASON && !failed.successor) return null;
  return { state: "failed" as const, reason: failed.reason!, successor: failed.successor };
}

export function dismissRotationFailure(bb: BbPluginApi, tracker: string): { ok: true } {
  const db = bb.storage.database();
  const changed = db.prepare("UPDATE manager_rotations SET dismissed_at=? WHERE tracker_id=? AND state='failed' AND dismissed_at IS NULL")
    .run(now(), tracker).changes;
  if (changed) publishProjectsChanged(bb, tracker);
  return { ok: true };
}

/** Close synchronously; host operations are detached from the scheduler and from the write transaction. */
export function failRotation(bb: BbPluginApi, row: RotationRow, reason: string): void {
  const db = bb.storage.database();
  const changed = db.prepare("UPDATE manager_rotations SET state='failed', reason=?, ended_at=?, ended_revision=(SELECT revision FROM attention_manager WHERE tracker_id=?) WHERE id=? AND state='active'")
    .run(reason, now(), row.tracker_id, row.id).changes;
  if (!changed) return;
  publishProjectsChanged(bb, row.tracker_id);
  notifyFailure(bb, row.id);
}

export function notifyFailure(bb: BbPluginApi, id: string): void {
  void (async () => {
    const db = bb.storage.database();
    const row = db.prepare<[string], RotationRow>("SELECT * FROM manager_rotations WHERE id=? AND state='failed'").get(id);
    if (!row) return;
    let candidates: Thread[] = [];
    let candidatesRead = false;
    try { candidates = await candidateThreads(bb, row); candidatesRead = true; } catch { /* a host read is best effort */ }
    const manager = db.prepare<[string], { manager: string | null }>("SELECT manager FROM attention_manager WHERE tracker_id=?").get(row.tracker_id)?.manager ?? null;
    const successor = candidates.find(t => t.id !== manager && t.archivedAt == null && t.deletedAt == null)?.id ?? null;
    if (candidatesRead) db.prepare("UPDATE manager_rotations SET successor=? WHERE id=? AND state='failed'").run(successor, id);
    publishProjectsChanged(bb, row.tracker_id);
    await notifyThread(bb, row.manager, `Manager rotation is off. Current manager: ${manager ?? "none"}. Reason: ${row.reason}${successor ? ` Successor left open: ${successor}.` : ""} Do not start a successor.`);
  })().catch(error => bb.log.warn(`Manager rotation failure notice: ${String(error)}`));
}

async function candidateThreads(bb: BbPluginApi, row: RotationRow): Promise<Thread[]> {
  const db = bb.storage.database();
  const result: Thread[] = [];
  for (const archived of [false, true]) {
    for (let offset = 0; ; offset += 100) {
      const page = await bb.sdk.threads.list({ parentThreadId: row.manager, archived, includeHidden: true, limit: 100, offset, signal: AbortSignal.timeout(10_000) });
      result.push(...page.filter(thread => thread.createdAt >= Date.parse(row.started_at) && !db.prepare("SELECT 1 FROM task_threads WHERE thread_id=?").get(thread.id)));
      if (page.length < 100) break;
    }
  }
  if (row.successor && !result.some(t => t.id === row.successor)) {
    const thread = await bb.sdk.threads.get({ threadId: row.successor, signal: AbortSignal.timeout(10_000) });
    if (thread) result.push(thread as unknown as Thread);
  }
  return result;
}

export async function startRotation(bb: BbPluginApi, tracker: string): Promise<{ ok: true }> {
  const db = bb.storage.database();
  const project = db.prepare<[string], { linked_bb_project_id: string | null; prefix: string }>("SELECT linked_bb_project_id, prefix FROM projects WHERE id=?").get(tracker);
  if (!project?.linked_bb_project_id) throw new Error("Link this tracker to a BB project first.");
  const manager = db.prepare<[string], { manager: string | null; revision: number }>("SELECT manager, revision FROM attention_manager WHERE tracker_id=?").get(tracker);
  if (!manager?.manager || (await attentionService(bb).lookupManager(manager.manager)).status !== "usable") throw new Error("A usable manager is required.");
  const policy = await resolveGatePolicy(bb, project.linked_bb_project_id);
  const thread = await bb.sdk.threads.get({ threadId: manager.manager, signal: AbortSignal.timeout(10_000) });
  if (!thread?.environmentId) throw new Error("The manager's environment is unavailable.");
  const id = randomUUID(), at = now();
  db.transaction(() => {
    const current = db.prepare<[string], { manager: string | null; revision: number }>("SELECT manager, revision FROM attention_manager WHERE tracker_id=?").get(tracker);
    if (current?.manager !== manager.manager || current.revision !== manager.revision) throw new Error("The manager changed; try again.");
    if (activeRotation(db, tracker)) throw new Error("A manager rotation is already active.");
    db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run(id, tracker, manager.manager, at, new Date(Date.parse(at) + 3 * 60 * 60 * 1000).toISOString());
  })();
  publishProjectsChanged(bb, tracker);
  const row = activeRotation(db, tracker)!;
  try {
    await notifyThreadSeparate(bb, manager.manager, `${marker(id)}\n\n${rotationInstruction({ project: project.linked_bb_project_id, tracker: project.prefix, manager: manager.manager, environment: thread.environmentId, provider: thread.providerId, method: policy.method })}`, () => activeRotation(db, tracker)?.id === id);
  } catch (error) { failRotation(bb, row, `Instruction not delivered: ${String(error)}`); throw error; }
  return { ok: true };
}

export function registerManagerRotation(bb: BbPluginApi): void {
  const db = bb.storage.database();
  let checking = false;
  const tick = () => {
    for (const row of db.prepare<[string], RotationRow>("SELECT * FROM manager_rotations WHERE state='active' AND expires_at<=?").all(now())) failRotation(bb, row, "The rotation timed out.");
    if (checking) return;
    checking = true;
    void (async () => {
      for (const row of db.prepare<[], RotationRow>("SELECT * FROM manager_rotations WHERE state='active'").all()) {
        try {
          const proof = await verifyDelivery(bb, { thread_id: row.manager, marker: marker(row.id), request_id: null, turn_id: null, queued_message_id: null });
          if (proof.kind === "pending") continue;
          if (proof.how === "unavailable") { failRotation(bb, row, "The manager session was archived or deleted."); continue; }
          if (proof.how === "rejected") { failRotation(bb, row, "The instruction was rejected."); continue; }
          const candidates = await candidateThreads(bb, row);
          if (!candidates.length) {
            let reply = "";
            try { reply = (await bb.sdk.threads.output({ threadId: row.manager, signal: AbortSignal.timeout(10_000) })).output?.slice(0, 300) ?? ""; } catch { /* no reply available */ }
            failRotation(bb, row, `No successor was started${reply ? `: ${reply}` : "."}`);
          } else {
            const terminal = await Promise.all(candidates.map(async t => {
              if (t.archivedAt != null || t.deletedAt != null || t.status === "error") return true;
              if (t.status !== "idle" || t.queuedWork !== "none") return false;
              const events = await bb.sdk.threads.events.list({ threadId: t.id, types: ["turn/completed"], order: "desc", limit: "1", signal: AbortSignal.timeout(10_000) });
              return events.length > 0;
            }));
            if (terminal.every(Boolean)) failRotation(bb, row, "The successor stopped before taking the role.");
          }
        } catch (error) { bb.log.warn(`Manager rotation check: ${String(error)}`); }
      }
    })().finally(() => { checking = false; });
  };
  bb.background.schedule("manager-rotation", "* * * * *", tick);
  tick();
}
