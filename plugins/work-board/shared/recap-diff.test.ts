import { describe, expect, it } from "vitest";
import { diffRecap, recapBlocks, recapChanged } from "./recap-diff";

const kinds = (before: string, after: string) => diffRecap(before, after).map((part) => `${part.kind}:${part.text}`);

describe("recap diff", () => {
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
