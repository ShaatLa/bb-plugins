import type { TaskThread } from "../../shared/contract.js";

/** What the compact list needs of a linked session. */
export type ListedThread = Pick<TaskThread, "threadId" | "title" | "role" | "historicalLead" | "liveStatus">;

export type SessionEntry<T extends ListedThread> =
  | { type: "thread"; thread: T }
  /** Two or more sessions with exactly the same role and original title, one expandable row. */
  | { type: "group"; id: string; role: string; title: string; members: T[] };

export interface SessionPlan<T extends ListedThread> {
  lead: T | undefined;
  /** Working, starting, failed and role-less sessions, and the groups holding one. */
  priority: SessionEntry<T>[];
  /** Idle and completed sessions: behind the "more" disclosure. */
  hidden: SessionEntry<T>[];
  total: number;
  working: number;
  failed: number;
}

const ATTENTION = new Set(["working", "starting", "failed"]);
export const needsAttention = (thread: ListedThread) => thread.role === null || ATTENTION.has(thread.liveStatus);
export const entryThreads = <T extends ListedThread>(entry: SessionEntry<T>): T[] => (entry.type === "group" ? entry.members : [entry.thread]);
/** The key of a list entry: a session's thread id, or a group's id. */
export const entryId = <T extends ListedThread>(entry: SessionEntry<T>): string => (entry.type === "group" ? entry.id : entry.thread.threadId);

/** The entry that has keyboard focus. `pinned`: it was among the rows shown at once when focus arrived; otherwise it was behind the disclosure or its one-row exception. */
export interface HeldEntry { id: string; pinned: boolean }

/**
 * Splits the linked sessions into the current lead, the rows shown at once and the rows behind the disclosure, each in
 * the original order. The entry that has focus stays in the section it had when focus arrived, whatever its status
 * becomes meanwhile, so the focused control is not rebuilt under the owner.
 */
export function planSessions<T extends ListedThread>(threads: readonly T[], held: HeldEntry | null = null): SessionPlan<T> {
  const lead = threads.find((thread) => thread.role === "lead" && !thread.historicalLead);
  const rest = threads.filter((thread) => thread !== lead);
  // Only an exact match of role and original title makes a group; a role-less session or an empty title never does.
  const groupKey = (thread: T) => (thread.role !== null && thread.title !== "" ? JSON.stringify([thread.role, thread.title]) : null);
  const sizes = new Map<string, number>();
  for (const thread of rest) { const key = groupKey(thread); if (key) sizes.set(key, (sizes.get(key) ?? 0) + 1); }
  const emitted = new Set<string>();
  const priority: SessionEntry<T>[] = [];
  const hidden: SessionEntry<T>[] = [];
  for (const thread of rest) {
    const key = groupKey(thread);
    let entry: SessionEntry<T> = { type: "thread", thread };
    if (key && sizes.get(key)! > 1) {
      if (emitted.has(key)) continue;
      emitted.add(key);
      entry = { type: "group", id: key, role: thread.role!, title: thread.title, members: rest.filter((other) => groupKey(other) === key) };
    }
    const stays = held !== null && entryId(entry) === held.id;
    ((stays ? held.pinned : entryThreads(entry).some(needsAttention)) ? priority : hidden).push(entry);
  }
  return { lead, priority, hidden, total: threads.length, working: threads.filter((thread) => thread.liveStatus === "working").length, failed: threads.filter((thread) => thread.liveStatus === "failed").length };
}

const KEY_SEPARATOR = " · ";
const ROLE_SEPARATORS = [":", " · ", " — ", " - "];

/**
 * Drops a leading `<card key> <role>:` from a title, only when the key is this card's whole key and the role is the
 * row's own assigned role (its key or full label), each matched exactly. Any other title is returned unchanged.
 */
export function shortTitle(title: string, cardKey: string, roleNames: readonly string[]): string {
  if (!cardKey || !title.startsWith(cardKey)) return title;
  let rest = title.slice(cardKey.length);
  if (rest.startsWith(KEY_SEPARATOR)) rest = rest.slice(KEY_SEPARATOR.length);
  else if (/^\s/.test(rest)) rest = rest.trimStart();
  else return title;
  for (const name of roleNames) {
    if (!name || !rest.startsWith(name)) continue;
    const tail = rest.slice(name.length);
    const separator = ROLE_SEPARATORS.find((candidate) => tail.startsWith(candidate));
    const remainder = separator === undefined ? "" : tail.slice(separator.length).trim();
    if (remainder) return remainder;
  }
  return title;
}
