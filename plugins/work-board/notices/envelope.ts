import { QUEUED_NOTICE_SEPARATOR, withPluginHeader } from "../steer";
import { LEAD_MANAGER_TAIL, LEAD_REMINDER_TAIL } from "./lead-idle-text";

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A card notice: the heading, one line per card, the closing sentence its kind uses and the batch marker. */
const BATCH_BODY = new RegExp(`^(?:\`Stale status\`: [^\\n]+\\n)?(?:- \\[[^\\]\\n]+\\]\\(\\/plugins\\/work-board\\/work-board\\/task\\/[^)\\n]+\\): [^\\n]+\\n)+(?:\\n(?:${["Check each card: move it, ask the owner on the task, or leave a comment with the reason.", LEAD_REMINDER_TAIL, LEAD_MANAGER_TAIL].map(literal).join("|")})\\n)?\\n<!-- work-board-attention:\\S+ -->\\s*$`);

/** A transport envelope with no merged or extra content. Unrecognized old formats stay intact. */
export function standaloneEnvelope(text: string, pluginId: string, kind: "expiry" | "batch" | "commit", parts = 1): boolean {
  if (parts !== 1) return false;
  const header = withPluginHeader(pluginId, "");
  const body = text.startsWith(header) ? text.slice(header.length) : text;
  if (kind === "expiry") return body.startsWith("The manual pause on [") && /\n\n<!-- work-board-pause-expiry:\S+ -->\s*$/.test(body);
  if (text.includes(QUEUED_NOTICE_SEPARATOR)) return false;
  if (kind === "commit") return /^\S+-\d+ · commit [0-9a-f]{7} [^\n]+\n\n<!-- work-board-commit-watch:[^\s:]+:\d+ -->\s*$/.test(body);
  return BATCH_BODY.test(body);
}
