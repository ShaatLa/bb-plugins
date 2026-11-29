import type { AlertEpisode } from "./store";

/**
 * The alert outbox after a run: a key present now and absent from the previous run opens a new episode, unless an unsent one with that key exists (a
 * reappearance joins it, so the manager gets it once). An episode is never removed because its key disappeared: it stays until it is sent, unknown or waived.
 */
export function openEpisodes(outbox: readonly AlertEpisode[], previousKeys: readonly string[], presentKeys: readonly string[], now: number, unsent: (episode: AlertEpisode) => boolean): AlertEpisode[] {
  const next = [...outbox];
  const before = new Set(previousKeys);
  for (const key of presentKeys) if (!before.has(key) && !next.some((episode) => episode.key === key && unsent(episode))) next.push({ key, at: now, state: "pending" });
  return next;
}
