import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { publishProjectsChanged } from "../api";
import { isSideChatShapedThread } from "../shared/side-chat";
import { attentionService } from "./service";
import { activeRotation, MANUAL_CHANGE_REASON, notifyFailure } from "./manager-rotation";
import { successorInstruction } from "./manager-rotation-text";
import { reportRoute } from "../config/report-notifications";
import { resolveRoles } from "../shared/status-roles";
import { livePauseSql } from "../pause/live";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
interface ManagerRow {
  manager: string | null;
  previous: string | null;
  changed_at: string | null;
  revision: number;
}
interface ClaimRow {
  id: string;
  tracker_id: string;
  bb_project_id: string;
  previous_manager: string | null;
  manager: string;
  cause: keyof typeof VACANCIES;
  revision: number;
}

const VACANCIES = {
  none: "No manager was configured.",
  archived: "The previous manager session was archived.",
  deleted: "The previous manager session was deleted.",
  not_found: "The host confirmed that the previous manager session no longer exists.",
  rotation: "The manager role was rotated to a successor.",
} as const;
const parameters = z.strictObject({});
const receipt = z.object({ id: z.string(), created: z.boolean() });
const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

export function readManagerRow(db: Database, trackerId: string): ManagerRow | undefined {
  return db.prepare<[string], ManagerRow>("SELECT manager, previous, changed_at, revision FROM attention_manager WHERE tracker_id=?").get(trackerId);
}

function writeManager(db: Database, trackerId: string, manager: string | null, before: ManagerRow | undefined, at: string, rotation = false): number {
  const revision = (before?.revision ?? 0) + 1;
  db.prepare(`INSERT INTO attention_manager(tracker_id, manager, changed_at, previous, revision) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(tracker_id) DO UPDATE SET manager=excluded.manager, changed_at=excluded.changed_at, previous=excluded.previous, revision=excluded.revision`)
    .run(trackerId, manager, at, before?.manager ?? null, revision);
  if (!rotation && manager !== before?.manager) db.prepare("UPDATE manager_rotations SET state='failed', reason=?, successor=CASE WHEN successor IS ? THEN NULL ELSE successor END, ended_at=?, ended_revision=? WHERE tracker_id=? AND state='active'").run(MANUAL_CHANGE_REASON, manager, at, revision, trackerId);
  // The history delivery reports read: the same manager chosen again keeps its interval.
  if (manager !== before?.manager) {
    db.prepare("UPDATE manager_history SET ended_at=? WHERE tracker_id=? AND ended_at IS NULL").run(at, trackerId);
    if (manager !== null) db.prepare("INSERT INTO manager_history(tracker_id, thread_id, started_at) VALUES (?, ?, ?)").run(trackerId, manager, at);
  }
  return revision;
}

function managerChanged(bb: BbPluginApi, trackerId: string) {
  attentionService(bb).invalidateLookups();
  publishProjectsChanged(bb, trackerId);
}

export function assignManager(bb: BbPluginApi, trackerId: string, manager: string | null, authorize?: () => void) {
  const db = bb.storage.database();
  const rotating = activeRotation(db, trackerId);
  const previous = db.transaction(() => {
    authorize?.();
    const before = readManagerRow(db, trackerId);
    writeManager(db, trackerId, manager, before, new Date().toISOString());
    return before?.manager ?? null;
  })();
  bb.log.info(`attention manager for ${trackerId}: ${previous ?? "none"} → ${manager ?? "none"}`);
  managerChanged(bb, trackerId);
  if (rotating && activeRotation(db, trackerId)?.id !== rotating.id) notifyFailure(bb, rotating.id);
  return { manager };
}

function trackerFor(db: Database, bbProjectId: string): string | undefined {
  const rows = db.prepare<[string], { id: string }>("SELECT id FROM projects WHERE linked_bb_project_id=? LIMIT 2").all(bbProjectId);
  return rows.length === 1 ? rows[0]!.id : undefined;
}

export function currentManagerClaim(db: Database, trackerId: string, row: ManagerRow | undefined): string | null {
  if (!row?.manager) return null;
  return db.prepare<[string, number, string], { id: string }>(`SELECT id FROM attention_manager_claims
    WHERE tracker_id=? AND revision=? AND manager=? AND reverted_at IS NULL`).get(trackerId, row.revision, row.manager)?.id ?? null;
}

export function revertManagerClaim(bb: BbPluginApi, trackerId: string, claimId: string) {
  const db = bb.storage.database();
  const rotating = activeRotation(db, trackerId);
  const manager = db.transaction(() => {
    const before = readManagerRow(db, trackerId);
    if (currentManagerClaim(db, trackerId, before) !== claimId) throw new Error("The manager assignment has changed. Refresh Settings before trying again.");
    const claim = db.prepare<[string], ClaimRow>("SELECT * FROM attention_manager_claims WHERE id=?").get(claimId)!;
    const at = new Date().toISOString();
    const revision = writeManager(db, trackerId, claim.previous_manager, before, at);
    db.prepare("UPDATE attention_manager_claims SET reverted_at=?, revert_revision=? WHERE id=?").run(at, revision, claimId);
    return claim.previous_manager;
  })();
  managerChanged(bb, trackerId);
  if (rotating && activeRotation(db, trackerId)?.id !== rotating.id) notifyFailure(bb, rotating.id);
  return { manager };
}

export function registerManagerClaim(bb: BbPluginApi): void {
  const db = bb.storage.database();
  const service = attentionService(bb);
  const stop = new AbortController();
  let delivering: Promise<void> | undefined;
  async function deliver() {
    const rows = db.prepare<[], ClaimRow>(`SELECT id, tracker_id, bb_project_id, previous_manager, manager, cause, revision
      FROM attention_manager_claims WHERE notice_delivered=0 ORDER BY notice_attempts, claimed_at, id LIMIT 12`).all();
    for (const row of rows) {
      if (stop.signal.aborted) return;
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "agent-hub",
        method: "notice",
        outputSchema: receipt,
        input: {
          source: "work-board",
          tickId: row.id,
          projectId: row.bb_project_id,
          title: "Work Board manager changed",
          markdown: `${VACANCIES[row.cause]}\n\nPrevious manager: ${row.previous_manager ?? "None"}\n\nNew manager: ${row.manager}\n\nUse Work Board Settings → Manager to restore the previous assignment.`,
        },
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]),
      }).catch(() => undefined);
      if (stop.signal.aborted) return;
      db.prepare("UPDATE attention_manager_claims SET notice_delivered=?, notice_attempts=notice_attempts+1 WHERE id=? AND notice_delivered=0")
        .run(result ? 1 : 0, row.id);
    }
  }
  const drain = () => delivering ??= deliver().catch((error: unknown) => {
    if (!stop.signal.aborted) bb.log.warn(`Work Board manager claim notices: ${String(error)}`);
  }).finally(() => { delivering = undefined; });

  bb.background.schedule("manager-claim-notices", "* * * * *", drain);
  bb.onDispose(() => stop.abort());
  void drain();

  bb.agents.registerTool({
    name: "work_board_claim_manager",
    description: "Claim the vacant Work Board manager role for your linked BB project. Call this only when the owner or your brief names you as the project's manager. The slot is vacant when it is unset or the previous manager session is archived or deleted. The owner is notified and can revert the claim in Settings.",
    parameters,
    async execute(input, ctx) {
      if (!parameters.safeParse(input).success) return refuse("This tool takes no arguments.");
      const caller = ctx?.threadId;
      const projectId = ctx?.projectId;
      if (!caller?.startsWith("thr_") || !projectId?.startsWith("proj_")) return refuse("Use this tool from a verified BB project session.");
      if (ctx.signal.aborted || stop.signal.aborted) return refuse("The manager claim was canceled.");
      const tracker = trackerFor(db, projectId);
      if (!tracker) return refuse("Your BB project must be linked to exactly one Work Board tracker.");
      const before = readManagerRow(db, tracker);
      const old = before?.manager ?? null;
      if (old === caller) return refuse("Your session is already the configured manager.");

      // Both host reads must belong to one generation. A newly discovered deletion advances the generation
      // itself, so retry the reads against the same SQLite snapshot, never against a newer manager.
      for (let attempt = 0; attempt < 3; attempt++) {
        const generation = service.lookupGeneration();
        const previous = await service.lookupManager(old);
        const vacancy = previous.status === "unusable" ? previous.cause : null;
        let thread;
        try { thread = await bb.sdk.threads.get({ threadId: caller }); }
        catch { return refuse("Work Board could not verify the calling session."); }
        if (ctx.signal.aborted || stop.signal.aborted) return refuse("The manager claim was canceled.");
        if (generation !== service.lookupGeneration()) continue;
        if (!thread || thread.id !== caller || thread.projectId !== projectId || thread.archivedAt !== null || thread.deletedAt !== null
          || !thread.status || thread.status === "stopping" || isSideChatShapedThread(thread)) {
          return refuse("The calling session is not an eligible session of this BB project.");
        }

        const rotation = activeRotation(db, tracker);
        const eligible = rotation && rotation.manager === old && rotation.expires_at > new Date().toISOString()
          && (rotation.successor === caller || (thread.parentThreadId === old && thread.createdAt >= Date.parse(rotation.started_at)));
        const cause = eligible ? "rotation" : vacancy;
        if (!cause || !Object.hasOwn(VACANCIES, cause)) return refuse(previous.status === "unavailable"
          ? "Work Board could not verify that the manager role is vacant."
          : "The configured manager session still exists.");
        if (eligible) {
          const reserved = db.prepare("UPDATE manager_rotations SET successor=? WHERE id=? AND state='active' AND expires_at>? AND (successor IS NULL OR successor=?)")
            .run(caller, rotation.id, new Date().toISOString(), caller).changes;
          if (!reserved) return refuse("Another successor is claiming the manager role.");
          try { await bb.sdk.threads.update({ threadId: caller, parentThreadId: null }); }
          catch { return refuse("Could not detach the successor; call again."); }
        }
        const claimed = db.transaction(() => {
          const current = readManagerRow(db, tracker);
          if (trackerFor(db, projectId) !== tracker || current?.revision !== before?.revision || current?.manager !== before?.manager) return false;
          const at = new Date().toISOString();
          if (eligible && !db.prepare("SELECT 1 FROM manager_rotations WHERE id=? AND state='active' AND expires_at>? AND successor=?").get(rotation.id, at, caller)) return false;
          const revision = writeManager(db, tracker, caller, current, at, !!eligible);
          if (eligible) db.prepare("UPDATE manager_rotations SET state='done', ended_at=?, ended_revision=? WHERE id=? AND state='active'").run(at, revision, rotation.id);
          db.prepare(`INSERT INTO attention_manager_claims(id, tracker_id, bb_project_id, actor, previous_manager, manager, cause, claimed_at, revision)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), tracker, projectId, caller, old, caller, cause, at, revision);
          return true;
        })();
        if (!claimed) return refuse("The tracker link or manager assignment changed. Check the current settings before claiming again.");
        managerChanged(bb, tracker);
        if (rotation && !eligible && activeRotation(db, tracker)?.id !== rotation.id) notifyFailure(bb, rotation.id);
        void drain();
        if (eligible) {
          const project = db.prepare<[string], { prefix: string; statuses: string | null; workflow_policy: string | null }>("SELECT prefix,statuses,workflow_policy FROM projects WHERE id=?").get(tracker)!;
          const closed = resolveRoles({ statuses: project.statuses ? JSON.parse(project.statuses) : null, workflowPolicy: project.workflow_policy ? JSON.parse(project.workflow_policy) : null }).closed;
          const rows = db.prepare<[string, string], { id: string; number: number; status: string; progress_kind: string | null; progress_updated_by: string | null }>(`SELECT id,number,status,progress_kind,progress_updated_by FROM tasks WHERE project_id=? AND archived_at IS NULL AND pending_report_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM task_pauses x WHERE x.task_id=tasks.id AND x.applied=1 AND x.signal<>'held' AND ${livePauseSql("x")})`).all(tracker, new Date().toISOString());
          const reports = rows.filter(row => {
            if (closed.includes(row.status)) return false;
            const route = row.progress_kind === null ? "manager" : reportRoute(db, tracker, row.progress_kind);
            if (route === "up") return !!db.prepare("SELECT 1 FROM task_threads WHERE task_id=? AND thread_id=? AND role='lead' AND historical_lead=0").get(row.id, row.progress_updated_by);
            return route === "manager" || route === "both";
          }).map(row => `${project.prefix}-${row.number}`);
          return successorInstruction(project.prefix, old!, caller, reports);
        }
        return "Your session is now the Work Board manager. The owner can revert the assignment in Settings.";
      }
      return refuse("The session state changed while it was being verified. Check the current settings before claiming again.");
    },
  });
}
