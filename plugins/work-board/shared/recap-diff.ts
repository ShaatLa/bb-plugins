/**
 * A block diff of two Recap texts, for showing what changed since the owner last read it. A block is a heading, a list item with its
 * continuation lines, a fenced code block or a paragraph, so the pieces stay valid Markdown when each is rendered on its own.
 * Blocks are matched by a longest common subsequence; a Recap is at most a few KB, so the quadratic table stays small.
 */
export type RecapDiffKind = "same" | "added" | "removed";
export interface RecapDiffPart {
  kind: RecapDiffKind;
  /** Markdown of one or more adjacent blocks of the same kind. */
  text: string;
  blocks: number;
}

interface Block {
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

export function diffRecap(before: string, after: string): RecapDiffPart[] {
  const a = recapBlocks(before);
  const b = recapBlocks(after);
  const ka = a.map(canon);
  const kb = b.map(canon);
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) table[i]![j] = ka[i] === kb[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const parts: RecapDiffPart[] = [];
  const push = (kind: RecapDiffKind, block: Block) => {
    const last = parts.at(-1);
    if (last && last.kind === kind) { last.text += block.sep + block.text; last.blocks += 1; }
    else parts.push({ kind, text: block.text, blocks: 1 });
  };
  let i = 0;
  let j = 0;
  // Within a changed stretch the removed blocks come first, then the added ones, so a rewritten block reads as old then new.
  let removed: Block[] = [];
  let added: Block[] = [];
  const settle = () => {
    removed.forEach((block) => push("removed", block));
    added.forEach((block) => push("added", block));
    removed = [];
    added = [];
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && ka[i] === kb[j]) { settle(); push("same", b[j]!); i++; j++; }
    else if (j >= b.length || (i < a.length && table[i + 1]![j]! >= table[i]![j + 1]!)) removed.push(a[i++]!);
    else added.push(b[j++]!);
  }
  settle();
  return parts;
}

export const recapChanged = (parts: readonly RecapDiffPart[]) => parts.some((part) => part.kind !== "same");
