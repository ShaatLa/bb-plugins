import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BackgroundView } from "../activity";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * Process-local memory of the background episodes that kept a card's slot, keyed by the applied auto-pause row. It exists for one thing: after an attributed row is confirmed ended, the card keeps
 * that one slot for the existing turn-mark grace window, so the executor's report that follows is admitted into the slot the episode held. It is never a new slot, never rebuilt after a restart,
 * and a competing reservation sees the card as holding it for as long as the window lasts.
 */
export const HANDOFF_GRACE_MS = 60_000;
const MAX_EPISODES = 1024;

interface Episode {
  projectId: string;
  taskId: string;
  /** The session that runs the command (the origin of the report that follows its end). */
  threadId: string;
  /** The exact link row the episode was admitted under: any change to it (a role, a status, a detach) ends the episode. */
  link: string;
  /** `kind:id:origin turn` of the typed rows that qualified for this card, with the source item each one was listed under. After the end they remain only as the identity of the episode. */
  rows: string[];
  items: Record<string, string>;
  endedAt: number | null;
}
const memory = new WeakMap<object, Map<string, Episode>>();
const episodes = (db: Database) => {
  let entries = memory.get(db);
  if (!entries) memory.set(db, entries = new Map());
  return entries;
};

/** A row is its kind, its stable id and the turn it began in: a reused id with another origin is another row. */
const rowKey = (row: { kind: string; id: string; turnId: string }) => `${row.kind}:${row.id}:${row.turnId}`;

export interface EpisodeInput { pauseId: string; projectId: string; taskId: string; threadId: string; link: string; view: BackgroundView | undefined }
export interface EpisodeReading {
  /** The episode keeps the card's slot now: an attributed row is active, or one just ended and its handoff window is open. */
  held: boolean;
  /** The exact episode that was seen, for the occupancy computation to confirm again against the memory. */
  token: string | null;
  /** Nothing proves the card's background work and something might: an unreadable timeline, or an active row whose origin turn could not be attributed. */
  unresolved: boolean;
}

const fresh = (episode: Episode, nowMs: number) => episode.endedAt === null || nowMs - episode.endedAt < HANDOFF_GRACE_MS;
const tokenOf = (pauseId: string, episode: Episode) => JSON.stringify([pauseId, episode.link, episode.rows, episode.endedAt]);

/**
 * Reads one episode against the host's current typed rows and updates the memory. A new row binds only when its origin turn was positively on this very card. An admitted row keeps its
 * binding (a positive claim already observed for its exact origin is carried, even when a newer turn has since replaced the thread's single claim) until qualifying contradictory evidence for that origin
 * (a claim for another card, or a stop, written for that very turn), its valid end, or an invalidated link. An unreadable timeline or focus is unavailable proof and leaves it standing. A row that
 * is not listed ends the episode only on exact terminal evidence for it or when the returned window covers the whole thread; a bounded omission keeps the prior hold.
 */
export function observeEpisode(db: Database, input: EpisodeInput, nowMs = Date.now()): EpisodeReading {
  const entries = episodes(db);
  let known = entries.get(input.pauseId);
  if (known && (known.link !== input.link || known.taskId !== input.taskId || known.threadId !== input.threadId)) { entries.delete(input.pauseId); known = undefined; }
  const view = input.view;
  const result = (held: boolean, unresolved: boolean): EpisodeReading => {
    const current = entries.get(input.pauseId);
    return { held: held && Boolean(current), token: held && current ? tokenOf(input.pauseId, current) : null, unresolved };
  };
  if (!view || !view.readable) {
    // An unreadable timeline never releases what was admitted, and proves nothing for what was not.
    const held = Boolean(known && fresh(known, nowMs));
    return result(held, !held);
  }
  const supports = (row: BackgroundView["rows"][number]) => !row.stopped && row.focus === input.taskId;
  const contradicts = (row: BackgroundView["rows"][number]) => row.stopped || (row.explicit && row.focus !== input.taskId && row.focus !== "unknown");
  const bound = view.rows.filter(supports);
  // A window that does not cover the thread cannot show that an unlisted row is absent: a card with no admitted hold may still have an active row beyond the bound, so its attribution is incomplete.
  const unattributed = view.rows.some((row) => row.focus === "unknown") || !view.complete;
  const active = new Map(view.rows.map((row) => [rowKey(row), row] as const));
  const remember = (rows: BackgroundView["rows"]) => {
    if (!entries.has(input.pauseId)) while (entries.size >= MAX_EPISODES) entries.delete(entries.keys().next().value!);
    entries.set(input.pauseId, { projectId: input.projectId, taskId: input.taskId, threadId: input.threadId, link: input.link, rows: rows.map(rowKey), items: Object.fromEntries(rows.map((row) => [rowKey(row), row.itemId])), endedAt: null });
  };
  if (!known || known.endedAt === null) {
    if (known) {
      const present = known.rows.map((key) => active.get(key)).filter((row): row is NonNullable<typeof row> => row !== undefined);
      // An admitted row keeps standing unless this exact origin is now contradicted.
      const standing = present.filter((row) => !contradicts(row));
      if (bound.length || standing.length) { remember([...new Map([...bound, ...standing].map((row) => [rowKey(row), row] as const)).values()]); return result(true, false); }
      if (present.length) { entries.delete(input.pauseId); return result(false, unattributed); }
      // Not listed: exact terminal evidence for every admitted row, or a window that covers the thread, is an end. A bounded omission keeps the hold.
      const items = known.rows.map((key) => known!.items[key]);
      if (view.complete || items.every((item) => item !== undefined && view.terminal.has(item))) known.endedAt = nowMs;
      else return result(true, false);
    } else {
      if (bound.length) { remember(bound); return result(true, false); }
      return result(false, unattributed);
    }
  } else if (bound.length) {
    // A new row that qualifies on its own starts a fresh episode.
    remember(bound);
    return result(true, false);
  }
  // Ended: a row that is not part of the episode is new evidence and releases the old handoff; so does the deadline.
  if ([...active.keys()].some((key) => !known!.rows.includes(key))) { entries.delete(input.pauseId); return result(false, unattributed); }
  if (!fresh(known!, nowMs)) { entries.delete(input.pauseId); return result(false, unattributed); }
  return result(true, false);
}

/** What the memory alone says, for a caller that read no host facts: the episode last observed as bound or inside its handoff window. */
export function episodeHeld(db: Database, pauseId: string, nowMs = Date.now()): boolean {
  const episode = episodes(db).get(pauseId);
  return Boolean(episode && fresh(episode, nowMs));
}

/** The exact episode and its deadline, read again at the moment occupancy is computed: a sample taken inside the grace window cannot outlive it, nor an episode a later observation retired. */
export function episodeToken(db: Database, pauseId: string, nowMs = Date.now()): string | null {
  const episode = episodes(db).get(pauseId);
  return episode && fresh(episode, nowMs) ? tokenOf(pauseId, episode) : null;
}

/** The report's turn was admitted and its durable claim is committed: the handoff of exactly the episodes whose origin session sent it is spent. Call only after that transaction committed. */
export function consumeHandoff(db: Database, taskId: string, reporters: readonly string[]): void {
  const entries = episodes(db);
  for (const [id, episode] of entries) if (episode.taskId === taskId && episode.endedAt !== null && reporters.includes(episode.threadId)) entries.delete(id);
}

/**
 * The pause-signal sweep saw the command gone and is ending the background pause: the admitted episode ends with it and its handoff window opens, so the exact handoff survives the pause row.
 * Nothing opens for an episode that was never admitted.
 */
export function beginHandoff(db: Database, pauseId: string, nowMs = Date.now()): void {
  const episode = episodes(db).get(pauseId);
  if (episode && episode.endedAt === null) episode.endedAt = nowMs;
}

/** The handoffs whose window is open now: the card, the session that ran the command (the report's origin) and the link row the episode was admitted under. */
export function openHandoffs(db: Database, nowMs = Date.now()): { pauseId: string; taskId: string; threadId: string; link: string }[] {
  return [...episodes(db).entries()].filter(([, episode]) => episode.endedAt !== null && nowMs - episode.endedAt < HANDOFF_GRACE_MS).map(([pauseId, episode]) => ({ pauseId, taskId: episode.taskId, threadId: episode.threadId, link: episode.link }));
}

/** The cards whose handoff window is open now (diagnostics and tests). */
export const handoffTaskIds = (db: Database, nowMs = Date.now()): string[] => [...new Set(openHandoffs(db, nowMs).map((handoff) => handoff.taskId))];

/** An episode whose origin link is no longer the one it was admitted under cannot be handed off. */
export function dropEpisode(db: Database, pauseId: string): void { episodes(db).delete(pauseId); }

/**
 * An episode whose pause row is gone is forgotten unless it has ended and its window is still open (the sweep removes the pause, the handoff stays until the report or the deadline); expired
 * handoffs are dropped. Only the project's own episodes are judged.
 */
export function forgetEpisodesExcept(db: Database, projectId: string, pauseIds: ReadonlySet<string>, nowMs = Date.now()): void {
  const entries = episodes(db);
  for (const [id, episode] of entries) {
    if (episode.projectId !== projectId) continue;
    if (episode.endedAt !== null && !fresh(episode, nowMs)) entries.delete(id);
    else if (!pauseIds.has(id) && episode.endedAt === null) entries.delete(id);
  }
}
