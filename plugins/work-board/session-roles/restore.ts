import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishCommentsChanged, publishTasksChanged, type TasksApiStore } from "../api";
import { readFactsIfLimited } from "../active-limit/admission";
import { publishThreadsChanged } from "../delegate";
import { threadUnavailable } from "../lifecycle/thread-links";
import { liveManager } from "../notices/once";
import { errorMessage } from "../shared/errors";
import { isClosedStatus } from "../shared/workflow-policy";
import { firstReachable, notifyThread, sessionEnvironmentState } from "../steer";
import { isActiveRole, LEAD_ROLE, sessionRoleCatalog } from "./catalog";
import { writeAgentRole } from "./service";

type Liveness = "live" | "gone" | "unknown";

/** Waits before each further try when the host could not confirm the resumed session; bounded, and a restart starts over from the saved record. Tests shorten it. */
export const restoreRetry = { delaysMs: [5_000, 30_000, 120_000] };

type Saved = { role: string; episode: string; link_id: string | null; project_id: string };

/**
 * A session archived while it held a role, and unarchived and attached to the same card again, gets that role back once per archive.
 * The saved record names the archive episode and the first attachment made after it, and stays until the role write or the refusal card line commits
 * in the same transaction that spends it, after every host read: a crash earlier leaves it for `recoverPendingRestores`. A record only ever applies to
 * that attachment while its role is still empty. Every refusal leaves the attachment without a role, says why on the card, and tells the card's current
 * lead (else the project's manager) once, best effort, after the line is committed. Never throws.
 */
export async function restoreSavedRole(bb: BbPluginApi, store: TasksApiStore, taskId: string, threadId: string, attempt = 0): Promise<void> {
  const db = bb.storage.database();
  try {
    const savedOf = () => db.prepare<[string, string], Saved>("SELECT role, episode, link_id, project_id FROM task_role_restorations WHERE task_id = ? AND thread_id = ?").get(taskId, threadId);
    const spend = (episode: string) => db.prepare<[string, string, string]>("DELETE FROM task_role_restorations WHERE task_id = ? AND thread_id = ? AND episode = ?").run(taskId, threadId, episode).changes > 0;
    const saved = savedOf();
    const task = store.tasks.getTask(taskId);
    const link = store.tasks.getTaskThreadByThreadId(taskId, threadId);
    // Not yet tied to an attachment, or the attachment is gone: nothing to do (a detach already dropped the record).
    if (!saved || !task || !link || !saved.link_id) return;
    // The record belongs to an attachment that no longer exists: it must never apply to a later one.
    if (link.id !== saved.link_id) { spend(saved.episode); return; }
    // An explicitly chosen role (or a lead handover) won the race: nothing to restore.
    if (link.role !== null) { spend(saved.episode); return; }
    const role = saved.role;
    /** The record is still this episode, on this very attachment, with its role empty; otherwise another writer decided and the episode is spent. */
    const current = (): "ours" | "stale" => {
      const record = savedOf();
      const now = store.tasks.getTaskThreadByThreadId(taskId, threadId);
      if (!record || record.episode !== saved.episode || !now || now.id !== saved.link_id) return "stale";
      if (now.role !== null) { spend(saved.episode); return "stale"; }
      return "ours";
    };
    const read = async (id: string): Promise<{ state: Liveness; thread?: Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>> }> => {
      try {
        const thread = await bb.sdk.threads.get({ threadId: id });
        return { state: threadUnavailable(thread) ? "gone" : "live", thread };
      } catch (error) {
        return { state: typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "gone" : "unknown" };
      }
    };
    const own = await read(threadId);
    // Not a verified return of an unarchived session: the saved role stays for the archive that decides it, and an unreadable host leaves it to a later try.
    if (own.state === "gone") return;
    if (own.state === "unknown" || !own.thread) {
      const delay = restoreRetry.delaysMs[attempt];
      bb.log.warn(`Could not confirm ${threadId} on ${taskId} is live; its saved role is kept${delay === undefined ? " for the next start" : ` and tried again in ${delay} ms`}`);
      if (delay !== undefined) setTimeout(() => { void restoreSavedRole(bb, store, taskId, threadId, attempt + 1); }, delay).unref?.();
      return;
    }

    // Every host read comes first; what they decide is applied in one transaction below.
    let problem: string | undefined;
    const notLive = new Set<string>();
    let host: Awaited<ReturnType<typeof readFactsIfLimited>> = {};
    if ((await sessionEnvironmentState(bb, threadId, own.thread)).state === "gone")
      problem = "its environment is gone, so the session cannot run; start a fresh session for this role";
    else if (!isActiveRole(sessionRoleCatalog(db, task.projectId), role)) problem = "the role is no longer one of the project's session roles";
    else {
      const holders = () => db.prepare<[string, string, string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id = ? AND role = ? AND thread_id <> ?").all(taskId, role, threadId).map((row) => row.thread_id);
      if (role !== LEAD_ROLE) {
        for (const holder of holders()) {
          const { state } = await read(holder);
          if (state === "live") { problem = `@thread:${holder} already holds it`; break; }
          if (state === "unknown") { problem = `the host could not confirm whether @thread:${holder}, which holds it, is live`; break; }
          notLive.add(holder);
        }
      }
      if (!problem) try { host = await readFactsIfLimited(bb, store, task.projectId); } catch (error) { problem = `the project's work could not be read (${errorMessage(error)})`; }
    }

    const apply = db.transaction((): { kind: "restored" | "stale" } | { kind: "problem"; text: string } => {
      if (current() === "stale") return { kind: "stale" };
      const card = store.tasks.getTask(taskId);
      const project = card && store.tasks.getProject(card.projectId);
      if (!card || !project) return { kind: "problem", text: "the card no longer exists" };
      if (card.projectId !== saved.project_id) return { kind: "problem", text: "the card moved to another project after the role was saved" };
      if (card.archivedAt || isClosedStatus(project, card.status)) return { kind: "problem", text: "the card is closed or archived" };
      if (!isActiveRole(sessionRoleCatalog(db, project.id), role)) return { kind: "problem", text: "the role is no longer one of the project's session roles" };
      if (role === LEAD_ROLE) {
        const lead = db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id = ? AND role = 'lead' AND historical_lead = 0").get(taskId);
        if (lead) return { kind: "problem", text: `@thread:${lead.thread_id} is the card's lead now` };
      } else {
        const taken = db.prepare<[string, string, string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id = ? AND role = ? AND thread_id <> ?").all(taskId, role, threadId).map((row) => row.thread_id).find((holder) => !notLive.has(holder));
        if (taken) return { kind: "problem", text: `@thread:${taken} took it meanwhile` };
      }
      writeAgentRole(db, card, threadId, null, role, { store: store.tasks, actor: "Work Board", path: "role restore", host });
      spend(saved.episode);
      return { kind: "restored" };
    });
    const refuse = db.transaction((text: string): boolean => {
      if (current() === "stale") return false;
      const key = store.tasks.getTask(taskId)?.key ?? task.key;
      store.tasks.createComment({ taskId, threadId, kind: "system", authorName: "Work Board", body: `Role ${role} was not restored to @thread:${threadId} on ${key}: ${text}` });
      spend(saved.episode);
      return true;
    });
    let outcome: Awaited<ReturnType<typeof apply>> | undefined = problem === undefined ? undefined : { kind: "problem", text: problem };
    if (!outcome) try { outcome = apply(); } catch (error) { outcome = { kind: "problem", text: errorMessage(error) }; }
    if (outcome.kind === "stale") return;
    if (outcome.kind === "problem") {
      // The refusal line is the committed evidence; the notice after it is one best-effort try.
      if (!refuse(outcome.text)) return;
      publishCommentsChanged(bb, taskId);
      await noticeRefusal(bb, store, (store.tasks.getTask(taskId) ?? task).key, task.projectId, taskId, threadId, role, outcome.text);
      return;
    }
    publishCommentsChanged(bb, taskId);
    publishThreadsChanged(bb, taskId);
    publishTasksChanged(bb, taskId, task.projectId);
  } catch (error) {
    bb.log.warn(`Could not restore the saved role of ${threadId} on ${taskId}: ${errorMessage(error)}`);
  }
}

/** At startup: every reattachment that was still waiting for its role is resumed; a record spent meanwhile, or tied to an attachment that is gone, is never applied. */
export function recoverPendingRestores(bb: BbPluginApi, store: TasksApiStore): void {
  const rows = bb.storage.database().prepare<[], { task_id: string; thread_id: string }>("SELECT task_id, thread_id FROM task_role_restorations WHERE link_id IS NOT NULL").all();
  for (const row of rows) void restoreSavedRole(bb, store, row.task_id, row.thread_id);
}

/** One notice: the card's current lead when it can be reached (never the session itself), else the project's manager; with neither, the card line is the evidence. */
async function noticeRefusal(bb: BbPluginApi, store: TasksApiStore, key: string, projectId: string, taskId: string, threadId: string, role: string, reason: string): Promise<void> {
  const text = `${key}: @thread:${threadId} came back to this card, but its earlier role ${role} was not restored: ${reason}. It stays without a role; fill it with work_board_set_card_session_role (key ${key}, threadId, role) if it should have one, or the owner can use the card's role picker.`;
  try {
    const db = bb.storage.database();
    const lead = db.prepare<[string, string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id = ? AND role = 'lead' AND historical_lead = 0 AND thread_id <> ?").get(taskId, threadId)?.thread_id;
    let recipient = lead ? await firstReachable(bb, [lead], {}, true, false).catch(() => undefined) : undefined;
    if (!recipient) {
      const manager = await liveManager(bb, db, projectId).catch(() => ({ state: "none" as const }));
      if (manager.state === "live" && manager.threadId !== threadId) recipient = manager.threadId;
    }
    if (recipient) await notifyThread(bb, recipient, text);
  } catch (error) {
    bb.log.warn(`Could not tell about the unrestored role of ${threadId} on ${key}: ${errorMessage(error)}`);
  }
}
