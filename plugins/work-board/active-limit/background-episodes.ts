import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BackgroundView } from "../activity";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * Process-local memory of the background episodes that kept a card's slot, keyed by the applied auto-pause row. It exists for one thing: after an attributed row is confirmed ended, the card keeps
 * that one slot for the existing turn-mark grace window, so the executor's report that follows is admitted into the slot the episode held. It is never a new slot, never rebuilt after a restart,
 * and a competing reservation sees the card as holding it for as long as the window lasts.
 */
export const HANDOFF_GRACE_MS = 60_000;

interface Episode {
  projectId: string;
  taskId: string;
  /** The session that runs the command (the origin of the report that follows its end). */
  threadId: string;
  /** The link the episode was admitted under (`linkSignature`): a new role, a detach or a finished link ends the episode; a turn of the session does not. */
  link: string;
  /** `kind:id:origin turn` of the typed rows that qualified for this card, with the source item each one was listed under. After the end they remain only as the identity of the episode. */
  rows: string[];
  items: Record<string, string>;
  endedAt: number | null;
}
const memory = new WeakMap<object, Map<string, Episode>>();
const conservativeMemory = new WeakMap<object, Map<string, { projectId: string; link: string }>>();
const conservativeEntries = (db: Database) => {
  let entries = conservativeMemory.get(db);
  if (!entries) conservativeMemory.set(db, entries = new Map());
  return entries;
};
export const conservativeHeld = (db: Database, pauseId: string, link: string): boolean => conservativeEntries(db).get(pauseId)?.link === link;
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
  conservative: boolean;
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
  const conservative = conservativeEntries(db);
  if (conservative.get(input.pauseId)?.link !== input.link) conservative.delete(input.pauseId);
  let known = entries.get(input.pauseId);
  if (known && (known.link !== input.link || known.taskId !== input.taskId || known.threadId !== input.threadId)) { entries.delete(input.pauseId); known = undefined; }
  const view = input.view;
  const result = (held: boolean, unresolved: boolean, conservative = false): EpisodeReading => {
    const current = entries.get(input.pauseId);
    if (view?.readable) {
      if (conservative) {
        conservativeEntries(db).set(input.pauseId, { projectId: input.projectId, link: input.link });
      } else conservativeEntries(db).delete(input.pauseId);
    }
    const retained = conservative || (!view?.readable && conservativeEntries(db).has(input.pauseId));
    return { held: held && Boolean(current), token: held && current ? tokenOf(input.pauseId, current) : null, unresolved: unresolved && !retained, conservative: retained };
  };
  if (!view || !view.readable) {
    // An unreadable timeline never releases what was admitted, and proves nothing for what was not.
    const held = Boolean(known && fresh(known, nowMs));
    return result(held, !held);
  }
  const supports = (row: BackgroundView["rows"][number]) => !row.stopped && row.focus === input.taskId;
  const contradicts = (row: BackgroundView["rows"][number]) => row.stopped || (row.focus !== null && row.focus !== "unknown" && row.focus !== input.taskId);
  const rows = view.liveCount === 0 ? [] : view.rows;
  const bound = rows.filter(supports);
  // A window that does not cover the thread cannot show that an unlisted row is absent: a card with no admitted hold may still have an active row beyond the bound, so its attribution is incomplete.
  const unattributed = rows.some((row) => !row.stopped && (row.focus === "unknown" || row.focus === null)) || (view.unrepresentedCount ?? Math.max(0, (view.liveCount ?? 0) - rows.length)) > 0;
  const absent = view.liveCount === 0 || (view.complete && view.rows.length === 0 && (view.liveCount === undefined || view.liveCount === 0));
  const active = new Map(rows.map((row) => [rowKey(row), row] as const));
  const remember = (rows: BackgroundView["rows"]) => {
    entries.set(input.pauseId, { projectId: input.projectId, taskId: input.taskId, threadId: input.threadId, link: input.link, rows: rows.map(rowKey), items: Object.fromEntries(rows.map((row) => [rowKey(row), row.itemId])), endedAt: null });
  };
  if (!known || known.endedAt === null) {
    if (known) {
      const present = known.rows.map((key) => active.get(key)).filter((row): row is NonNullable<typeof row> => row !== undefined);
      // An admitted row keeps standing unless this exact origin is now contradicted.
      const standing = present.filter((row) => !(row.stopped || (row.explicit && contradicts(row))));
      if (bound.length || standing.length) { remember([...new Map([...bound, ...standing].map((row) => [rowKey(row), row] as const)).values()]); return result(true, false); }
      if (present.length) { entries.delete(input.pauseId); return result(false, false, unattributed); }
      // Not listed: exact terminal evidence for every admitted row, or a window that covers the thread, is an end. A bounded omission keeps the hold.
      const items = known.rows.map((key) => known!.items[key]);
      if (absent || (view.complete && (view.unrepresentedCount ?? Math.max(0, (view.liveCount ?? 0) - rows.length)) === 0) || items.every((item) => item !== undefined && view.terminal.has(item))) known.endedAt = nowMs;
      else return result(true, false);
    } else {
      if (bound.length) { remember(bound); return result(true, false); }
      return result(false, !absent && view.liveCount === undefined && !view.complete, unattributed);
    }
  } else if (bound.length) {
    // A new row that qualifies on its own starts a fresh episode.
    remember(bound);
    return result(true, false);
  }
  // Ended: a row that is not part of the episode is new evidence and releases the old handoff; so does the deadline.
  if (unattributed || [...active.keys()].some((key) => !known!.rows.includes(key))) { entries.delete(input.pauseId); return result(false, false, unattributed); }
  if (!fresh(known!, nowMs)) { entries.delete(input.pauseId); return result(false, false, unattributed); }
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

/**
 * The report's slot has passed to its durable claim: the handoff of exactly the episodes whose origin session sent it is spent. An episode whose background pause is still applied is left: the card
 * is still paused, so the claim counts only while the report's turn is about to start, and the episode keeps the slot if another hook keeps the report queued. Call only after the write committed.
 */
export function consumeHandoff(db: Database, taskId: string, reporters: readonly string[]): void {
  const entries = episodes(db);
  const applied = db.prepare<[string]>("SELECT 1 FROM task_pauses WHERE id=? AND applied=1");
  for (const [id, episode] of entries) if (episode.taskId === taskId && episode.endedAt !== null && reporters.includes(episode.threadId) && !applied.get(id)) entries.delete(id);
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
  for (const [id, entry] of conservativeEntries(db)) if (entry.projectId === projectId && !pauseIds.has(id)) conservativeEntries(db).delete(id);
  const entries = episodes(db);
  for (const [id, episode] of entries) {
    if (episode.projectId !== projectId) continue;
    if (episode.endedAt !== null && !fresh(episode, nowMs)) entries.delete(id);
    else if (!pauseIds.has(id) && episode.endedAt === null) entries.delete(id);
  }
}
