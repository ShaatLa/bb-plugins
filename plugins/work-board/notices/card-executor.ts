import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { executorHolderRoles } from "../config/executor-holder-roles";
import type { LinkOrigin, TaskThreadLiveStatus } from "../db/types";
import { threadUnavailable } from "../lifecycle/thread-links";
import { stepThreads } from "../pipeline/state";
import { lanePosition, rowOf, START_QUEUE } from "../queue/store";
import { deliveredTexts } from "../shared/delivered-texts";
import { cardTitleRole, REVIEW_ROLES, reviewRoleOf } from "../shared/thread-role";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type Link = {
  thread_id: string;
  id: string;
  updated_at: string;
  title: string;
  live_status: TaskThreadLiveStatus;
  link_origin: LinkOrigin | null;
  created_for_task: number;
  historical_lead: number;
};

type Resolution =
  | { kind: "executor"; thread: Thread; canRemind: boolean; current: () => boolean }
  | { kind: "none"; current: () => boolean }
  | { kind: "unknown" };

const LOOKUP_MS = 750;
const MAX_ANCESTORS = 24;
const missingAncestor = Symbol("missing ancestor");
const delegated = (link: Link) =>
  link.created_for_task === 1 || link.link_origin === "delegate_existing" || link.link_origin === "scheduled_existing";

function assignment(db: Database, taskId: string) {
  const card = db.prepare<[string], { key: string; project_id: string }>(
    "SELECT p.prefix || '-' || t.number AS key, t.project_id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?",
  ).get(taskId);
  const links = db.prepare<[string], Link>(
    "SELECT thread_id,id,updated_at,title,live_status,link_origin,created_for_task,historical_lead FROM task_threads WHERE task_id=? ORDER BY thread_id",
  ).all(taskId);
  const priorHolders = db.prepare<[string], { thread_id: string }>(
    "SELECT DISTINCT thread_id FROM comments WHERE task_id=? AND kind='system' AND thread_id IS NOT NULL AND body LIKE 'Thread attached:%' ORDER BY thread_id",
  ).all(taskId).map(row => row.thread_id);
  const reviewers = db.prepare<[string], { reviewer_thread: string }>(
    "SELECT DISTINCT reviewer_thread FROM task_plan_reviews WHERE task_id=? AND reviewer_thread IS NOT NULL ORDER BY reviewer_thread",
  ).all(taskId).map(row => row.reviewer_thread);
  const launch = db.prepare<[string], { thread_id: string }>(
    "SELECT thread_id FROM scheduled_starts WHERE task_id=? AND state='launched' AND thread_id IS NOT NULL AND step IS NULL ORDER BY id DESC LIMIT 1",
  ).get(taskId)?.thread_id;
  // A planning pipeline session prepares the card; it never counts as its executor.
  const steps = stepThreads(db, taskId);
  const queue = rowOf(db, taskId);
  const queued = queue && queue.thread_id !== START_QUEUE && lanePosition(db, queue) === 1 ? queue.thread_id : undefined;
  const roles = card ? executorHolderRoles(db, card.project_id) : [];
  return { card, links, priorHolders, reviewers, launch, queued, roles, steps };
}

export const reviewLabels = new Set<string>([...REVIEW_ROLES, "reader", "reviewer"]);

function reviewTitle(title: string | null | undefined, key: string): boolean {
  const role = cardTitleRole(title, key);
  return !!reviewRoleOf(title, key) || (role !== null && reviewLabels.has(role));
}

export async function initialBriefRole(bb: BbPluginApi, threadId: string, key: string, signal: AbortSignal): Promise<string | null> {
  const [firstRequest] = await bb.sdk.threads.events.list({
    threadId, types: ["client/turn/requested"], order: "asc", limit: "1", signal,
  });
  if (!firstRequest) return null;
  const line = deliveredTexts(firstRequest.data)[0]?.split(/\r?\n/, 1)[0] ?? "";
  const card = /(?:^|\s)card=([a-z][a-z0-9]*-[1-9][0-9]*)(?=\s|$)/i.exec(line)?.[1];
  if (card?.toUpperCase() !== key.toUpperCase()) return null;
  return /(?:^|\s)role=([a-z][a-z0-9-]*)(?=\s|$)/i.exec(line)?.[1]?.toLowerCase() ?? null;
}

export function isLiveExecutorThread(thread: Thread): boolean {
  return !threadUnavailable(thread) && thread.status !== "error" && thread.status !== "stopping";
}

/** Choose one attached, working-role destination. A same-card descendant never becomes the destination. */
export async function resolveCardExecutor(bb: BbPluginApi, taskId: string, { liveOnly = false } = {}): Promise<Resolution> {
  const db = bb.storage.database();
  const snapshot = assignment(db, taskId);
  const serialized = JSON.stringify(snapshot);
  const current = () => JSON.stringify(assignment(db, taskId)) === serialized;
  if (!snapshot.card || !snapshot.links.length) return { kind: "none", current };
  const { key } = snapshot.card;
  const known = new Set([...snapshot.links.map(link => link.thread_id), ...snapshot.priorHolders]);
  const reviewers = new Set(snapshot.reviewers);
  const steps = new Set(snapshot.steps);
  const signal = AbortSignal.timeout(LOOKUP_MS);
  const reads = new Map<string, Promise<Thread | null>>();
  function read(threadId: string): Promise<Thread | null> {
    let pending = reads.get(threadId);
    if (!pending) {
      pending = bb.sdk.threads.get({ threadId, signal }).catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") return null;
        throw error;
      });
      reads.set(threadId, pending);
    }
    return pending;
  }
  async function sameCardAncestor(thread: Thread): Promise<string | typeof missingAncestor | null> {
    const visited = new Set([thread.id]);
    let parent = thread.parentThreadId;
    while (parent) {
      if (visited.has(parent) || visited.size > MAX_ANCESTORS) throw new Error("Incomplete card ancestry");
      if (known.has(parent)) return parent;
      visited.add(parent);
      const ancestor = await read(parent);
      // Only explicit work evidence can qualify a link whose ancestry is no longer provable.
      if (!ancestor) return missingAncestor;
      parent = ancestor.parentThreadId;
    }
    return null;
  }

  try {
    const members = await Promise.all(snapshot.links.map(async link => {
      if (link.link_origin === "parent") return { link, thread: null, ancestor: null };
      const thread = await read(link.thread_id);
      const available = thread && (liveOnly ? isLiveExecutorThread(thread) : !threadUnavailable(thread));
      const ancestor = available ? await sameCardAncestor(thread) : null;
      return { link, thread, ancestor };
    }));
    if (!current()) return { kind: "unknown" };
    const ancestors = new Set(members.flatMap(member => typeof member.ancestor === "string" ? [member.ancestor] : []));
    const roots = members.filter(({ link, ancestor, thread }) =>
      link.link_origin !== "parent" && !link.historical_lead && typeof ancestor !== "string" && !reviewers.has(link.thread_id) && !steps.has(link.thread_id) &&
      (!liveOnly || (thread && isLiveExecutorThread(thread))));
    const workRoots = roots.filter(({ link, thread }) =>
      !reviewTitle(thread?.title ?? link.title, key) && !reviewTitle(link.title, key));
    const assigned = workRoots.filter(({ link }) =>
      delegated(link) || snapshot.launch === link.thread_id || snapshot.queued === link.thread_id);
    const established = workRoots.filter(({ link }) => link.link_origin === "manual" || ancestors.has(link.thread_id));
    let choices = assigned.length ? assigned : established;
    if (!choices.length && snapshot.roles.length) {
      const candidates = roots.filter(({ link, thread, ancestor }) =>
        ancestor === null && link.link_origin === "discovery" && thread && !threadUnavailable(thread));
      const matches = await Promise.all(candidates.map(async member => {
        const { link, thread } = member;
        const briefRole = await initialBriefRole(bb, link.thread_id, key, signal);
        const role = briefRole ?? cardTitleRole(thread?.title ?? link.title, key);
        if (!role || reviewLabels.has(role) || !snapshot.roles.includes(role)) return null;
        return member;
      }));
      if (!current()) return { kind: "unknown" };
      choices = matches.filter(member => member !== null);
    }
    if (choices.length !== 1) return liveOnly && choices.length > 1 ? { kind: "unknown" } : { kind: "none", current };
    const { link, thread } = choices[0]!;
    if (!thread || threadUnavailable(thread)) return { kind: "none", current };
    const canRemind = thread.status !== "stopping" && thread.status !== "error" &&
      link.live_status !== "completed" && link.live_status !== "failed";
    return { kind: "executor", thread, canRemind, current };
  } catch {
    return { kind: "unknown" };
  }
}
