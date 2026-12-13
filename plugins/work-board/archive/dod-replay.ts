import { normalizeDodItems, normalizeDodText } from "../dod/text";
import type { DodItem } from "../dod/store";
import type { Comment } from "../shared/contract";

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Read one JSON value without treating delimiters inside strings as syntax. */
function token(text: string): [unknown, string] {
  const start = text[0];
  if (start !== '[' && start !== '"') throw new Error("Invalid Definition of done journal token");
  let quoted = false, escaped = false, depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') {
        quoted = false;
        if (start === '"') return [JSON.parse(text.slice(0, i + 1)), text.slice(i + 1)];
      }
    } else if (c === '"') quoted = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      if (--depth === 0) return [JSON.parse(text.slice(0, i + 1)), text.slice(i + 1)];
    }
  }
  throw new Error("Invalid Definition of done journal token");
}

/** Extract a comment proof without interpreting delimiters inside the quoted item text. */
export function journalProofId(body: string): string | null {
  const mark = /^Definition of done checked by .*?: item \S+ /.exec(body);
  if (!mark) return null;
  const [, suffix] = token(body.slice(mark[0].length));
  if (!suffix.startsWith('; evidence: ')) throw new Error("Invalid Definition of done check journal");
  const detail = suffix.slice('; evidence: '.length);
  return /^https:\/\//i.test(detail) ? null : detail;
}

function items(value: unknown): DodItem[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) throw new Error("Invalid Definition of done journal items");
  const result = value.map(item => {
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'checked,id,text' || typeof item.id !== 'string' || !item.id || typeof item.text !== 'string' || typeof item.checked !== 'boolean') throw new Error("Invalid Definition of done journal item");
    return { id: item.id, text: item.text, checked: item.checked };
  });
  if (new Set(result.map(item => item.id)).size !== result.length || normalizeDodItems(result.map(item => item.text)).some((text, i) => text !== result[i]!.text)) throw new Error("Invalid Definition of done journal items");
  return result;
}

/** Validate every mutation after the common history; report items whose grants must be revoked. */
export function replayDodTail(initial: DodItem[], tail: Comment[], expected: DodItem[]): Set<string> {
  let current = items(initial);
  const changed = new Set<string>();
  let invalidated: string | null = null;
  for (const comment of tail) {
    const body = comment.body;
    const invalidation = /^Definition of done evidence invalidated by .*?: item (\S+) text changed$/.exec(body);
    if (invalidation) {
      if (invalidated || !current.some(item => item.id === invalidation[1] && item.checked)) throw new Error("Invalid Definition of done invalidation note");
      invalidated = invalidation[1]!;
      continue;
    }
    const override = /^Definition of done override by .*?: (.*)$/.exec(body);
    if (override) {
      if (invalidated) throw new Error("Unmatched Definition of done invalidation note");
      if (normalizeDodText(override[1]!) !== override[1]) throw new Error("Invalid Definition of done override reason");
      continue;
    }
    const edit = /^Definition of done (add|edit|remove|reorder) by .*?: /.exec(body);
    if (edit) {
      const [beforeValue, afterBefore] = token(body.slice(edit[0].length));
      if (!afterBefore.startsWith(' → ')) throw new Error("Invalid Definition of done edit journal");
      const [afterValue, trailing] = token(afterBefore.slice(3));
      if (trailing || !equal(items(beforeValue), current)) throw new Error("Definition of done journal does not follow local state");
      const next = items(afterValue);
      const old = new Map(current.map(item => [item.id, item]));
      const fresh = new Map(next.map(item => [item.id, item]));
      const added = next.filter(item => !old.has(item.id));
      const removed = current.filter(item => !fresh.has(item.id));
      const mutated = current.filter(item => fresh.has(item.id) && !equal(item, fresh.get(item.id)));
      const orderUnchanged = equal(current.filter(item => fresh.has(item.id)).map(item => item.id), next.filter(item => old.has(item.id)).map(item => item.id));
      const op = edit[1];
      const valid = op === 'add' ? added.length === 1 && !added[0]!.checked && !removed.length && !mutated.length && orderUnchanged && next.at(-1)!.id === added[0]!.id
        : op === 'remove' ? removed.length === 1 && !added.length && !mutated.length && orderUnchanged
        : op === 'edit' ? !added.length && !removed.length && mutated.length === 1 && orderUnchanged && mutated[0]!.text !== fresh.get(mutated[0]!.id)!.text && !fresh.get(mutated[0]!.id)!.checked
        : !added.length && !removed.length && !mutated.length && !equal(current, next);
      if (!valid) throw new Error("Invalid Definition of done journal operation");
      if (op === 'edit' && mutated[0]!.checked !== (invalidated === mutated[0]!.id) || invalidated && (op !== 'edit' || invalidated !== mutated[0]!.id)) throw new Error("Unmatched Definition of done invalidation note");
      invalidated = null;
      for (const item of [...removed, ...mutated]) changed.add(item.id);
      current = next;
      continue;
    }
    const mark = /^Definition of done (checked|unchecked) by .*?: item (\S+) /.exec(body);
    if (invalidated) throw new Error("Unmatched Definition of done invalidation note");
    if (!mark) throw new Error("Unknown Definition of done journal entry");
    const [text, suffix] = token(body.slice(mark[0].length));
    const checked = mark[1] === 'checked';
    const prefix = checked ? '; evidence: ' : '; reason: ';
    const item = current.find(candidate => candidate.id === mark[2]);
    if (!item || item.checked === checked || text !== item.text || !suffix.startsWith(prefix)) throw new Error("Invalid Definition of done check journal");
    const detail = suffix.slice(prefix.length);
    if (normalizeDodText(detail) !== detail) throw new Error("Invalid Definition of done check detail");
    if (checked && /^https:\/\//i.test(detail)) {
      if (!/^https:\/\/[^/?#\\\s]+(?:[/?#][^\\\s]*)?$/i.test(detail) || /%(?![0-9a-f]{2})/i.test(detail)) throw new Error("Invalid Definition of done evidence URL");
      try { const url = new URL(detail); if (!url.hostname || url.username || url.password) throw new Error(); } catch { throw new Error("Invalid Definition of done evidence URL"); }
    }
    item.checked = checked;
    changed.add(item.id);
  }
  if (invalidated || !equal(current, expected)) throw new Error("Definition of done journal does not explain the final items");
  return changed;
}

/** Validate an entire imported journal, including a fresh restore with no local baseline. */
export function validateDodJournal(journal: Comment[], final: DodItem[]): void {
  if (!journal.length || !/^Definition of done created by .*?: /.test(journal[0]!.body)) throw new Error("Definition of done journal has no creation entry");
  let current = items(final);
  for (const comment of [...journal.slice(1)].reverse()) {
    const body = comment.body;
    if (/^Definition of done (?:evidence invalidated|override) by /.test(body)) continue;
    const edit = /^Definition of done (?:add|edit|remove|reorder) by .*?: /.exec(body);
    if (edit) {
      const [before, suffix] = token(body.slice(edit[0].length));
      if (!suffix.startsWith(' → ')) throw new Error("Invalid Definition of done edit journal");
      const [after, trailing] = token(suffix.slice(3));
      if (trailing || !equal(items(after), current)) throw new Error("Invalid Definition of done edit history");
      current = items(before);
      continue;
    }
    const mark = /^Definition of done (checked|unchecked) by .*?: item (\S+) /.exec(body);
    if (!mark) throw new Error("Unknown Definition of done journal entry");
    const [text] = token(body.slice(mark[0].length));
    const item = current.find(candidate => candidate.id === mark[2]);
    if (!item || item.checked !== (mark[1] === 'checked') || item.text !== text) throw new Error("Invalid Definition of done check history");
    item.checked = !item.checked;
  }
  const creation = /^Definition of done created by .*?: /.exec(journal[0]!.body)!;
  const [values, trailing] = token(journal[0]!.body.slice(creation[0].length));
  if (trailing || !equal(values, current.map(item => item.text)) || current.some(item => item.checked)) throw new Error("Invalid Definition of done creation history");
  replayDodTail(current, journal.slice(1), final);
}
