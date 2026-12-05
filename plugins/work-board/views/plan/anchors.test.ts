// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseHeadings } from "../../shared/plan";
import { resolveAnchor } from "../../shared/plan-anchor";
import { anchorOfRange, headingPathAt, rangeOfFolded, rangeOfSpan, textOf, textOffsetOf } from "./anchors";

function render(html: string) {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}
const HTML = "<h1>Plan</h1><p>Intro text.</p><h2>Steps</h2><ul><li>first <b>bold</b> step</li><li>second step</li></ul><h3>Rollback</h3><p>Drop the table.</p>";
const headings = parseHeadings("# Plan\n\nIntro text.\n\n## Steps\n\n- first\n\n### Rollback\n\nDrop the table.\n");
const elementsOf = (root: Element) => [...root.querySelectorAll("h1,h2,h3")];

describe("DOM anchoring", () => {
  it("quotes current text across an inline deletion but refuses endpoints inside it", () => {
    const root = render('<p>Keep <del data-wb-no-anchor data-recap-inline-removed>old </del><ins>new </ins>words.</p>');
    const p = root.querySelector("p")!, deleted = root.querySelector("del")!.firstChild!;
    const range = document.createRange();
    range.setStart(p.firstChild!, 0); range.setEnd(p.lastChild!, 6);
    expect(anchorOfRange(root, range, [], [], true)?.anchor.exact).toBe("Keep new words.");
    expect(anchorOfRange(root, range, [], [])).toBeNull();
    range.setStart(deleted, 0);
    expect(anchorOfRange(root, range, [], [], true)).toBeNull();
    range.setStart(p.firstChild!, 0); range.setEnd(deleted, 2);
    expect(anchorOfRange(root, range, [], [], true)).toBeNull();
  });
  it("refuses an element-node endpoint that is, or lies in, a deleted run or a label, yet still spans one between current text", () => {
    const root = render('<p>Keep <del data-wb-no-anchor data-recap-inline-removed><span data-wb-no-anchor data-recap-inline-label>Removed: </span>old </del><ins><span data-wb-no-anchor data-recap-inline-label>Added: </span>new </ins>words.</p>');
    const p = root.querySelector("p")!, del = root.querySelector("del")!, label = del.querySelector("span")!;
    const quote = (setup: (range: Range) => void, allow = true) => { const range = document.createRange(); setup(range); return anchorOfRange(root, range, [], [], allow); };
    const current = quote((range) => { range.setStart(p.firstChild!, 0); range.setEnd(p.lastChild!, 6); });
    expect(current?.anchor.exact).toBe("Keep new words.");
    expect(quote((range) => { range.setStart(del, 0); range.setEnd(p.lastChild!, 6); })).toBeNull();
    expect(quote((range) => { range.setStart(p.firstChild!, 0); range.setEnd(del, 1); })).toBeNull();
    expect(quote((range) => { range.setStart(label, 0); range.setEnd(p.lastChild!, 6); })).toBeNull();
    expect(quote((range) => { range.setStart(p.firstChild!, 0); range.setEnd(label, 1); })).toBeNull();
    expect(quote((range) => { range.setStart(p, 1); range.setEnd(p, 2); })).toBeNull();
    expect(quote((range) => { range.setStart(p.firstChild!, 0); range.setEnd(del, 1); }, false)).toBeNull();
  });
  it("measures offsets in the plain text, for text points and for points between elements", () => {
    const root = render(HTML);
    expect(textOf(root)).toBe("PlanIntro text.Stepsfirst bold stepsecond stepRollbackDrop the table.");
    const intro = root.querySelector("p")!.firstChild!;
    expect(textOffsetOf(root, intro, 6)).toBe(10);
    expect(textOffsetOf(root, root, 1)).toBe(4);
    expect(textOffsetOf(root, root, root.childNodes.length)).toBe(textOf(root).length);
    expect(textOffsetOf(root, document.body, 0)).toBeNull();
  });

  it("builds an anchor from a selection across inline elements, with the nearest heading path", () => {
    const root = render(HTML);
    const li = root.querySelectorAll("li")[0]!;
    const range = document.createRange();
    range.setStart(li.firstChild!, 2);
    range.setEnd(li.lastChild!, 3);
    const found = anchorOfRange(root, range, elementsOf(root), headings)!;
    expect(found.anchor.exact).toBe("rst bold st");
    expect(found.anchor.prefix).toBe("PlanIntro text.Stepsfi");
    expect(found.anchor.suffix).toBe("epsecond stepRollbackDrop the ta");
    expect(found.headingPath).toBe("Plan > Steps");
    const drop = root.querySelector("h3 ~ p")!.firstChild!;
    const second = document.createRange();
    second.setStart(drop, 0);
    second.setEnd(drop, 4);
    expect(anchorOfRange(root, second, elementsOf(root), headings)!.headingPath).toBe("Plan > Steps > Rollback");
    const outside = document.createRange();
    outside.selectNodeContents(document.body);
    expect(anchorOfRange(root, outside, elementsOf(root), headings)).toBeNull();
    expect(anchorOfRange(root, document.createRange(), elementsOf(root), headings)).toBeNull();
  });

  it("takes a selection inside a heading as that heading's path and has none before the first heading", () => {
    const root = render("<p>Preface.</p><h2>Alpha</h2><p>Text.</p>");
    const parsed = parseHeadings("Preface.\n\n## Alpha\n\nText.\n");
    expect(headingPathAt(elementsOf(root), parsed, root.querySelector("h2")!.firstChild!)).toBe("Alpha");
    expect(headingPathAt(elementsOf(root), parsed, root.querySelector("p")!.firstChild!)).toBeNull();
    expect(headingPathAt([null], parsed, root.querySelector("p")!)).toBeNull();
  });

  it("turns a resolved span back into a DOM range", () => {
    const root = render(HTML);
    const text = textOf(root);
    const span = resolveAnchor(text, { exact: "first bold step", prefix: "", suffix: "" })!;
    expect(rangeOfSpan(root, span)!.toString()).toBe("first bold step");
    expect(rangeOfSpan(root, { start: 0, end: 4 })!.toString()).toBe("Plan");
    expect(rangeOfSpan(root, { start: 5, end: 9999 })).toBeNull();
  });

  it("leaves deleted text and controls out of the plain text and refuses a selection that reaches into them", () => {
    const root = render('<p>Keep this <del data-wb-no-anchor="">removed words</del> and that.</p><button data-wb-no-anchor="">Expand</button><p>Last line.</p>');
    expect(textOf(root)).toBe("Keep this  and that.Last line.");
    const first = root.querySelector("p")!;
    const inside = document.createRange();
    inside.setStart(first.firstChild!, 0);
    inside.setEnd(first.lastChild!, 5);
    expect(anchorOfRange(root, inside, [], [])).toBeNull();
    const clean = document.createRange();
    clean.setStart(first.lastChild!, 1);
    clean.setEnd(first.lastChild!, 5);
    expect(anchorOfRange(root, clean, [], [])?.anchor.exact).toBe("and");
    const last = root.querySelectorAll("p")[1]!.firstChild!;
    const span = rangeOfSpan(root, { start: 20, end: 24 })!;
    expect(span.startContainer).toBe(last);
    const control = document.createRange();
    control.selectNodeContents(root.querySelector("button")!);
    expect(anchorOfRange(root, control, [], [])).toBeNull();
  });

  describe("mapping a placed passage onto a page that renders the text differently", () => {
    const folded = (text: string) => text.replace(/[^\p{L}\p{N}\p{M}]/gu, "");
    const quote = (text: string, word: string, nth = 0) => {
      let at = -1;
      for (let n = 0; n <= nth; n++) at = text.indexOf(word, at + 1);
      const start = folded(text.slice(0, at)).length;
      return { from: start, to: start + folded(word).length };
    };

    it("carries the position over when the page shows the same text", () => {
      const text = "one two one three";
      const { from, to } = quote(text, "one", 1);
      const range = rangeOfFolded(render(`<p>one two <b>one</b> three</p>`), folded(text), from, to);
      expect(range?.toString()).toBe("one");
      expect(range?.startContainer.parentElement?.tagName).toBe("B");
    });

    it("finds a passage by its intact surroundings when the text differs elsewhere, from either one side or both", () => {
      const projection = "Intro text here. Alpha beta gamma delta. Later: one needle here, then more words follow after it ends well enough.";
      const needle = quote(projection, "needle");
      // The start differs (an autolink rendered); the sentence around the needle is intact on both sides.
      const both = rangeOfFolded(render("<p>Intro https://example.com/page text here. Alpha beta gamma delta. Later: one <i>needle</i> here, then more words follow after it ends well enough.</p>"), folded(projection), needle.from, needle.to);
      expect(both?.toString()).toBe("needle");
      // Only the text before the passage is intact: the end differs.
      const beforeOnly = rangeOfFolded(render("<p>Intro text here. Alpha beta gamma delta. Later: one needle here, then something else entirely.</p>"), folded(projection), needle.from, needle.to);
      expect(beforeOnly?.toString()).toBe("needle");
      // Only the text after it is intact: the start differs.
      const afterOnly = rangeOfFolded(render("<p>A different opening altogether, one needle here, then more words follow after it ends well enough.</p>"), folded(projection), needle.from, needle.to);
      expect(afterOnly?.toString()).toBe("needle");
    });

    it("maps nothing for a repeated passage when the page has as many occurrences but none with the passage's own surroundings", () => {
      // The projection has the quote twice; the page also twice, but one occurrence was dropped from the rendering and another added elsewhere.
      const projection = "AAAA qq BBBB. CCCC qq DDDD.";
      const second = quote(projection, "qq", 1);
      const page = render("<p>AAAA qq XXXX. YYYY qq ZZZZ.</p>");
      expect(folded(page.textContent!).match(/qq/g)).toHaveLength(2);
      expect(rangeOfFolded(page, folded(projection), second.from, second.to)).toBeNull();
      // The first occurrence keeps its intact start on the page, and that start picks out one occurrence in both texts: that is evidence.
      const first = quote(projection, "qq", 0);
      const range = rangeOfFolded(page, folded(projection), first.from, first.to);
      expect(range?.toString()).toBe("qq");
      expect(range?.startOffset).toBe("AAAA ".length);
    });

    it("maps nothing when two kinds of evidence point at different places", () => {
      const projection = "AAAA qq BBBB. CCCC qq DDDD.";
      const first = quote(projection, "qq", 0);
      // The text before the first occurrence is intact on the page at the first one; the text after it is intact only at the second one.
      const page = render("<p>AAAA qq XXXX. EEEE qq BBBB. CCCC qq DDDD.</p>");
      expect(rangeOfFolded(page, folded(projection), first.from, first.to)).toBeNull();
    });
  });
});
