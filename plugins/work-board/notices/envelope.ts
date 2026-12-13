import { QUEUED_NOTICE_SEPARATOR, withPluginHeader } from "../steer";

/** A transport envelope with no merged or extra content. Unrecognized old formats stay intact. */
export function standaloneEnvelope(text: string, pluginId: string, kind: "expiry" | "batch", parts = 1): boolean {
  if (parts !== 1) return false;
  const header = withPluginHeader(pluginId, "");
  const body = text.startsWith(header) ? text.slice(header.length) : text;
  if (kind === "expiry") return body.startsWith("The manual pause on [") && /\n\n<!-- work-board-pause-expiry:\S+ -->\s*$/.test(body);
  if (text.includes(QUEUED_NOTICE_SEPARATOR)) return false;
  return /^(?:`Stale status`: [^\n]+\n)?(?:- \[[^\]\n]+\]\(\/plugins\/work-board\/work-board\/task\/[^)\n]+\): [^\n]+\n)+(?:\nCheck each card: move it, ask the owner on the task, or leave a comment with the reason\.\n)?\n<!-- work-board-attention:\S+ -->\s*$/.test(body);
}
