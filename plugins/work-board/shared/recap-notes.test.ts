import { describe, expect, it } from "vitest";
import { FEEDBACK_QUOTE_MAX } from "./plan-notes";
import { buildRecapNotesBlock, RECAP_NOTICE_BODY_MAX, RECAP_NOTICE_NOTES_MAX, type RecapNoteLike } from "./recap-notes";

const note = (number: number, fields: Partial<RecapNoteLike> = {}): RecapNoteLike => ({ number, kind: "comment", exact: "one table", prefix: "", suffix: "", madeOnRevision: 1, body: "Why one?", state: "sent", sentInRevision: 1, ...fields });

describe("buildRecapNotesBlock", () => {
  it("builds the command from the card key and never edits a quote or a text that contains KEY", () => {
    const long = `API KEY ${"x".repeat(RECAP_NOTICE_BODY_MAX + 100)}`;
    const text = buildRecapNotesBlock({ taskKey: "EXA-7", revision: 3, notes: [{ note: note(1, { exact: "the API KEY lives here", body: long }), placement: "anchored" }] });
    expect(text).toContain("> the API KEY lives here");
    expect(text).toContain("API KEY xxx");
    expect(text).toContain("(cut; the full text: bb work-board plan recap-notes EXA-7)");
    expect(text).not.toContain("recap-notes KEY");
  });

  it("cuts and summarizes for a notification, and prints every note whole for the CLI", () => {
    const quote = `start ${"q".repeat(FEEDBACK_QUOTE_MAX + 50)} end`;
    const body = `${"b".repeat(RECAP_NOTICE_BODY_MAX + 300)} tail`;
    const notes = Array.from({ length: 6 }, (_, index) => ({ note: note(index + 1, { exact: quote, body }), placement: "anchored" as const }));
    const bounded = buildRecapNotesBlock({ taskKey: "EXA-7", revision: 2, notes });
    expect(bounded.length).toBeLessThan(RECAP_NOTICE_NOTES_MAX + 1200);
    expect(bounded).not.toContain("tail");
    expect(bounded).toContain("more not shown here");
    expect(bounded).toContain("`bb work-board plan recap-notes EXA-7`");
    const full = buildRecapNotesBlock({ taskKey: "EXA-7", revision: 2, notes, full: true });
    expect(full.match(/ tail/g)).toHaveLength(6);
    expect(full.match(new RegExp(`> ${quote}`, "g"))).toHaveLength(6);
    expect(full).not.toContain("cut;");
    expect(full).not.toContain("more not shown here");
  });
});
