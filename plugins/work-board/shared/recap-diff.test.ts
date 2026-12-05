import { describe, expect, it } from "vitest";
import { analyzeRecapBlocks, diffRecap, recapBlocks, recapChanged, recapRenderText } from "./recap-diff";

const kinds = (before: string, after: string) => diffRecap(before, after).map((part) => `${part.kind}:${part.text}`);

describe("recap diff", () => {
  it("aligns five rewritten paragraphs around an unrelated insertion", () => {
    const old = ["Amber birds gather near the river.", "Blue ships cross the open ocean.", "Green gardens grow beside the school.", "Silver trains arrive at the station.", "Golden leaves cover the quiet path."];
    const current = ["Amber birds now gather by the river.", "Blue ships still cross the wide ocean.", "A separate unrelated announcement appears here.", "Green gardens now grow near the school.", "Silver trains regularly arrive at the station.", "Golden leaves now cover the winding path."];
    expect(analyzeRecapBlocks(old.join("\n\n"), current.join("\n\n")).matches.map(({ oldIndex, newIndex }) => [oldIndex, newIndex])).toEqual([[0, 0], [1, 1], [2, 3], [3, 4], [4, 5]]);
    expect(diffRecap(old.join("\n\n"), current.join("\n\n")).filter((part) => part.kind === "mixed")).toHaveLength(5);
  });

  it("keeps heavy rewrites as pairs and handles headings, lists and Unicode", () => {
    expect(diffRecap("Red blue green first second third.", "Red blue green fourth fifth sixth seventh eighth.").map((p) => p.kind)).toEqual(["removed", "added"]);
    expect(diffRecap("## Café opens early today\n\n- Bright stars shine tonight", "## Café opens later today\n\n- Bright stars glow tonight").map((p) => p.kind)).toEqual(["mixed", "mixed"]);
    expect(diffRecap("A [linked example](https://example.com) stays visible.", "A [linked example](https://example.com) remains visible.").map((p) => p.kind)).toEqual(["removed", "added"]);
  });
  it("pairs a full reword paragraph by paragraph, old block then its new version", () => {
    const old = ["The team ships the report every Monday morning after review.", "Our server stores each upload in the shared archive for thirty days.", "Nightly jobs rebuild the search index once the queue is empty.", "Support answers the most common questions within one business day.", "Owners approve every budget change before the quarter starts."];
    const current = ["Every Monday the report goes out once the team finishes review.", "Each upload stays for thirty days in the archive our server shares.", "Once the queue is empty the search index gets rebuilt by nightly jobs.", "Within one business day support replies to the questions people ask most.", "Before the quarter starts every budget change needs approval from owners."];
    const parts = diffRecap(old.join("\n\n"), current.join("\n\n"));
    expect(parts.map((part) => part.kind)).toEqual(Array(5).fill(["removed", "added"]).flat());
    parts.forEach((part, i) => expect(part.text).toBe((i % 2 ? current : old)[i >> 1]));
  });

  it("renders a light edit inline, keeping the current text in the part", () => {
    const [part, ...rest] = diffRecap("Nightly jobs rebuild the search index once the queue is empty.", "Nightly jobs rebuild the search index once the queue is drained.");
    expect(rest).toEqual([]);
    expect(part).toMatchObject({ kind: "mixed", text: "Nightly jobs rebuild the search index once the queue is drained.", syntax: { kind: "paragraph" } });
    expect(part!.runs).toEqual([{ kind: "same", text: "Nightly jobs rebuild the search index once the queue is " }, { kind: "removed", text: "empty" }, { kind: "added", text: "drained" }, { kind: "same", text: "." }]);
    expect(part!.runs!.filter((run) => run.kind !== "removed").map((run) => run.text).join("")).toBe(part!.text);
  });

  it("keeps the whitespace around a deleted or inserted word, so the current text is exactly the same and added runs", () => {
    const projection = (before: string, after: string) => {
      const [part, ...rest] = diffRecap(before, after);
      expect(rest).toEqual([]);
      expect(part!.kind).toBe("mixed");
      const runs = part!.runs!;
      expect(runs.filter((run) => run.kind !== "removed").map((run) => run.text).join("")).toBe(part!.text);
      expect(runs.filter((run) => run.kind !== "added").map((run) => run.text).join("")).toBe(before);
      return runs;
    };
    projection("The big red dog barks loudly at every passing car.", "The red dog barks loudly at every passing car.");
    projection("The red dog barks loudly at every passing car.", "The big red dog barks loudly at every passing car.");
    projection("The red dog, barks loudly at every passing car.", "The red dog barks loudly at every passing car.");
    projection("The red dog barks loudly at every passing car now.", "The red dog barks loudly at every passing car.");
    // A pure interior deletion bordered by spaces and a separate insertion in the same paragraph.
    const both = projection("The old red dog barks loudly at every passing car.", "The red dog barks very loudly at every passing car.");
    expect(both.filter((run) => run.kind === "removed").map((run) => run.text.trim())).toEqual(["old"]);
    expect(both.filter((run) => run.kind === "added").map((run) => run.text.trim())).toEqual(["very"]);
    // No run starts or ends with a doubled space where a word left.
    projection("The red  big dog barks loudly at every passing car.", "The red dog barks loudly at every passing car.").forEach((run) => expect(run.text).not.toMatch(/ {3}/));
  });

  it("renders only text that is plain in Markdown inline", () => {
    for (const body of ["Contact the owner at name@example.com about it today.", "Open www.example.com for the report today.", "Use the `report` command for the report today.", "The *report* ships every Monday morning today.", "See the [report](https://example.com) every Monday morning today."]) {
      expect(diffRecap(body, body.replace("today.", "tomorrow.")).map((part) => part.kind)).toEqual(["removed", "added"]);
    }
  });

  it("does not pair an inserted or deleted paragraph with its neighbours", () => {
    const a = "The report ships every Monday morning after the review.", b = "Support answers common questions within one business day.";
    const unrelated = "Parking permits renew in the spring.";
    expect(kinds(`${a}\n\n${b}`, `${a}\n\n${unrelated}\n\n${b}`)).toEqual([`same:${a}`, `added:${unrelated}`, `same:${b}`]);
    expect(kinds(`${a}\n\n${unrelated}\n\n${b}`, `${a}\n\n${b}`)).toEqual([`same:${a}`, `removed:${unrelated}`, `same:${b}`]);
    // A rewrite beside an insertion still pairs with its own old text, not with the new paragraph.
    const parts = diffRecap(`${a}\n\n${b}`, `${unrelated}\n\n${a.replace("Monday", "Friday")}\n\n${b}`);
    expect(parts.map((part) => part.kind)).toEqual(["added", "mixed", "same"]);
  });

  it("numbers a mixed ordered item by its place in the current list, whatever number each item is written with", () => {
    const starts = (before: string, after: string) => diffRecap(before, after).filter((part) => part.kind === "mixed").map((part) => part.syntax);
    const item = (marker: string, word: string) => `${marker} Check the release notes ${word} before the meeting starts`;
    // Every item written `1.`: Markdown shows 1, 2, 3, and so does each rewritten item.
    expect(starts(["one", "two", "three"].map((w) => item("1.", w)).join("\n"), ["uno", "dos", "tres"].map((w) => item("1.", w)).join("\n")))
      .toEqual([{ kind: "ordered", start: 1 }, { kind: "ordered", start: 2 }, { kind: "ordered", start: 3 }]);
    // An unchanged item and a loose list still count; only the first marker sets the base.
    expect(starts(`${item("3.", "one")}\n\n${item("9.", "two")}\n\n${item("9.", "three")}`, `${item("3.", "one")}\n\n${item("9.", "twice")}\n\n${item("9.", "thrice")}`))
      .toEqual([{ kind: "ordered", start: 4 }, { kind: "ordered", start: 5 }]);
    // A paragraph or another delimiter starts a new list.
    expect(starts(`${item("1.", "a")}\n\nBreak here.\n\n${item("1.", "b")}\n${item("1)", "c")}`, `${item("1.", "x")}\n\nBreak here.\n\n${item("1.", "y")}\n${item("1)", "z")}`))
      .toEqual([{ kind: "ordered", start: 1 }, { kind: "ordered", start: 1 }, { kind: "ordered", start: 1 }]);
  });

  it("keeps the list place of every ordered fragment: unchanged, added and removed parts render from their own ordinal, with their text as written", () => {
    const item = (word: string) => `1. Check the release notes ${word} before the meeting starts`;
    const list = (...words: string[]) => words.map(item).join("\n");
    const light = diffRecap(list("one", "two", "three"), list("one", "twice", "three"));
    expect(light.map((part) => [part.kind, part.listStart, recapRenderText(part).slice(0, 2)])).toEqual([["same", undefined, "1."], ["mixed", undefined, "1."], ["same", 3, "3."]]);
    expect(light[2]!.text).toBe(item("three"));
    // A heavy rewrite of item 2 stays an old/new pair, and each fragment starts at 2.
    const heavy = diffRecap(`${item("one")}\n${"1. Alpha beta gamma delta epsilon zeta"}\n${item("three")}`, `${item("one")}\n${"1. Quick brown foxes jump over lazy dogs"}\n${item("three")}`);
    expect(heavy.map((part) => [part.kind, part.listStart])).toEqual([["same", undefined], ["removed", 2], ["added", 2], ["same", 3]]);
    // An added item after an unchanged one, and a first-item fragment that needs no override.
    expect(diffRecap(list("one"), list("one", "two")).map((part) => [part.kind, part.listStart])).toEqual([["same", undefined], ["added", 2]]);
    expect(recapRenderText({ text: "- bullet", listStart: undefined })).toBe("- bullet");
  });

  it("does not pair across kinds: a heading level, a list family or a code fence", () => {
    expect(diffRecap("# Release notes for the week", "## Release notes for the week").map((p) => p.kind)).toEqual(["removed", "added"]);
    expect(diffRecap("- Release notes for the week", "1. Release notes for the week").map((p) => p.kind)).toEqual(["removed", "added"]);
    expect(diffRecap("```\nrelease notes for the week\n```", "Release notes for the week").map((p) => p.kind)).toEqual(["removed", "added"]);
    const heading = diffRecap("### Release notes for week one", "### Release notes for week two")[0]!;
    expect(heading).toMatchObject({ kind: "mixed", syntax: { kind: "heading", level: 3 } });
    expect(diffRecap("3. Check the release notes today", "3. Check the release notes tomorrow")[0]).toMatchObject({ kind: "mixed", syntax: { kind: "ordered", start: 3 } });
  });

  it("keeps order when blocks are shuffled or repeated", () => {
    const x = "Alpha beta gamma delta epsilon zeta.", y = "Alpha beta gamma delta epsilon eta.";
    const { matches } = analyzeRecapBlocks(`${x}\n\n${y}`, `${y}\n\n${x}`);
    // No crossing pairs: at most one block of each is matched, and the matches rise on both sides.
    matches.forEach((m, i) => { if (i) expect(m.oldIndex).toBeGreaterThan(matches[i - 1]!.oldIndex), expect(m.newIndex).toBeGreaterThan(matches[i - 1]!.newIndex); });
    const same = "Alpha beta gamma delta epsilon.";
    expect(diffRecap(`${same}\n\n${same}`, `${same}\n\n${same}\n\n${same}`).map((p) => p.kind)).toEqual(["same", "added"]);
  });

  it("reports the block budget: false for an ordinary comparison and at 256 × 256 cells, true just above it", () => {
    const blocks = (count: number, suffix: string) => Array.from({ length: count }, (_, i) => `Entry ${i} alpha beta gamma ${suffix}`).join("\n\n");
    expect(analyzeRecapBlocks("One short paragraph here.", "Another short paragraph here.").budgetExhausted).toBe(false);
    expect(analyzeRecapBlocks(blocks(256, "one"), blocks(256, "two")).budgetExhausted).toBe(false);
    const over = analyzeRecapBlocks(blocks(257, "one"), blocks(256, "two"));
    expect(over.budgetExhausted).toBe(true);
    expect(over.matches).toEqual([]);
    // An exact match outside the oversized stretch is still reported.
    expect(analyzeRecapBlocks(`Same.\n\n${blocks(257, "one")}`, `Same.\n\n${blocks(256, "two")}`).matches).toEqual([{ oldIndex: 0, newIndex: 0, score: 1, exact: true }]);
  });

  it("falls back to an old/new pair when a work budget is exhausted", () => {
    const many = (suffix: string) => Array.from({ length: 260 }, (_, i) => `Entry ${i} alpha beta gamma ${suffix}`).join("\n\n");
    expect(analyzeRecapBlocks(many("one"), many("two")).matches).toEqual([]);
    const sep = "Divider text that stays the same.";
    const stretch = (word: string) => Array.from({ length: 700 }, (_, i) => `Entry number ${i} says the quick brown fox ${word} over the lazy dog.\n\n${sep}`).join("\n\n");
    const mixed = diffRecap(stretch("jumps"), stretch("hops")).filter((p) => p.kind === "mixed").length;
    expect(mixed).toBeGreaterThan(0);
    expect(mixed).toBeLessThan(700);
  });

  it("splits headings, list items, fenced code and paragraphs into blocks", () => {
    const text = "# Title\n\nA paragraph\nover two lines.\n\n- one\n- two\n  continued\n\n```sh\n\nnot a heading\n# nor this\n```\n\nEnd.";
    expect(recapBlocks(text).map((block) => block.text)).toEqual(["# Title", "A paragraph\nover two lines.", "- one", "- two\n  continued", "```sh\n\nnot a heading\n# nor this\n```", "End."]);
  });

  it("reports no change for equal text however it is wrapped", () => {
    expect(recapChanged(diffRecap("One\n\nTwo", "One\n\n\nTwo\n"))).toBe(false);
    expect(recapChanged(diffRecap("One  two", "One two"))).toBe(false);
  });

  it("marks one rewritten block as removed then added and keeps the rest unchanged", () => {
    expect(kinds("# R\n\nOne.\n\nTwo.", "# R\n\nOne!\n\nTwo.")).toEqual(["same:# R", "removed:One.", "added:One!", "same:Two."]);
  });

  it("shows one diff against the baseline whatever came in between", () => {
    expect(kinds("- a\n- b", "- a\n- c\n- d")).toEqual(["same:- a", "removed:- b", "added:- c\n- d"]);
  });

  it("keeps a changed code fence whole", () => {
    expect(kinds("```\nx\n```", "```\ny\n```")).toEqual(["removed:```\nx\n```", "added:```\ny\n```"]);
  });
});
