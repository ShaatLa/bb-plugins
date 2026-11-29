import { createHash } from "node:crypto";

/** The script's summary line; `sweep:` is the older scripts' prefix and keeps working. */
export const summaryLine = /^(?:checks|sweep): (\d+) threads, (\d+) cards checked, (\d+) actions$/;
export const archivedWorktreeKind = "ACTION archived-worktree";
export const staleStatusKind = "ACTION stale-status";
/** The four kinds of finding the owner allows to reach the manager: READY, a blocker, a failed session, waiting on the owner. */
export const ALERT_KINDS = ["ready", "blocker", "failed", "owner"] as const;
export const MAX_ALERT_LENGTH = 500;
/**
 * `ALERT <kind> <text>`: a known kind and 1 to 500 characters of trimmed text. The result is the dedupe key `<kind> <text>`; an ALERT line with any other
 * kind, or no text, is `invalid` (it is not sent and shows in the status); any other line is undefined.
 */
export function parseAlert(line: string): { key: string } | { invalid: string } | undefined {
  const match = /^ALERT(?:\s+(\S+))?(?:\s+(.*))?$/.exec(line);
  if (!match) return undefined;
  const kind = match[1] ?? "", text = (match[2] ?? "").trim();
  return (ALERT_KINDS as readonly string[]).includes(kind) && text && text.length <= MAX_ALERT_LENGTH ? { key: `${kind} ${text}` } : { invalid: line.trim().slice(0, 200) };
}
/** A line the report parser reads as a finding (an item, the summary, a STATE line, an alert line); every other line is a diagnostic. */
export const isFindingLine = (line: string) => summaryLine.test(line) || /^(ANSWER|ACTION|WAIT|STATE) \S/.test(line) || parseAlert(line) !== undefined;
/**
 * A run's output split into its findings (valid alert lines excluded), its alert keys (each once, in order), its invalid alert lines and its
 * diagnostics, each keeping the script's order.
 */
export function splitFindings(output: string): { findings: string[]; alerts: string[]; invalid: string[]; diagnostics: string[] } {
  const findings: string[] = [], diagnostics: string[] = [], invalid: string[] = [], alerts = new Set<string>();
  for (const line of output.trimEnd().split(/\r?\n/)) {
    const alert = parseAlert(line);
    if (alert && "key" in alert) alerts.add(alert.key);
    else if (alert) invalid.push(alert.invalid);
    else (isFindingLine(line) ? findings : diagnostics).push(line);
  }
  return { findings, alerts: [...alerts], invalid, diagnostics };
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Parses a script report and computes what decides whether it is worth sending: the item set, a fingerprint of everything
 * that matters, and the noteworthy and waiting hashes. Summary counts, order and the known volatile counters never count.
 * Items of the `drop` kind are removed from all of it and from `body`, whose summary action count is lowered to match.
 */
export function reportContents(exitCode: number, output: string, options: { drop?: string } = {}) {
  const items = new Map<string, string>();
  const diagnostics: string[] = [];
  const kept: string[] = [];
  let dropped = 0;
  for (const line of output.trimEnd().split(/\r?\n/)) {
    kept.push(line);
    if (parseAlert(line) !== undefined) continue; // an alert is neither an item nor a diagnostic of the report
    if (summaryLine.test(line) || /^STATE Unchanged since \d{2}:\d{2} UTC; reminder every \d+ h\.$/.test(line)) continue;
    const entry = /^(ANSWER|ACTION|WAIT|STATE) (\S.*)$/.exec(line);
    if (!entry) {
      // A blank line is no diagnostic: empty output and output that is only worktree lines fingerprint alike.
      if (line.trim()) diagnostics.push(line);
      continue;
    }
    const [, tag, detail] = entry;
    const subtype = tag === "ACTION" && /^[a-z][a-z0-9-]*(?=[: ]|$)/.exec(detail)?.[0];
    const kind = subtype ? `${tag} ${subtype}` : tag;
    if (kind === options.drop) { kept.pop(); dropped++; continue; }
    let stable = tag === "ACTION"
      ? detail.replace(/\b(idle |failed |no active session for |no session for )\d+(?= min\b)/g, "$1#")
      : detail;
    if (subtype === "provider-idle") stable = stable.replace(/\b\d+(?=%| h\b)/g, "#");
    items.set(hash(JSON.stringify([tag, stable])), kind);
  }
  const noteworthy: string[] = [], actions: string[] = [], waiting: string[] = [];
  const comparisonItems: string[] = [];
  for (const [id, kind] of items) {
    // Worktree delivery is tracked by path until a scan observes it cleared, not by item.
    if (kind === archivedWorktreeKind) continue;
    comparisonItems.push(id);
    if (kind === "ANSWER" || kind.startsWith("ACTION")) noteworthy.push(id);
    if (kind.startsWith("ACTION")) actions.push(id);
    if (kind === "WAIT") waiting.push(id);
  }
  const filtered = kept.map((line) => line.replace(summaryLine, (match: string, threads, cards, actions) => `${match.slice(0, match.indexOf(":"))}: ${threads} threads, ${cards} cards checked, ${Math.max(0, Number(actions) - dropped)} actions`)).join("\n").trimEnd();
  const body = !dropped ? output : filtered && `${filtered}\n`;
  return {
    items, body, dropped, diagnostics: diagnostics.length,
    fingerprint: hash(JSON.stringify([exitCode, comparisonItems.sort(), diagnostics])),
    changes: { noteworthy, actions, waiting: waiting.length ? hash(JSON.stringify(waiting.sort())) : "" },
  };
}
export type ReportChanges = ReturnType<typeof reportContents>["changes"];
