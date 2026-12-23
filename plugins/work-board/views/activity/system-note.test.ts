import { describe, expect, it } from "vitest";
import { noteTime, sessionSegments, systemNote, systemText } from "./system-note";

const a = { id: "11111111-1111-4111-8111-111111111111", text: "First", checked: false };
const b = { id: "22222222-2222-4222-8222-222222222222", text: "Second", checked: false };
const c = { id: "33333333-3333-4333-8333-333333333333", text: "Third", checked: false };
const lists = (operation: string, before: object[], after: object[]) => `Definition of done ${operation} by You: ${JSON.stringify(before)} → ${JSON.stringify(after)}`;
const note = (body: string, subject?: string) => systemNote({ body, subject, authorName: "You" });
const prompt = "Does the menu show the reason of the last change?";

const rows: Array<[string, string, string, string | undefined, object]> = [
  ["created", 'Definition of done created by You: ["First","Second","Third"]', 'Definition of done created by You: ["First","Second","Third"]', undefined,
    { text: "Definition of done created, 3 items", actor: "You" }],
  ["edit", lists("edit", [a, b], [{ ...a, text: "New" }, b]), `Definition of done edit by You: item 1 ${a.id} "First" → "New"`, undefined,
    { text: "Definition of done, item 1 changed", actor: "You", lines: [{ text: "First", removed: true }, { text: "New" }] }],
  ["add", lists("add", [a, b], [a, b, c]), `Definition of done add by You: item 3 ${c.id} "Third"`, undefined,
    { text: "Definition of done, item 3 added", actor: "You", lines: [{ text: "Third" }] }],
  ["remove", lists("remove", [a, b, c], [a, c]), `Definition of done remove by You: item 2 ${b.id} "Second"`, undefined,
    { text: "Definition of done, item 2 removed", actor: "You", lines: [{ text: "Second", removed: true }] }],
  ["reorder", lists("reorder", [a, b, c], [a, c, b]), "Definition of done reorder by You: items 1, 3, 2", undefined,
    { text: "Definition of done, items reordered: 1, 3, 2", actor: "You" }],
  ["checked", `Definition of done checked by You: item ${a.id} "First"; evidence: https://example.com/p`, `Definition of done checked by You: item 1 ${a.id}; evidence: https://example.com/p`, "First",
    { text: "«First»", actor: "You", done: true, evidence: { href: "https://example.com/p" } }],
  ["unchecked", `Definition of done unchecked by You: item ${a.id} "First"; reason: Retry`, `Definition of done unchecked by You: item 1 ${a.id}; reason: Retry`, "First",
    { text: "«First» unchecked", actor: "You", lines: [{ text: "Retry" }] }],
  ["invalidated", `Definition of done evidence invalidated by You: item ${a.id} text changed`, `Definition of done evidence invalidated by You: item ${a.id} text changed`, undefined,
    { text: "Definition of done, evidence no longer counts: the item text changed", actor: "You" }],
  ["override", "Definition of done override by You: accepted", "Definition of done override by You: accepted", undefined,
    { text: "Definition of done override", actor: "You", lines: [{ text: "accepted" }] }],
  ["question revised", "Question revised (revision 2): Which share?\nA new decision is required; the previous answer is retained in question history.", "Question revised (revision 2): Which share?", undefined,
    { text: "Question revised, revision 2: «Which share?»", actor: "You" }],
  ["question withdrawn", "Question withdrawn by You: Which share? — Reason: Replaced", "Question withdrawn by You (revision 2): Which share? — Reason: Replaced", undefined,
    { text: "Question withdrawn: «Which share?»", actor: "You", lines: [{ text: "Replaced", muted: true }] }],
  ["smoke test", `Smoke test for check 01ABC rev 1 (${prompt}): PASS: opened.`, "Smoke test for check 01ABC rev 1: PASS: opened.", prompt,
    { text: `Smoke test of the check «${prompt}» passed`, details: "PASS: opened." }],
];

describe("system notes", () => {
  it.each(rows)("shows the %s note the same from the old and the new text, without JSON or ids", (_name, old, fresh, subject, shown) => {
    expect(note(old)).toEqual(shown);
    expect(note(fresh, subject)).toEqual(shown);
    expect(JSON.stringify(shown)).not.toMatch(/11111111|22222222|33333333|thr_|\{\\"id/);
  });

  it("states a result only for a leading PASS", () => {
    expect(note("Smoke test for check 01ABC rev 1: The page failed to PASS.")?.text).toBe("Smoke test of a check");
  });

  it("reads an old prompt excerpt of full length that holds the separator itself", () => {
    const excerpt = `Is it (a): ${"x".repeat(100)}`.slice(0, 100);
    expect(note(`Smoke test for check 01ABC rev 1 (${excerpt}): PASS`)?.details).toBe("PASS");
  });

  it("splits an old smoke note by its saved prompt when a short prompt holds the separator", () => {
    const linked = "[Screenshot](https://example.com): Does the menu show the reason?";
    expect(note(`Smoke test for check 01ABC rev 1 (${linked}): PASS: opened the menu.`, linked))
      .toEqual({ text: "Smoke test of the check «Screenshot: Does the menu show the reason?» passed", details: "PASS: opened the menu." });
  });

  it("names an old smoke note by the saved prompt when the excerpt cuts a link", () => {
    const linked = `[Open preview and check the title.](https://example.com/${"x".repeat(100)})`;
    expect(note(`Smoke test for check 01ABC rev 1 (${linked.slice(0, 100)}): PASS`, linked)?.text)
      .toBe("Smoke test of the check «Open preview and check the title.» passed");
  });

  it("reduces a link whose target holds parentheses to its label", () => {
    expect(note("Question revised (revision 2): Does [the preview](https://example.com/a(b)/end) show the title?")?.text)
      .toBe("Question revised, revision 2: «Does the preview show the title?»");
  });

  it("splits a short old smoke note at its own closing parenthesis when the question is gone", () => {
    expect(note("Smoke test for check 01ABC rev 1 (Does [the preview](https://example.com): show the title?): PASS: the title matched."))
      .toEqual({ text: "Smoke test of the check «Does the preview: show the title?» passed", details: "PASS: the title matched." });
  });

  it("states no result for a heading that only starts with PASS", () => {
    const verdict = (text: string) => note(`Smoke test for check 01ABC rev 1: ${text}`)?.text;
    expect(verdict("PASS/FAIL: FAIL, panel never opened.")).toBe("Smoke test of a check");
    expect(verdict("PASS / FAIL: FAIL, panel never opened.")).toBe("Smoke test of a check");
    expect(verdict("PASS: the panel opened.")).toBe("Smoke test of a check passed");
  });

  it("uses a 24-hour clock in a 12-hour locale, today and on other days", () => {
    const at = new Date(2026, 6, 15, 16, 33).toISOString();
    expect(noteTime(at, new Date(2026, 6, 15, 18).getTime(), "en-US")).toBe("16:33");
    expect(noteTime(at, new Date(2026, 6, 17).getTime(), "en-US")).toBe("07/15/2026, 16:33");
  });

  it("names a mark by its number without a subject", () => {
    expect(note(`Definition of done checked by You: item 2 ${a.id}; evidence: 01ABC`)).toMatchObject({ text: "item 2", evidence: { commentId: "01ABC" } });
  });

  it("leaves a note it cannot read as stored text", () => {
    expect(note("Definition of done edit by You: [broken")).toBeNull();
    expect(note("Status changed by You")).toBeNull();
  });

  it("drops only the tail that says the manager was not told", () => {
    const line = "Scope change saved on approved plan v1 by You: Add the report (section, Risks).";
    expect(systemText(`${line} Manager: none · none`)).toBe(line);
    expect(systemText(`${line} Manager: none · disabled (manager was not told: the project turned these notices off)`)).toBe(line);
    for (const kept of [`${line} Manager: none · failed: no answer`, `${line} Manager: thr_example · told`]) expect(systemText(kept)).toBe(kept);
  });

  it("cuts a line at every form of a session reference", () => {
    expect(sessionSegments("@thread:thr_a, agent (thr_b) for the owner, thr_c")).toEqual([{ threadId: "thr_a" }, ", ", { threadId: "thr_b" }, " for the owner, ", { threadId: "thr_c" }]);
  });
});
