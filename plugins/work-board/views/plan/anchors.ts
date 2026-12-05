import { useEffect, useState, type RefObject } from "react";
import { headingPath, type PlanHeading } from "../../shared/plan.js";
import { ANCHOR_CONTEXT, buildAnchor, fold, type TextAnchor, type TextSpan } from "../../shared/plan-anchor.js";

// DOM side of plan note anchoring. The anchor text is the plain text of the rendered body, that is, the text
// nodes of the container in document order; the pure matching lives in shared/plan-anchor.ts.

/**
 * Marks content that is on screen but is not text of the document: deleted passages of a diff and its controls. It is left out of the
 * plain text, so it is never quoted, never matched and never highlighted, and a selection that reaches into it makes no note.
 */
export const NO_ANCHOR_ATTR = "data-wb-no-anchor";
/** Inside a word-diffed block: a deleted run, and the label of an added run. A selection of current text may span them; its endpoints may not be in them. */
export const INLINE_REMOVED_ATTR = "data-recap-inline-removed";
export const INLINE_LABEL_ATTR = "data-recap-inline-label";
const INLINE = `[${INLINE_REMOVED_ATTR}],[${INLINE_LABEL_ATTR}]`;
/** Whether a node is, or is inside, no-anchor content. An element endpoint of a range (a container with an offset) is its own start of the lookup. */
const noAnchor = (node: Node) => (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement)?.closest(`[${NO_ANCHOR_ATTR}]`) != null;

/** The text nodes of `root` in document order; their concatenation is the plain text of the body. */
export function textNodesOf(root: Node): Text[] {
  const nodes: Text[] = [];
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (node) => (noAnchor(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  return nodes;
}

/** Whether a range reaches into content that is not document text (see `NO_ANCHOR_ATTR`). */
export function rangeTouchesNoAnchor(root: Element, range: Range, allowInlineRemoved = false): boolean {
  for (const element of root.querySelectorAll(`[${NO_ANCHOR_ATTR}]`)) {
    if (allowInlineRemoved && element.closest(INLINE)) continue;
    if (range.intersectsNode(element)) return true;
  }
  return noAnchor(range.startContainer) || noAnchor(range.endContainer);
}

export const textOf = (root: Node): string => textNodesOf(root).map((node) => node.data).join("");

/** Offset in the plain text of `root` of a DOM point (a text node and an offset, or an element and a child index). */
export function textOffsetOf(root: Node, container: Node, offset: number): number | null {
  if (!root.contains(container)) return null;
  const nodes = textNodesOf(root);
  let before = 0;
  if (container.nodeType === Node.TEXT_NODE) {
    for (const node of nodes) {
      if (node === container) return before + offset;
      before += node.data.length;
    }
    return null;
  }
  // A point between children: it sits before the first text node that starts at or after it.
  const point = root.ownerDocument!.createRange();
  point.setStart(container, offset);
  point.collapse(true);
  for (const node of nodes) {
    if (point.comparePoint(node, 0) >= 0) return before;
    before += node.data.length;
  }
  return before;
}

/** The path of the nearest heading before (or around) `node`; `elements` pair with `headings` by index. */
export function headingPathAt(elements: readonly (Element | null)[], headings: readonly PlanHeading[], node: Node): string | null {
  for (let index = Math.min(elements.length, headings.length) - 1; index >= 0; index--) {
    const element = elements[index];
    if (element && (element === node || element.contains(node) || element.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) return headingPath(headings[index]!);
  }
  return null;
}

export interface SelectionAnchor {
  anchor: TextAnchor;
  headingPath: string | null;
}

/** The anchor of a selection made inside `root`; null when it reaches outside, is collapsed or blank. */
export function anchorOfRange(root: Element, range: Range, elements: readonly (Element | null)[], headings: readonly PlanHeading[], allowInlineRemoved = false): SelectionAnchor | null {
  if (range.collapsed || !root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  if (rangeTouchesNoAnchor(root, range, allowInlineRemoved)) return null;
  const start = textOffsetOf(root, range.startContainer, range.startOffset);
  const end = textOffsetOf(root, range.endContainer, range.endOffset);
  if (start === null || end === null) return null;
  const anchor = buildAnchor(textOf(root), start, end);
  return anchor && { anchor, headingPath: headingPathAt(elements, headings, range.startContainer) };
}

/** A DOM range over a span of the plain text of `root`. */
export function rangeOfSpan(root: Element, span: TextSpan): Range | null {
  let from: { node: Text; offset: number } | null = null;
  let to: { node: Text; offset: number } | null = null;
  let before = 0;
  for (const node of textNodesOf(root)) {
    const length = node.data.length;
    if (!from && span.start < before + length) from = { node, offset: span.start - before };
    if (span.end <= before + length) {
      to = { node, offset: span.end - before };
      break;
    }
    before += length;
  }
  if (!from || !to) return null;
  const range = root.ownerDocument!.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  return range;
}

const occurrences = (text: string, part: string) => {
  const at: number[] = [];
  for (let found = text.indexOf(part); found !== -1; found = text.indexOf(part, found + 1)) at.push(found);
  return at;
};

/**
 * A DOM range for folded characters [from, to) of `expected`, the text `root` is meant to show (the Recap's projection). The passage is
 * already placed there; this only finds where the page shows it. When the page shows exactly that text the positions carry over. A
 * Markdown construct that renders differently from its projection (an autolink, an entity, a reference link) breaks that equality
 * somewhere else in the text, so the passage is then found by its own surroundings: the span's exact context (both sides, or one intact
 * side) must pick out one occurrence in the projection and the same single occurrence on the page. A count of occurrences is no evidence:
 * a rendering can drop one occurrence and add another. With no such evidence nothing is mapped (null), and the page's own text never
 * decides which passage is meant.
 */
export function rangeOfFolded(root: Element, expected: string, from: number, to: number): Range | null {
  if (from < 0 || to > expected.length || from >= to) return null;
  const shown = fold(textOf(root));
  let at: number | null = null;
  if (shown.folded === expected) at = from;
  else {
    const quote = expected.slice(from, to);
    const before = expected.slice(Math.max(0, from - ANCHOR_CONTEXT), from);
    const after = expected.slice(to, to + ANCHOR_CONTEXT);
    const keeps = (text: string, index: number, sides: { before: boolean; after: boolean }) =>
      (!sides.before || text.slice(Math.max(0, index - before.length), index) === before) && (!sides.after || text.slice(index + quote.length, index + quote.length + after.length) === after);
    const mine = occurrences(expected, quote);
    const here = occurrences(shown.folded, quote);
    // A side with no text (the passage is at an edge) says nothing, so it is never used as evidence.
    const tries = [
      ...(before && after ? [{ before: true, after: true }] : []),
      ...(before ? [{ before: true, after: false }] : []),
      ...(after ? [{ before: false, after: true }] : []),
    ];
    const found = new Set<number>();
    for (const sides of tries) {
      const inProjection = mine.filter((index) => keeps(expected, index, sides));
      const onPage = here.filter((index) => keeps(shown.folded, index, sides));
      if (inProjection.length === 1 && onPage.length === 1) found.add(onPage[0]!);
    }
    // Two kinds of evidence that point at different places are no evidence either.
    if (found.size === 1) at = [...found][0]!;
  }
  if (at === null || at + (to - from) > shown.offsets.length) return null;
  return rangeOfSpan(root, { start: shown.offsets[at]!, end: shown.offsets[at + (to - from) - 1]! + 1 });
}

/** The plain text of the container, kept current while the editor renders into it. */
export function useBodyText(root: RefObject<HTMLElement | null>, contentKey: string): string {
  const [text, setText] = useState("");
  useEffect(() => {
    const element = root.current;
    if (!element) {
      setText("");
      return;
    }
    const read = () => setText(textOf(element));
    read();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(read);
    observer.observe(element, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [root, contentKey]);
  return text;
}

// The CSS Custom Highlight API paints ranges without touching the (read-only) editor DOM. Where it is missing
// (older engines, jsdom) notes simply stay unhighlighted; the list and the scroll to a note still work.
interface HighlightRegistry {
  set(name: string, highlight: unknown): unknown;
  delete(name: string): unknown;
}
const registry = (): HighlightRegistry | undefined => (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;
const HighlightClass = (): (new (...ranges: Range[]) => unknown) | undefined => (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;

export const NOTE_HIGHLIGHT = "wb-plan-note";
export const ACTIVE_NOTE_HIGHLIGHT = "wb-plan-note-active";

export function paintHighlight(name: string, ranges: readonly Range[]): void {
  const highlights = registry();
  const Highlight = HighlightClass();
  if (!highlights || !Highlight) return;
  if (ranges.length === 0) highlights.delete(name);
  else highlights.set(name, new Highlight(...ranges));
}

/** CSS for a pair of highlights (the notes, and the one in focus); the colors fall back when the host theme has no warning token. */
export const highlightCss = (normal: string, active: string) => `
::highlight(${normal}) { background-color: color-mix(in srgb, var(--color-warning, var(--warning, #f59e0b)) 26%, transparent); }
::highlight(${active}) { background-color: color-mix(in srgb, var(--color-warning, var(--warning, #f59e0b)) 58%, transparent); }
`;
export const NOTE_HIGHLIGHT_CSS = highlightCss(NOTE_HIGHLIGHT, ACTIVE_NOTE_HIGHLIGHT);
