/** What a system comment says on screen. Old notes keep their stored text and read the same as new ones. */
import { parseDodNote, type DodNote } from "../../dod/journal.js";
import type { DisplayComment } from "../../shared/contract.js";
import { firstWords } from "../../shared/first-words.js";
import { parseSmokeNote } from "../../shared/smoke-note.js";

export interface SystemNote {
  /** What happened, without who did it. */
  text: string;
  actor?: string;
  /** A passed Definition of done item. */
  done?: boolean;
  evidence?: { href: string } | { commentId: string };
  /** The block under the line. */
  lines?: { text: string; removed?: boolean; muted?: boolean }[];
  /** Text that stays closed until asked for. */
  details?: string;
}

const itemLabel = (text: string | null | undefined, number: number | null) => text ? `«${text}»` : number === null ? "An item" : `item ${number}`;

function dodNote(note: DodNote, subject: string | undefined): SystemNote | null {
  const changed = (number: number, verb: string) => `Definition of done, item ${number} ${verb}`;
  const edit = (number: number, before: string, after: string, actor: string): SystemNote => ({ text: changed(number, "changed"), actor, lines: [{ text: before, removed: true }, { text: after }] });
  const add = (number: number, text: string, actor: string): SystemNote => ({ text: changed(number, "added"), actor, lines: [{ text }] });
  const remove = (number: number, text: string, actor: string): SystemNote => ({ text: changed(number, "removed"), actor, lines: [{ text, removed: true }] });
  const reorder = (numbers: number[], actor: string): SystemNote => ({ text: `Definition of done, items reordered: ${numbers.join(", ")}`, actor });
  switch (note.kind) {
    case "created": {
      if (!Array.isArray(note.texts)) return null;
      return { text: `Definition of done created, ${note.texts.length} item${note.texts.length === 1 ? "" : "s"}`, actor: note.actor };
    }
    case "edit": return edit(note.number, note.before, note.after, note.actor);
    case "add": return add(note.number, note.text, note.actor);
    case "remove": return remove(note.number, note.text, note.actor);
    case "reorder": return reorder(note.numbers, note.actor);
    case "lists": {
      const { before, after, actor } = note;
      const numberIn = (id: string) => before.findIndex(item => item.id === id) + 1;
      if (note.operation === "reorder") return reorder(after.map(item => numberIn(item.id)), actor);
      if (note.operation === "add") {
        const index = after.findIndex(item => !numberIn(item.id));
        return index < 0 ? null : add(index + 1, after[index]!.text, actor);
      }
      if (note.operation === "remove") {
        const index = before.findIndex(item => !after.some(other => other.id === item.id));
        return index < 0 ? null : remove(index + 1, before[index]!.text, actor);
      }
      const index = before.findIndex(item => after.some(other => other.id === item.id && other.text !== item.text));
      return index < 0 ? null : edit(index + 1, before[index]!.text, after.find(other => other.id === before[index]!.id)!.text, actor);
    }
    case "mark": {
      const label = itemLabel(note.text ?? subject, note.number);
      if (!note.checked) return { text: `${label} unchecked`, actor: note.actor, lines: [{ text: note.detail }] };
      return { text: label, actor: note.actor, done: true, evidence: /^https:\/\//i.test(note.detail) ? { href: note.detail } : { commentId: note.detail } };
    }
    case "invalidated": return { text: "Definition of done, evidence no longer counts: the item text changed", actor: note.actor };
    case "override": return { text: "Definition of done override", actor: note.actor, lines: [{ text: note.reason }] };
  }
}

/** Null for a note shown as its stored text. */
export function systemNote(comment: Pick<DisplayComment, "body" | "subject" | "authorName">): SystemNote | null {
  const { body, subject, authorName } = comment;
  let note: DodNote | null;
  try { note = parseDodNote(body); } catch { return null; }
  if (note) return dodNote(note, subject);
  const revised = /^Question revised \(revision (\d+)\): ([\s\S]*?)(?:\nA new decision is required; the previous answer is retained in question history\.)?$/.exec(body);
  if (revised) return { text: `Question revised, revision ${revised[1]}: «${firstWords(revised[2]!)}»`, actor: authorName };
  const withdrawn = /^Question withdrawn by (.*?)(?: \(revision \d+\))?: ([\s\S]*?) — Reason: ([\s\S]*?)(\nOwner decision: \S+ \(revision \d+\)\. The check answer was retained\.)?$/.exec(body);
  if (withdrawn) return {
    text: `Question withdrawn: «${firstWords(withdrawn[2]!)}»`,
    actor: withdrawn[1]!,
    lines: [{ text: withdrawn[3]!, muted: true }, ...(withdrawn[4] ? [{ text: "An owner decision replaced the check; the check answer was retained.", muted: true }] : [])],
  };
  const smoke = parseSmokeNote(body, subject);
  if (smoke) {
    // The revision's whole prompt first: an old excerpt is cut at 100 characters, which can break a link.
    const prompt = subject ?? smoke.excerpt;
    const check = prompt ? `the check «${firstWords(prompt)}»` : "a check";
    // The note is free text: only a leading PASS that stands alone states a result, not `PASS/FAIL` or `PASS / FAIL`.
    return { text: `Smoke test of ${check}${/^PASS(?:ED)?(?![ \t]*\/)(?=$|[\s.,:;!—–])/.test(smoke.text) ? " passed" : ""}`, details: smoke.text };
  }
  return null;
}

/** A plain system line as shown: a scope change drops the tail that says the manager was not told. */
export function systemText(body: string): string {
  if (!body.startsWith("Scope change saved ")) return body;
  return body.replace(/ Manager: none · (?:none|disabled \([^()]*\))$/, "");
}

/** `16:33` today, the date with the time on other days; a 24-hour clock in every locale. */
export function noteTime(iso: string, nowMs: number, locale: string | string[] = []): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const clock = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  return then.toDateString() === new Date(nowMs).toDateString() ? then.toLocaleTimeString(locale, clock) : then.toLocaleString(locale, { year: "numeric", month: "2-digit", day: "2-digit", ...clock });
}

const SESSION_REF = /@thread:(thr_[A-Za-z0-9_-]+)(?:#msg=\d+)?|agent \((thr_[A-Za-z0-9_-]+)\)|\b(thr_[A-Za-z0-9_-]+)/g;

/** `text` cut at each session reference. */
export function sessionSegments(text: string): Array<string | { threadId: string }> {
  const segments: Array<string | { threadId: string }> = [];
  let end = 0;
  for (const match of text.matchAll(SESSION_REF)) {
    if (match.index > end) segments.push(text.slice(end, match.index));
    segments.push({ threadId: (match[1] ?? match[2] ?? match[3])! });
    end = match.index + match[0].length;
  }
  if (end < text.length) segments.push(text.slice(end));
  return segments;
}
