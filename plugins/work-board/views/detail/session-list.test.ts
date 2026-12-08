import { describe, expect, it } from "vitest";
import { entryThreads, planSessions, shortTitle, type ListedThread } from "./session-list.js";

const thread = (id: string, over: Partial<ListedThread> = {}): ListedThread => ({ threadId: id, title: `Title ${id}`, role: "reader", historicalLead: false, liveStatus: "idle", ...over });
const ids = (entries: ReturnType<typeof planSessions>["priority"]) => entries.map((entry) => (entry.type === "group" ? `[${entry.members.map((m) => m.threadId).join(",")}]` : entry.thread.threadId));

describe("shortTitle", () => {
  const names = ["Reader", "reader"];
  it.each([
    ["EXA-12 Reader: Inspect logs", "Inspect logs"],
    ["EXA-12 reader:Inspect logs", "Inspect logs"],
    ["EXA-12 · Reader · Inspect logs", "Inspect logs"],
    ["EXA-12 Reader — Inspect logs", "Inspect logs"],
    ["EXA-12 Reader - Inspect logs", "Inspect logs"],
    ["EXA-12   Reader: Inspect logs", "Inspect logs"],
  ])("drops the card key and the row's own role from %j", (title, expected) => expect(shortTitle(title, "EXA-12", names)).toBe(expected));

  it.each([
    ["a longer key that merely starts with this one", "EXA-123 Reader: Inspect logs"],
    ["another card's key", "EXA-7 Reader: Inspect logs"],
    ["a role the row does not hold", "EXA-12 Critic: Inspect logs"],
    ["a different case of the role", "EXA-12 READER: Inspect logs"],
    ["a role with no separator after it", "EXA-12 Readers Inspect logs"],
    ["a key with no separator after it", "EXA-12: Reader: Inspect logs"],
    ["nothing left after the role", "EXA-12 Reader:"],
    ["only the key", "EXA-12 Inspect logs"],
    ["the role without the key", "Reader: Inspect logs"],
  ])("keeps the title for %s", (_, title) => expect(shortTitle(title, "EXA-12", names)).toBe(title));

  it("keeps every title when the row has no role to match", () => expect(shortTitle("EXA-12 Reader: Inspect logs", "EXA-12", [])).toBe("EXA-12 Reader: Inspect logs"));
});

describe("planSessions", () => {
  it("puts the current lead first, then attention rows in their order, and leaves idle and completed ones hidden", () => {
    const plan = planSessions([
      thread("idle1", { liveStatus: "idle", title: "A" }),
      thread("work", { liveStatus: "working", title: "B" }),
      thread("lead", { role: "lead", liveStatus: "completed", title: "C" }),
      thread("none", { role: null, liveStatus: "completed", title: "D" }),
      thread("fail", { liveStatus: "failed", title: "E" }),
      thread("start", { liveStatus: "starting", title: "F" }),
      thread("done", { liveStatus: "completed", title: "G" }),
    ]);
    expect(plan.lead?.threadId).toBe("lead");
    expect(ids(plan.priority)).toEqual(["work", "none", "fail", "start"]);
    expect(ids(plan.hidden)).toEqual(["idle1", "done"]);
  });

  it("does not take a former lead for the current one", () => {
    const plan = planSessions([thread("old", { role: "lead", historicalLead: true, title: "Old" })]);
    expect(plan.lead).toBeUndefined();
    expect(ids(plan.hidden)).toEqual(["old"]);
  });

  it("counts every linked session, the working and the failed ones", () => {
    const plan = planSessions([thread("a", { liveStatus: "working" }), thread("b", { liveStatus: "starting" }), thread("c", { liveStatus: "failed" }), thread("d", { liveStatus: "failed" }), thread("e")]);
    expect([plan.total, plan.working, plan.failed]).toEqual([5, 1, 2]);
  });

  it("groups only an exact match of role and original title, in the position of its first member", () => {
    const plan = planSessions([
      thread("a", { title: "EXA-1 Reader: Same" }),
      thread("x", { title: "Other", liveStatus: "working" }),
      thread("b", { title: "EXA-1 Reader: Same" }),
      thread("c", { title: "Same", role: "reader" }), // the same short name, another original title
      thread("d", { title: "EXA-1 Reader: Same", role: "critic" }), // another role
    ]);
    expect(ids(plan.priority)).toEqual(["x"]);
    expect(ids(plan.hidden)).toEqual(["[a,b]", "c", "d"]);
  });

  it("never groups role-less sessions, empty titles or a single session", () => {
    const plan = planSessions([thread("a", { role: null }), thread("b", { role: null }), thread("c", { title: "" }), thread("d", { title: "" }), thread("e", { title: "Solo" })]);
    expect(ids(plan.priority)).toEqual(["a", "b"]);
    expect(ids(plan.hidden)).toEqual(["c", "d", "e"]);
  });

  it("keeps the current lead out of its group", () => {
    const plan = planSessions([thread("l", { role: "lead", title: "Same" }), thread("a", { role: "lead", historicalLead: true, title: "Same" }), thread("b", { role: "lead", historicalLead: true, title: "Same" })]);
    expect(plan.lead?.threadId).toBe("l");
    expect(ids(plan.hidden)).toEqual(["[a,b]"]);
  });

  it("shows a group at once when any member needs attention, and keeps every member in it", () => {
    const plan = planSessions([thread("a", { title: "S" }), thread("b", { title: "S", liveStatus: "failed" }), thread("c", { title: "S" })]);
    expect(ids(plan.priority)).toEqual(["[a,b,c]"]);
    expect(plan.hidden).toEqual([]);
    expect(entryThreads(plan.priority[0]!)).toHaveLength(3);
  });

  it("keeps a pinned entry among the rows shown at once after it went idle", () => {
    const threads = [thread("a", { title: "A" }), thread("b", { title: "B" })];
    expect(ids(planSessions(threads).priority)).toEqual([]);
    expect(ids(planSessions(threads, { id: "b", pinned: true }).priority)).toEqual(["b"]);
  });

  it("keeps a pinned group, by its id and not by a member, among the rows shown at once", () => {
    const threads = [thread("a", { title: "S" }), thread("b", { title: "S" }), thread("c", { title: "C" })];
    const group = planSessions(threads).hidden[0]!;
    expect(group.type).toBe("group");
    expect(ids(planSessions(threads, { id: "a", pinned: true }).priority)).toEqual([]);
    expect(ids(planSessions(threads, { id: (group as { id: string }).id, pinned: true }).priority)).toEqual(["[a,b]"]);
  });

  it("keeps an unpinned entry behind the disclosure while it has focus, even when it needs attention", () => {
    const threads = [thread("a", { title: "A", liveStatus: "working" }), thread("b", { title: "B" })];
    expect(ids(planSessions(threads).priority)).toEqual(["a"]);
    const held = planSessions(threads, { id: "a", pinned: false });
    expect(ids(held.priority)).toEqual([]);
    expect(ids(held.hidden)).toEqual(["a", "b"]);
  });
});
