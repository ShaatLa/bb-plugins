/**
 * A block diff of two Recap texts, for showing what changed since the owner last read it. A block is a heading, a list item with its
 * continuation lines, a fenced code block or a paragraph, so the pieces stay valid Markdown when each is rendered on its own.
 * Blocks are matched by a longest common subsequence; a Recap is at most a few KB, so the quadratic table stays small.
 */
export type RecapDiffKind = "same" | "added" | "removed" | "mixed";
export interface RecapDiffPart {
  kind: RecapDiffKind;
  /** Markdown of one or more adjacent blocks of the same kind. */
  text: string;
  blocks: number;
  runs?: Array<{ kind: "same" | "added" | "removed"; text: string }>;
  /** Render-only: the number Markdown shows for the first block of this part when it is an ordered item that continues a list in its own text. `text` stays as written. */
  listStart?: number;
  syntax?: { kind: "paragraph" | "heading" | "unordered" | "ordered"; level?: number; start?: number };
}

export interface Block {
  text: string;
  /** What separated it from the previous block in its source: a line break inside a tight run, a blank line otherwise. */
  sep: "\n" | "\n\n";
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

export function recapBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let current: string[] = [];
  let sep: Block["sep"] = "\n\n";
  const flush = () => {
    if (current.length) blocks.push({ text: current.join("\n"), sep });
    current = [];
    sep = "\n";
  };
  const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const block = [line];
      while (++i < lines.length) {
        block.push(lines[i]!);
        if (lines[i]!.trim().startsWith(fence[1]!)) break;
      }
      current = block;
      flush();
      continue;
    }
    if (!line.trim()) {
      flush();
      sep = "\n\n";
      continue;
    }
    // Indented lines continue the item or paragraph above; a heading or a new item starts a block.
    if (HEADING.test(line) || (ITEM.test(line) && !/^\s{2,}/.test(line))) flush();
    current.push(line);
    if (HEADING.test(line)) flush();
  }
  flush();
  return blocks;
}

const canon = (block: Block) => block.text.replace(/\s+/g, " ").trim();

const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const words = (text: string) => (text.match(WORD) ?? []).map((word) => word.toLowerCase());
const blockType = (text: string): string | null => {
  if (FENCE.test(text) || /^\s{2,}/m.test(text)) return null;
  const heading = /^ {0,3}(#{1,6})\s/.exec(text);
  if (heading) return `heading${heading[1]!.length}`;
  if (/^\s*[-*+]\s/.test(text)) return "unordered";
  if (/^\s*\d+[.)]\s/.test(text)) return "ordered";
  if (/^\s*(?:>|\||---|\*\*\*)/.test(text)) return null;
  return "paragraph";
};

// Reuse the scorer's tokenization and classification for non-rendering consumers.
export const recapWords = words;
export const recapBlockType = blockType;

/**
 * Pure, renderer-independent block analysis (reused by anything that compares two Recap texts). `oldIndex` and `newIndex` address `before` and
 * `after`, the blocks of `recapBlocks`. `matches` rise on both sides (no crossing): `exact` is a block equal after whitespace folding (score 1),
 * otherwise a rewrite paired by word similarity, with `score` = 2 × shared word occurrences / (old + new word count), at least 0.30.
 * A block in neither side of a match is a deletion or an insertion. `budgetExhausted` is true when a changed stretch's candidate matrix
 * (old blocks × new blocks) exceeded 65,536 cells, so its similarity matching was skipped; exact matches are never affected.
 */
export interface RecapBlockMatch { oldIndex: number; newIndex: number; score: number; exact: boolean }
export interface RecapBlockAnalysis { before: Block[]; after: Block[]; matches: RecapBlockMatch[]; budgetExhausted: boolean }
export function analyzeRecapBlocks(before: string, after: string): RecapBlockAnalysis {
  const a = recapBlocks(before), b = recapBlocks(after);
  const ka = a.map(canon), kb = b.map(canon);
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) table[i]![j] = ka[i] === kb[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const exact: RecapBlockMatch[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (ka[i] === kb[j]) { exact.push({ oldIndex: i++, newIndex: j++, score: 1, exact: true }); }
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) i++;
    else j++;
  }
  const matches: RecapBlockMatch[] = [];
  let budgetExhausted = false;
  let ai = 0, bi = 0;
  for (const boundary of [...exact, { oldIndex: a.length, newIndex: b.length, score: 1, exact: true }]) {
    const n = boundary.oldIndex - ai, m = boundary.newIndex - bi;
    if (n * m > 65536) budgetExhausted = true;
    else {
      const aw = a.slice(ai, boundary.oldIndex).map((x) => words(x.text));
      const bw = b.slice(bi, boundary.newIndex).map((x) => words(x.text));
      const scores = aw.map((old, x) => bw.map((current, y) => {
        const type = blockType(a[ai + x]!.text);
        if (!type || type !== blockType(b[bi + y]!.text)) return 0;
        const counts = new Map<string, number>();
        old.forEach((word) => counts.set(word, (counts.get(word) ?? 0) + 1));
        let shared = 0;
        current.forEach((word) => { const count = counts.get(word) ?? 0; if (count) { shared++; counts.set(word, count - 1); } });
        const min = type !== "paragraph" && old.length <= 4 && current.length <= 4 ? 2 : 3;
        const score = 2 * shared / (old.length + current.length);
        return shared >= min && score >= 0.30 ? score : 0;
      }));
      type Cell = { score: number; displacement: number; action: "pair" | "old" | "new" | "end" };
      const dp: Cell[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => ({ score: 0, displacement: 0, action: "end" })));
      for (let x = n; x >= 0; x--) for (let y = m; y >= 0; y--) {
        const choices: Cell[] = [];
        if (x < n && y < m && scores[x]![y]!) { const next = dp[x + 1]![y + 1]!; choices.push({ score: next.score + scores[x]![y]!, displacement: next.displacement + Math.abs(x - y), action: "pair" }); }
        if (x < n) choices.push({ ...dp[x + 1]![y]!, action: "old" });
        if (y < m) choices.push({ ...dp[x]![y + 1]!, action: "new" });
        choices.sort((l, r) => r.score - l.score || l.displacement - r.displacement);
        if (choices.length) dp[x]![y] = choices[0]!;
      }
      let x = 0, y = 0;
      while (x < n || y < m) {
        const action = dp[x]![y]!.action;
        if (action === "pair") { matches.push({ oldIndex: ai + x, newIndex: bi + y, score: scores[x]![y]!, exact: false }); x++; y++; }
        else if (action === "old") x++; else if (action === "new") y++; else break;
      }
    }
    if (boundary.oldIndex < a.length) matches.push(boundary);
    ai = boundary.oldIndex + 1; bi = boundary.newIndex + 1;
  }
  return { before: a, after: b, matches, budgetExhausted };
}

/** The number Markdown shows for ordered item `blocks[index]`: only the list's first marker counts, so every item written `1.` shows 1, 2, 3 … */
function ordinalOf(blocks: readonly Block[], index: number): number {
  const marker = (at: number) => (blockType(blocks[at]!.text) === "ordered" ? /^\s*(\d+)([.)])\s/.exec(blocks[at]!.text) : null);
  const own = marker(index)!;
  let first = index;
  while (first > 0 && marker(first - 1)?.[2] === own[2]) first--;
  return parseInt(marker(first)![1]!, 10) + index - first;
}

/** The Markdown to render for a part: its text, with the first ordered marker set to `listStart` so a fragment of a list keeps its place. */
export const recapRenderText = (part: Pick<RecapDiffPart, "text" | "listStart">) => (part.listStart === undefined ? part.text : part.text.replace(/^(\s*)\d+(?=[.)])/, `$1${part.listStart}`));

export function diffRecap(before: string, after: string): RecapDiffPart[] {
  const { before: a, after: b, matches } = analyzeRecapBlocks(before, after);
  const parts: RecapDiffPart[] = [];
  const push = (kind: RecapDiffKind, side: readonly Block[], index: number) => {
    const block = side[index]!, last = parts.at(-1);
    if (last && last.kind === kind) { last.text += block.sep + block.text; last.blocks += 1; return; }
    const part: RecapDiffPart = { kind, text: block.text, blocks: 1 };
    if (blockType(block.text) === "ordered") {
      const start = ordinalOf(side, index);
      if (start !== parseInt(/^\s*(\d+)/.exec(block.text)![1]!, 10)) part.listStart = start;
    }
    parts.push(part);
  };
  let i = 0, j = 0, budget = 65536;
  for (const match of [...matches, { oldIndex: a.length, newIndex: b.length, score: 0, exact: false }]) {
    while (i < match.oldIndex) push("removed", a, i++);
    while (j < match.newIndex) push("added", b, j++);
    if (i === a.length || j === b.length) break;
    if (match.exact) push("same", b, j);
    else {
      const old = simple(a[i]!.text), current = simple(b[j]!.text);
      const cost = old && current ? (old.tokens.length + 1) * (current.tokens.length + 1) : 0;
      const runs = old && current && cost <= budget ? inlineRuns(old.tokens, current.tokens) : null;
      budget -= cost <= budget ? cost : 0;
      if (runs && current) parts.push({ kind: "mixed", text: b[j]!.text, blocks: 1, runs, syntax: current.syntax.kind === "ordered" ? { kind: "ordered", start: ordinalOf(b, j) } : current.syntax });
      else { push("removed", a, i); push("added", b, j); }
    }
    i++; j++;
  }
  return parts;
}

type Syntax = NonNullable<RecapDiffPart["syntax"]>;
function simple(text: string): { syntax: Syntax; tokens: string[] } | null {
  const type = blockType(text);
  if (!type || text.includes("\n")) return null;
  let body = text, syntax: Syntax = { kind: "paragraph" };
  const heading = /^ {0,3}(#{1,6})\s+(.+)$/.exec(text);
  const item = /^\s*([-*+]|\d+[.)])\s+(.+)$/.exec(text);
  if (heading) { syntax = { kind: "heading", level: heading[1]!.length }; body = heading[2]!; }
  else if (item) { syntax = /^\d/.test(item[1]!) ? { kind: "ordered", start: parseInt(item[1]!, 10) } : { kind: "unordered" }; body = item[2]!; }
  if (/[\\`*_\[\]<>!&~#|@]/.test(body) || /(?:^|\s)(?:https?:\/\/|www\.)/.test(body)) return null;
  return { syntax, tokens: body.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*|[^\p{L}\p{N}]+/gu) ?? [] };
}

function inlineRuns(a: string[], b: string[]): RecapDiffPart["runs"] | null {
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + (/^[\p{L}\p{N}]/u.test(a[i]!) ? 1000 : 1) : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const count = (xs: string[]) => xs.filter((x) => /^[\p{L}\p{N}]/u.test(x)).length;
  // A word outweighs any run of punctuation and spaces (a Recap has far fewer than 1000 of them), so the words decide the match and the rest only follows.
  if (2 * Math.floor(table[0]![0]! / 1000) / (count(a) + count(b)) < 0.55) return null;
  const runs: NonNullable<RecapDiffPart["runs"]> = [];
  const add = (kind: "same" | "removed" | "added", text: string) => { const last = runs.at(-1); if (last?.kind === kind) last.text += text; else runs.push({ kind, text }); };
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { add("same", b[j]!); i++; j++; }
    else if (j === b.length || (i < a.length && table[i + 1]![j]! >= table[i]![j + 1]!)) add("removed", a[i++]!);
    else add("added", b[j++]!);
  }
  return runs;
}

export const recapChanged = (parts: readonly RecapDiffPart[]) => parts.some((part) => part.kind !== "same");
