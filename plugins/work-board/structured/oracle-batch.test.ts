import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createFakeThreads, setup } from "../attention/fixtures";
import { ORACLE_ANSWER_INSTRUCTIONS, ORACLE_ANSWER_TOOL, ORACLE_PREFIX, dispatchOracle, rebuildSnapshot, returnToOwner } from "./oracle";
import { ORACLE_BLOCK_SEPARATOR, ORACLE_HEADER, ORACLE_MARKER_LINE, ORACLE_OPINION_INSTRUCTIONS, mergeOracleBlock, parseOracleEnvelope, serializeOracleEnvelope } from "./oracle-batch";
import { registerOracleAnswerTool } from "./oracle-tool";

const ORACLE = "thr_oracle";
const TRACKER_BB = "proj_example";
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map(dispose => dispose())); });
/** The v1 instruction text as 0.222.0 shipped it, written out so a change of the production constant cannot pass unnoticed. */
const INSTRUCTIONS_0_222_0 = "Call work_board_answer_oracle_question with cardId, questionId and revision from this message. Supply selectedOptionIds using the option IDs shown, answerText, or both for a multiple-choice question. If you cannot decide, supply cannotDecide: true instead. To revise your own answer, use the revision returned by the tool. If the tool rejects the request, stop and read its error. Do not retry an old revision.";
/** A valid saved ULID per number: 26 Crockford characters, the first at most 7. */
const ulid = (n: number) => "01ARZ3NDEKTSV4RRFFQ69G" + Array.from({ length: 4 }, (_, index) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[Math.floor(n / 32 ** (3 - index)) % 32]).join("");
const quiet = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
// Observe asynchronous delivery promptly while retaining Vitest's normal timeout.
const waitFor = (assertion: () => void, options: { timeout?: number } = {}) =>
  vi.waitFor(assertion, { interval: 5, ...options });
const fault = (message: string, status?: number) => Object.assign(new Error(message), status ? { status } : {});
const gate = () => { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; };

type Block = { cardId?: string; questionId?: string; revision?: number; mode?: "test" | "autonomous"; prompt?: string };
/** A block as the plugin writes it: compact JSON on one line; the question's own fields in their fixed order. */
const blockJson = ({ cardId = "01ARZ3NDEKTSV4RRFFQ69G5FAV", questionId = "01ARZ3NDEKTSV4RRFFQ69G5FB1", revision = 1, mode = "test", prompt = "Which layout?" }: Block = {}) =>
  JSON.stringify({ cardId, cardKey: "EXA-1", cardTitle: "Choose a layout", questionId, revision, askedByThread: null, mode, prompt, steps: [], selectionMode: "single", allowOther: true, options: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FD1", label: "Compact", recommended: false }], answerInstructions: mode === "autonomous" ? INSTRUCTIONS_0_222_0 : null });
const withOptions = (options: unknown[]) => blockJson().replace('"options":[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FD1","label":"Compact","recommended":false}]', `"options":${JSON.stringify(options)}`);
const single = (block: Block = {}) => ORACLE_PREFIX + blockJson(block);

describe("the Oracle message codec", () => {
  it("pins the instruction bytes independently of the production constant", () => {
    expect(parseOracleEnvelope(single({ mode: "autonomous" }))).toHaveLength(1);
    expect(ORACLE_ANSWER_INSTRUCTIONS).toBe(`Call ${ORACLE_ANSWER_TOOL} with cardId, questionId and revision from this message. For a single-choice decision, give one option ID in selectedOptionIds and optionally explain it in answerText. For a multiple-choice question, give selectedOptionIds, answerText, or both. If you cannot decide, supply cannotDecide: true and explain why in answerText; include your preferred option in selectedOptionIds if you have one. To revise your own answer, use the revision returned by the tool. If the tool rejects the request, stop and read its error. Do not retry an old revision.`);
  });

  it("pins the single-question bytes and the multi-block layout", () => {
    expect(ORACLE_HEADER).toBe("[bb message from plugin:work-board]\n\n");
    expect(ORACLE_MARKER_LINE).toBe("[work-board:oracle-question:v1]\n");
    expect(ORACLE_BLOCK_SEPARATOR).toBe("\n\n[work-board:oracle-question:v1]\n");
    const one = '[bb message from plugin:work-board]\n\n[work-board:oracle-question:v1]\n{"cardId":"01ARZ3NDEKTSV4RRFFQ69G5FAV","cardKey":"EXA-1","cardTitle":"Choose a layout","questionId":"01ARZ3NDEKTSV4RRFFQ69G5FB1","revision":1,"askedByThread":null,"mode":"test","prompt":"Which layout?","steps":[],"selectionMode":"single","allowOther":true,"options":[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FD1","label":"Compact","recommended":false}],"answerInstructions":null}';
    expect(single()).toBe(one);
    const batch = single() + ORACLE_BLOCK_SEPARATOR + blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2", revision: 3, prompt: "Line one\nLine two" });
    // Two blocks: the header once, then each block as the marker line and one JSON line, a blank line between, no trailing newline.
    expect(batch).toBe(one + '\n\n[work-board:oracle-question:v1]\n{"cardId":"01ARZ3NDEKTSV4RRFFQ69G5FAV","cardKey":"EXA-1","cardTitle":"Choose a layout","questionId":"01ARZ3NDEKTSV4RRFFQ69G5FB2","revision":3,"askedByThread":null,"mode":"test","prompt":"Line one\\nLine two","steps":[],"selectionMode":"single","allowOther":true,"options":[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FD1","label":"Compact","recommended":false}],"answerInstructions":null}');
    expect(batch.split("\n")).toHaveLength(7);
    expect(parseOracleEnvelope(batch)?.map(block => [block.questionId, block.revision])).toEqual([["01ARZ3NDEKTSV4RRFFQ69G5FB1", 1], ["01ARZ3NDEKTSV4RRFFQ69G5FB2", 3]]);
    expect(serializeOracleEnvelope(parseOracleEnvelope(batch)!)).toBe(batch);
  });

  it("reads a whole envelope or nothing", () => {
    const good = single() + ORACLE_BLOCK_SEPARATOR + blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2" });
    expect(parseOracleEnvelope(good)).toHaveLength(2);
    const bad = [
      single() + "\n",
      single() + "\n\n",
      single() + ORACLE_BLOCK_SEPARATOR,
      single() + "\n\nstray",
      single() + "\n" + blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2" }),
      single() + ORACLE_BLOCK_SEPARATOR + blockJson({ cardId: "01ARZ3NDEKTSV4RRFFQ69G5FC0", questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2" }),
      single() + ORACLE_BLOCK_SEPARATOR + blockJson({ mode: "autonomous", questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2" }),
      single() + ORACLE_BLOCK_SEPARATOR + blockJson(),
      ORACLE_PREFIX + "{not json",
      ORACLE_PREFIX + "[]",
      ORACLE_PREFIX + blockJson().replace('"revision":1', '"revision":0'),
      ORACLE_PREFIX + blockJson().replace('"mode":"test"', '"mode":"other"'),
      ORACLE_PREFIX + blockJson().replace('"cardId":"01ARZ3NDEKTSV4RRFFQ69G5FAV",', ""),
      ORACLE_PREFIX + blockJson().replace('"options":[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FD1","label":"Compact","recommended":false}]', '"options":[{"id":1}]'),
      ORACLE_PREFIX + blockJson() + "\r",
      ORACLE_PREFIX + blockJson().replace('"answerInstructions":null', '"answerInstructions":"Do it"'),
      ORACLE_PREFIX + blockJson({ mode: "autonomous" }).replace(INSTRUCTIONS_0_222_0, "Other"),
      ORACLE_PREFIX + blockJson({ mode: "autonomous" }).replace(/"answerInstructions":"[^"]*"/, '"answerInstructions":null'),
      ORACLE_PREFIX + blockJson().replace('"selectionMode":"single"', '"selectionMode":"invalid"'),
      ORACLE_PREFIX + blockJson().replace('"steps":[]', '"steps": []'),
      ORACLE_PREFIX + blockJson().replace(/}$/, ',"extra":1}'),
      ORACLE_PREFIX + blockJson().replace('"revision":1', '"revision":9007199254740992'),
      ORACLE_PREFIX + blockJson().replace('"revision":1', '"revision":1.5'),
      ORACLE_PREFIX + blockJson().replace('"options":[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FD1","label":"Compact","recommended":false}]', '"options":[]'),
      ORACLE_PREFIX + blockJson({ prompt: "  " }),
      ORACLE_PREFIX + blockJson({ prompt: "x".repeat(10_001) }),
      ORACLE_PREFIX + blockJson().replace('"steps":[]', `"steps":[${Array.from({ length: 11 }, () => '"Step"').join(",")}]`),
      ORACLE_PREFIX + blockJson().replace('"steps":[]', `"steps":["${"x".repeat(501)}"]`),
      ORACLE_PREFIX + blockJson().replace('"steps":[]', '"steps":[" "]'),
      ORACLE_PREFIX + blockJson().replace('"askedByThread":null', '"askedByThread":"not a thread"'),
      ORACLE_PREFIX + blockJson({ cardId: "example-card-id" }),
      ORACLE_PREFIX + blockJson({ questionId: "question-a" }),
      ORACLE_PREFIX + blockJson({ cardId: "01arz3ndektsv4rrffq69g5fav" }),
      ORACLE_PREFIX + blockJson({ questionId: "81ARZ3NDEKTSV4RRFFQ69G5FB1" }),
      ORACLE_PREFIX + blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB1".replace("B", "I") }),
      ORACLE_PREFIX + blockJson().replace('"id":"01ARZ3NDEKTSV4RRFFQ69G5FD1"', '"id":"invalid-option-id"'),
      ORACLE_PREFIX + blockJson().replace('"id":"01ARZ3NDEKTSV4RRFFQ69G5FD1"', `"id":"${"0".repeat(27)}"`),
      ORACLE_PREFIX + blockJson().replace('"label":"Compact"', '"label":" "'),
      ORACLE_PREFIX + blockJson().replace('"label":"Compact"', `"label":"${"l".repeat(501)}"`),
      ORACLE_PREFIX + withOptions([{ id: ulid(1), label: "A", recommended: false }, { id: ulid(1), label: "B", recommended: false }]),
      ORACLE_PREFIX + withOptions([{ id: ulid(1), label: "A", recommended: false }, { id: ulid(2), label: "A", recommended: false }]),
      ORACLE_PREFIX + withOptions(Array.from({ length: 21 }, (_, index) => ({ id: ulid(index), label: `L${index}`, recommended: false }))),
      ORACLE_PREFIX + withOptions([{ id: ulid(1), label: "A", recommended: true }, { id: ulid(2), label: "B", recommended: true }]),
      ORACLE_HEADER + blockJson(),
      "[bb message from plugin:other]\n\n[work-board:oracle-question:v1]\n" + blockJson(),
      "",
    ];
    for (const text of bad) expect(parseOracleEnvelope(text), text).toBeUndefined();
  });

  it("accepts the saved-question limits and the multiple-choice recommendations", () => {
    const edge = blockJson({ revision: Number.MAX_SAFE_INTEGER, prompt: "x".repeat(10_000) })
      .replace('"steps":[]', `"steps":[${Array.from({ length: 10 }, () => `"${"s".repeat(500)}"`).join(",")}]`)
      .replace('"askedByThread":null', '"askedByThread":"thr_example-1"')
      .replace('"selectionMode":"single"', '"selectionMode":"multiple"')
      .replace('"options":[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FD1","label":"Compact","recommended":false}]', `"options":${JSON.stringify(Array.from({ length: 20 }, (_, index) => ({ id: ulid(index), label: `L${index}`.padEnd(500, "y"), recommended: index < 2 })))}`);
    expect(parseOracleEnvelope(ORACLE_PREFIX + edge)).toHaveLength(1);
  });

  it("appends a new question last, replaces a lower revision in its slot and never overwrites a newer one", () => {
    const existing = parseOracleEnvelope(single() + ORACLE_BLOCK_SEPARATOR + blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2", revision: 2 }))!;
    const incoming = (block: Block) => parseOracleEnvelope(single(block))![0]!;
    const appended = mergeOracleBlock(existing, incoming({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB3" }));
    expect(appended).toEqual({ kind: "append", text: single() + ORACLE_BLOCK_SEPARATOR + blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2", revision: 2 }) + ORACLE_BLOCK_SEPARATOR + blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB3" }) });
    const replaced = mergeOracleBlock(existing, incoming({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB1", revision: 2, prompt: "Changed?" }));
    expect(replaced).toEqual({ kind: "replace", text: single({ revision: 2, prompt: "Changed?" }) + ORACLE_BLOCK_SEPARATOR + blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2", revision: 2 }) });
    expect(mergeOracleBlock(existing, incoming({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2", revision: 2 }))).toEqual({ kind: "covered" });
    expect(mergeOracleBlock(existing, incoming({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2", revision: 1 }))).toEqual({ kind: "covered" });
    expect(mergeOracleBlock(existing, incoming({ cardId: "01ARZ3NDEKTSV4RRFFQ69G5FC0", questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB3" }))).toBeUndefined();
    expect(mergeOracleBlock(existing, incoming({ mode: "autonomous", questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB3" }))).toBeUndefined();
  });

  it("treats an autonomous block as covering only the same revision with the same bytes", () => {
    const existing = parseOracleEnvelope(single({ mode: "autonomous", revision: 2 }) + ORACLE_BLOCK_SEPARATOR + blockJson({ mode: "autonomous", questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2", revision: 2 }))!;
    const incoming = (block: Block) => parseOracleEnvelope(single({ mode: "autonomous", ...block }))![0]!;
    expect(mergeOracleBlock(existing, incoming({ revision: 2 }))).toEqual({ kind: "covered" });
    expect(mergeOracleBlock(existing, incoming({ revision: 2, prompt: "Changed?" }))).toEqual({ kind: "apart" });
    expect(mergeOracleBlock(existing, incoming({ revision: 1 }))).toEqual({ kind: "apart" });
    expect(mergeOracleBlock(existing, incoming({ revision: 3 }))).toEqual({ kind: "replace", text: single({ mode: "autonomous", revision: 3 }) + ORACLE_BLOCK_SEPARATOR + blockJson({ mode: "autonomous", questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2", revision: 2 }) });
    // Test copies keep the older rule: an equal or newer revision covers, whatever its bytes.
    const test = parseOracleEnvelope(single({ revision: 2 }))!;
    expect(mergeOracleBlock(test, incoming({ mode: "test", revision: 2, prompt: "Changed?" }))).toEqual({ kind: "covered" });
    expect(mergeOracleBlock(test, incoming({ mode: "test", revision: 1 }))).toEqual({ kind: "covered" });
  });

  it("carries an existing block forward byte for byte, even when its JSON is not in the canonical order", () => {
    const loose = blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2" }).replace('"allowOther":true,"options"', '"options"') .replace(',"answerInstructions":null', ',"allowOther":true,"answerInstructions":null');
    expect(loose).not.toBe(blockJson({ questionId: "01ARZ3NDEKTSV4RRFFQ69G5FB2" }));
    const existing = parseOracleEnvelope(single() + ORACLE_BLOCK_SEPARATOR + loose)!;
    const merged = mergeOracleBlock(existing, parseOracleEnvelope(single({ revision: 2 }))![0]!);
    expect(merged).toEqual({ kind: "replace", text: single({ revision: 2 }) + ORACLE_BLOCK_SEPARATOR + loose });
  });
});

type Mode = "test" | "autonomous";
function fixture(mode: Mode, options: { oracleProject?: string } = {}) {
  const threads = createFakeThreads();
  const f = setup(threads, { start: false });
  disposers.push(() => f.harness.dispose());
  const oracleProject = options.oracleProject ?? TRACKER_BB;
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: threadId === ORACLE ? oracleProject : TRACKER_BB, status: "active" }));
  f.db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id, mode) VALUES (?, ?, ?, ?)").run(f.tracker.id, oracleProject, ORACLE, mode);
  const structured = registerOracleAnswerTool(f.bb, f.store);
  const tool = f.harness.inspection.registrations.agentTools.find(({ name }) => name === ORACLE_ANSWER_TOOL)!;
  const card = f.card("Choose a layout");
  const ask = async (on = card, prompt = "Which layout?") => (await structured.handlers.createQuestion({ taskId: on.id, kind: "decision", askedByThread: null, prompt, mode: "single", options: ["Yes", "No"] })).question;
  const revise = async (question: { id: string; revision: number; options: never }, prompt: string) =>
    (await structured.handlers.updateQuestion({ questionId: question.id, revision: question.revision, prompt, steps: [], mode: "single", options: question.options, authorName: "Owner" })).question;
  const rows = () => threads.rows.filter(row => row.threadId === ORACLE);
  const blocks = (row = rows()[0]!) => (parseOracleEnvelope(threads.text(row)) ?? []).map(block => `${block.questionId}@${block.revision}`);
  const route = (id: string) => f.db.prepare<[string], { state: string; delivery: string; revision: number }>("SELECT state, delivery, revision FROM oracle_routes WHERE question_id=?").get(id);
  const call = (method: string, input: unknown) => f.harness.callRpc(method, input) as Promise<any>;
  const answerAs = (cardId: string, questionId: string, revision: number, optionId: string) =>
    tool.execute({ cardId, questionId, revision, selectedOptionIds: [optionId] } as never, { threadId: ORACLE, projectId: oracleProject, signal: new AbortController().signal } as never) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  const binding = () => ({ audience: "decision" as const, bb_project_id: oracleProject, thread_id: ORACLE, mode, generation: 1, session_type: "permanent" as const, card_tier: "top", card_reasoning: "high" });
  const accepted = (id: string) => waitFor(() => expect(route(id)?.delivery).toBe("accepted"));
  const sentTexts = () => rows().map(row => threads.text(row));
  return { ...f, makeCard: f.card, threads, structured, tool, card, ask, revise, rows, blocks, route, call, answerAs, binding, accepted, sentTexts, oracleProject };
}

describe("test-mode opinions", () => {
  it("keeps the question open and retains the opinion after the owner answers", async () => {
    const f = fixture("test");
    const q = await f.ask();
    const result = await f.answerAs(f.card.id, q.id, q.revision, q.options[0]!.id);
    expect(result.isError).not.toBe(true);
    const listed = async () => (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions[0]!;
    expect((await listed()).selectedOptionIds).toEqual([]);
    expect((await listed()).opinion?.selectedOptionIds).toEqual([q.options[0]!.id]);
    await f.structured.handlers.answerQuestion({ questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[1]!.id], authorName: "Owner" });
    expect((await listed()).opinion?.selectedOptionIds).toEqual([q.options[0]!.id]);
    expect((await listed()).selectedOptionIds).toEqual([q.options[1]!.id]);
  });

  it("keeps the opinion when the owner withdraws an answer and answers again", async () => {
    const f = fixture("test");
    const q = await f.ask();
    expect((await f.answerAs(f.card.id, q.id, q.revision, q.options[0]!.id)).isError).not.toBe(true);
    const answer = await f.structured.handlers.answerQuestion({ questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[1]!.id], authorName: "Owner" });
    const withdrawn = await f.structured.handlers.answerQuestion({ questionId: q.id, revision: answer.question.revision, selectedOptionIds: [], authorName: "Owner" });
    const listed = async () => (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions[0]!;
    expect((await listed()).opinion?.selectedOptionIds).toEqual([q.options[0]!.id]);
    await f.structured.handlers.answerQuestion({ questionId: q.id, revision: withdrawn.question.revision, selectedOptionIds: [q.options[1]!.id], authorName: "Owner" });
    expect((await listed()).opinion?.selectedOptionIds).toEqual([q.options[0]!.id]);
  });

  it("accepts a choice with an explanation and rejects an unknown choice", async () => {
    const f = fixture("test");
    const q = await f.ask();
    const caller = { threadId: ORACLE, projectId: f.oracleProject, signal: new AbortController().signal };
    const invoke = (ids: string[]) => f.tool.execute({ cardId: f.card.id, questionId: q.id, revision: q.revision, selectedOptionIds: ids, answerText: "The layout is clearer." } as never, caller as never) as Promise<{ isError?: boolean }>;
    expect((await invoke([q.options[0]!.id])).isError).not.toBe(true);
    expect((await invoke(["unknown"])).isError).toBe(true);
    const result = await f.structured.handlers.listQuestions({ taskId: f.card.id });
    expect(result.questions[0]!.opinion).toMatchObject({ selectedOptionIds: [q.options[0]!.id], answerText: "The layout is clearer." });
  });

  it("does not accept an unrelated caller or a stale revision", async () => {
    const f = fixture("test");
    const q = await f.ask();
    const caller = { threadId: "thr_other", projectId: f.oracleProject, signal: new AbortController().signal };
    const denied = await f.tool.execute({ cardId: f.card.id, questionId: q.id, revision: q.revision, selectedOptionIds: [q.options[0]!.id] } as never, caller as never) as { isError?: boolean };
    expect(denied.isError).toBe(true);
    const edited = await f.structured.handlers.updateQuestion({ questionId: q.id, revision: q.revision, prompt: "Which design?", steps: [], mode: "single", options: q.options, authorName: "Owner" });
    expect((await f.answerAs(f.card.id, q.id, q.revision, q.options[0]!.id)).isError).toBe(true);
    expect((await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions[0]!.opinion).toBeUndefined();
    expect(edited.question.revision).toBeGreaterThan(q.revision);
  });


});

/** Every revision of a question, as autonomous routes would hold it: routes accept, test copies are checked on the queue. */
describe.each(["test", "autonomous"] as const)("one message per card (%s mode)", mode => {
  const waitRows = async (f: ReturnType<typeof fixture>, count: number) => { await waitFor(() => expect(f.rows()).toHaveLength(count)); };

  it("sends a lone question exactly as before", async () => {
    const f = fixture(mode);
    const question = await f.ask();
    await waitRows(f, 1);
    expect(f.threads.updates).toBe(0);
    const text = f.sentTexts()[0]!;
    expect(text.startsWith(ORACLE_PREFIX)).toBe(true);
    expect(text.slice(ORACLE_PREFIX.length)).toBe(JSON.stringify({ cardId: f.card.id, cardKey: "ATT-1", cardTitle: "Choose a layout", questionId: question.id, revision: 1, askedByThread: null, mode, prompt: "Which layout?", steps: [], selectionMode: "single", allowOther: true, options: question.options.map(option => ({ id: option.id, label: option.label, recommended: false })), answerInstructions: mode === "autonomous" ? ORACLE_ANSWER_INSTRUCTIONS : ORACLE_OPINION_INSTRUCTIONS }));
    expect(text.endsWith("\n")).toBe(false);
  });

  it("appends a second question of the card to the unsent message, then replaces a revision in its own slot", async () => {
    const f = fixture(mode);
    const first = await f.ask(f.card, "First?");
    await waitRows(f, 1);
    if (mode === "autonomous") await f.accepted(first.id);
    const second = await f.ask(f.card, "Second?");
    await waitFor(() => expect(f.threads.updates).toBe(1));
    // Keep an observation window for delayed duplicate sends after each edit.
    await quiet(50);
    expect(f.rows()).toHaveLength(1);
    expect(f.blocks()).toEqual([`${first.id}@1`, `${second.id}@1`]);
    const revised = await f.revise(first as never, "First, again?");
    await waitFor(() => expect(f.threads.updates).toBe(2));
    await quiet(50);
    expect(f.rows()).toHaveLength(1);
    expect(f.blocks()).toEqual([`${first.id}@2`, `${second.id}@1`]);
    const parsed = parseOracleEnvelope(f.sentTexts()[0]!)!;
    expect(parsed.map(block => JSON.parse(block.json).prompt)).toEqual(["First, again?", "Second?"]);
    expect(parsed).toHaveLength(2);
    expect(f.threads.sends).toBe(1);
    if (mode === "autonomous") {
      // A successful edit is the host's acceptance of that revision: the exact route settles without a second send.
      await f.accepted(second.id);
      await f.accepted(revised.id);
      expect(f.route(first.id)).toMatchObject({ state: "assigned", revision: 2 });
      expect(f.route(second.id)).toMatchObject({ state: "assigned", delivery: "accepted" });
    }
  });

  it("never overwrites a visible equal or newer revision with a replayed older copy", async () => {
    const f = fixture(mode);
    const question = await f.ask();
    await waitRows(f, 1);
    const firstText = f.sentTexts()[0]!;
    if (mode === "autonomous") await f.accepted(question.id);
    await f.revise(question as never, "Newer?");
    await waitFor(() => expect(f.threads.updates).toBe(1));
    const latest = f.sentTexts()[0]!;
    const sends = f.threads.sends;
    // A replay of revision 1 and of revision 2: both are already covered by the visible message.
    if (mode === "test") {
      const replay = { trackerId: f.tracker.id, taskId: f.card.id, questionId: question.id, binding: f.binding() };
      dispatchOracle(f.bb, { ...replay, text: firstText });
      dispatchOracle(f.bb, { ...replay, text: latest });
      await quiet();
      expect(f.threads.updates).toBe(1);
      expect(f.threads.sends).toBe(sends);
      expect(f.sentTexts()).toEqual([latest]);
    }
    expect(f.blocks()).toEqual([`${question.id}@2`]);
  });

  it("keeps copies of different cards in separate messages", async () => {
    const f = fixture(mode);
    const second = f.makeCard("Second card");
    const one = await f.ask(f.card, "One?");
    await waitRows(f, 1);
    const two = await f.ask(second, "Two?");
    await waitRows(f, 2);
    expect(f.threads.updates).toBe(0);
    expect(f.blocks(f.rows()[0])).toEqual([`${one.id}@1`]);
    expect(f.blocks(f.rows()[1])).toEqual([`${two.id}@1`]);
  });

  it("joins the last eligible row of the card, even when an unrelated message follows, and does not move it", async () => {
    const f = fixture(mode);
    const first = await f.ask(f.card, "First?");
    await waitRows(f, 1);
    if (mode === "autonomous") await f.accepted(first.id);
    const ordinary = f.threads.addRow(ORACLE, "[bb message from plugin:work-board]\n\nOrdinary notice");
    const owner = f.threads.addRow(ORACLE, "A word from the owner", "");
    const second = await f.ask(f.card, "Second?");
    await waitFor(() => expect(f.threads.updates).toBe(1));
    expect(f.threads.rows.map(row => row.id)).toEqual([f.rows()[0]!.id, ordinary.id, owner.id]);
    expect(f.blocks(f.rows()[0])).toEqual([`${first.id}@1`, `${second.id}@1`]);
    expect(f.threads.text(ordinary)).toBe("[bb message from plugin:work-board]\n\nOrdinary notice");
    expect(f.threads.text(owner)).toBe("A word from the owner");
    // Two eligible rows of the card: the later one is chosen.
    const later = f.threads.addRow(ORACLE, single({ cardId: f.card.id, questionId: "01ARZ3NDEKTSV4RRFFQ69G5FE1", mode }));
    const third = await f.ask(f.card, "Third?");
    await waitFor(() => expect(f.threads.updates).toBe(2));
    expect(f.blocks(later)).toEqual(["01ARZ3NDEKTSV4RRFFQ69G5FE1@1", `${third.id}@1`]);
    expect(f.blocks(f.rows()[0])).toEqual([`${first.id}@1`, `${second.id}@1`]);
  });

  it("sends its own message instead of editing a row that is not an unsent plain Oracle message of the card", async () => {
    const f = fixture(mode);
    const sibling = (extra: Partial<{ cardId: string; mode: Mode }>) => single({ cardId: f.card.id, questionId: "01ARZ3NDEKTSV4RRFFQ69G5FE1", mode, ...extra });
    const ineligible: Array<[string, () => ReturnType<typeof f.threads.addRow>]> = [
      ["another card", () => f.threads.addRow(ORACLE, sibling({ cardId: "01ARZ3NDEKTSV4RRFFQ69G5FC0" }))],
      ["wrong answer instructions for the mode", () => f.threads.addRow(ORACLE, ORACLE_PREFIX + (mode === "test" ? blockJson({ cardId: f.card.id, questionId: "01ARZ3NDEKTSV4RRFFQ69G5FE1", mode }).replace('"answerInstructions":null', '"answerInstructions":"Do it"') : blockJson({ cardId: f.card.id, questionId: "01ARZ3NDEKTSV4RRFFQ69G5FE1", mode }).replace(/"answerInstructions":"[^"]*"/, '"answerInstructions":null')))],
      ["an unknown selection mode", () => f.threads.addRow(ORACLE, sibling({}).replace('"selectionMode":"single"', '"selectionMode":"invalid"'))],
      ["a raw carriage return after the object", () => f.threads.addRow(ORACLE, sibling({}) + "\r")],
      ["spaces inside the JSON", () => f.threads.addRow(ORACLE, sibling({}).replace('"steps":[]', '"steps": []'))],
      ["an extra field", () => f.threads.addRow(ORACLE, sibling({}).replace(/}$/, ',"extra":1}'))],
      ["a non-boolean recommendation", () => f.threads.addRow(ORACLE, sibling({}).replace('"recommended":false', '"recommended":"no"'))],
      ["a malformed second block", () => f.threads.addRow(ORACLE, sibling({}) + ORACLE_BLOCK_SEPARATOR + blockJson({ cardId: f.card.id, questionId: "01ARZ3NDEKTSV4RRFFQ69G5FE2", mode }).replace('"selectionMode":"single"', '"selectionMode":"invalid"'))],
      ["the other mode", () => f.threads.addRow(ORACLE, sibling({ mode: mode === "test" ? "autonomous" : "test" }))],
      ["another plugin", () => f.threads.addRow(ORACLE, sibling({}), "other-plugin")],
      ["the owner", () => f.threads.addRow(ORACLE, sibling({}), "")],
      ["a malformed payload", () => f.threads.addRow(ORACLE, sibling({}) + "\n")],
      ["a half-valid batch", () => f.threads.addRow(ORACLE, sibling({}) + ORACLE_BLOCK_SEPARATOR + "{")],
      ["a duplicated question", () => f.threads.addRow(ORACLE, sibling({}) + ORACLE_BLOCK_SEPARATOR + blockJson({ cardId: f.card.id, questionId: "01ARZ3NDEKTSV4RRFFQ69G5FE1", mode }))],
      ["a row already dispatching", () => Object.assign(f.threads.addRow(ORACLE, sibling({})), { state: "dispatching" })],
      ["a row that is not editable", () => Object.assign(f.threads.addRow(ORACLE, sibling({})), { editable: false })],
      ["a mention", () => { const row = f.threads.addRow(ORACLE, sibling({})); (row.content[0] as { mentions: unknown[] }).mentions = [{ start: 0, end: 1, resource: { kind: "project", label: "x", projectId: "proj_example" } }]; return row; }],
      ["two parts", () => { const row = f.threads.addRow(ORACLE, sibling({})); row.content = [...row.content, { type: "text", text: "more", mentions: [] }]; return row; }],
    ];
    let expected = 0;
    for (const [label, seed] of ineligible) {
      const row = seed();
      const before = JSON.stringify(row);
      const sendsBefore = f.threads.sends;
      expected += 1;
      const question = await f.ask(f.card, `Question for ${label}?`);
      await waitFor(() => expect(f.rows().filter(candidate => f.threads.text(candidate).includes(question.id))).toHaveLength(1), { timeout: 2000 });
      await quiet(50);
      expect(f.threads.updates, label).toBe(0);
      expect(f.threads.sends - sendsBefore, label).toBe(1);
      expect(JSON.stringify(row), label).toBe(before);
      if (mode === "autonomous") await f.accepted(question.id);
      // The new message itself is an eligible row for the next question of the card, so clear it before the next case.
      f.threads.rows.splice(f.threads.rows.findIndex(candidate => f.threads.text(candidate).includes(question.id)), 1);
    }
    expect(expected).toBe(ineligible.length);
  });
});

type Fixture = ReturnType<typeof fixture>;
/** Wraps the fake queue's edit so the first call waits; a competing dispatch can then be started while it is pending. */
function holdFirstUpdate(f: Fixture) {
  const hold = gate();
  const real = f.threads.sdk.threads.queuedMessages.update;
  let entered = 0;
  f.harness.sdk.stub("threads.queuedMessages.update", async (args: never) => {
    entered += 1;
    if (entered === 1) await hold.promise;
    return real(args);
  });
  return { release: hold.open, entered: () => entered };
}

describe.each(["test", "autonomous"] as const)("a malformed block of the same question already queued (%s mode)", mode => {
  it.each([
    ["an unsafe revision", (text: string) => text.replace('"revision":1', '"revision":9007199254740992')],
    ["an empty options array", (text: string) => text.replace(/"options":\[.*?\],"answerInstructions"/, '"options":[],"answerInstructions"')],
    ["a blank prompt", (text: string) => text.replace('"prompt":"Which layout?"', '"prompt":" "')],
    ["an option ID that is not a saved ULID", (text: string) => text.replace(/"options":\[\{"id":"[^"]*"/, '"options":[{"id":"invalid-option-id"')],
  ])("sends the valid copy once and edits nothing: %s", async (_label, corrupt) => {
    const f = fixture(mode);
    const first = await f.ask(f.card, "Which layout?");
    await waitFor(() => expect(f.rows()).toHaveLength(1));
    if (mode === "autonomous") await f.accepted(first.id);
    const row = f.rows()[0]!;
    const broken = corrupt(f.threads.text(row));
    expect(broken).not.toBe(f.threads.text(row));
    row.content = [{ type: "text", text: broken, mentions: [] }];
    const sends = f.threads.sends;
    const revised = await f.revise(first as never, "Which layout now?");
    if (mode === "autonomous") {
      await f.accepted(revised.id);
      // Accepted only because a valid copy was sent: it is in the queue by now.
      expect(f.rows().filter(candidate => candidate !== row).map(candidate => f.blocks(candidate))).toEqual([[`${first.id}@2`]]);
    }
    await waitFor(() => expect(f.threads.sends).toBe(sends + 1));
    await quiet();
    expect(f.threads.updates).toBe(0);
    expect(f.threads.sends).toBe(sends + 1);
    expect(f.threads.text(row)).toBe(broken);
    expect(f.rows().filter(candidate => candidate !== row).map(candidate => f.blocks(candidate))).toEqual([[`${first.id}@2`]]);
    // The replayed older copy of an already newer question is also sent only when no valid block covers it.
  });
});

describe.each(["test", "autonomous"] as const)("a refused or lost edit (%s mode)", mode => {
  const seededRow = async () => {
    const f = fixture(mode);
    const first = await f.ask(f.card, "First?");
    await waitFor(() => expect(f.rows()).toHaveLength(1));
    if (mode === "autonomous") await f.accepted(first.id);
    return { f, first, row: f.rows()[0]! };
  };
  const refused = (name: string, breakRow: (f: Fixture, row: ReturnType<Fixture["rows"]>[number]) => void) => it(`sends one standalone message and edits nothing again after ${name}`, async () => {
    const { f, first, row } = await seededRow();
    f.threads.onUpdate = () => { f.threads.onUpdate = undefined; breakRow(f, row); };
    const second = await f.ask(f.card, "Second?");
    await waitFor(() => expect(f.threads.sends).toBe(2));
    await quiet();
    expect(f.threads.updates).toBe(1);
    expect(f.threads.sends).toBe(2);
    const fresh = f.rows().find(candidate => f.threads.text(candidate).includes(second.id))!;
    expect(f.blocks(fresh)).toEqual([`${second.id}@1`]);
    expect(f.threads.text(fresh)).toBe(f.sentTexts().at(-1));
    if (mode === "autonomous") await f.accepted(second.id);
    return { f, first, row };
  });
  refused("a row that dispatched between the read and the edit", (f, row) => f.threads.dispatchRow(row));
  refused("a row that was removed between the read and the edit", (f, row) => { f.threads.rows.splice(f.threads.rows.indexOf(row), 1); });
  it("never overwrites newer content after a timestamp conflict", async () => {
    const { f, row } = await seededRow();
    f.threads.onUpdate = () => { f.threads.onUpdate = undefined; row.updatedAt = "changed-elsewhere"; row.content = [{ type: "text", text: "Edited elsewhere", mentions: [] }]; };
    const second = await f.ask(f.card, "Second?");
    await waitFor(() => expect(f.threads.sends).toBe(2));
    await quiet();
    expect(f.threads.updates).toBe(1);
    expect(f.threads.text(row)).toBe("Edited elsewhere");
    expect(f.rows().map(candidate => f.blocks(candidate))).toEqual([[], [`${second.id}@1`]]);
    if (mode === "autonomous") await f.accepted(second.id);
  });

  it("treats an edit of unknown outcome like a send of unknown outcome: no second copy", async () => {
    const { f, first, row } = await seededRow();
    f.threads.updateLost = true;
    const second = await f.ask(f.card, "Second?");
    await waitFor(() => expect(f.threads.updates).toBe(1));
    await quiet();
    expect(f.threads.sends).toBe(1);
    expect(f.rows()).toHaveLength(1);
    expect(f.blocks(row)).toEqual([`${first.id}@1`, `${second.id}@1`]);
    if (mode === "autonomous") {
      // Still in flight and held by Oracle; only the owner or later evidence settles it.
      expect(f.route(second.id)).toMatchObject({ state: "pending", delivery: "in_flight" });
      await f.call("answerQuestion", { questionId: second.id, revision: 1, selectedOptionIds: [second.options[0]!.id], authorName: "You" });
      // The owner's answer ends Oracle's authority in the same write.
      expect(f.route(second.id)).toMatchObject({ state: "released" });
      expect(f.structured.listQuestions(f.card.id).find(question => question.id === second.id)?.answeredBy).toBe("You");
    }
  });

  it("does not resend after an edit failed without a status, and leaves the row as it was", async () => {
    const { f, first, row } = await seededRow();
    f.threads.updateRejection = fault("socket closed");
    await f.ask(f.card, "Second?");
    await waitFor(() => expect(f.threads.updates).toBe(1));
    await quiet();
    expect(f.threads.sends).toBe(1);
    expect(f.blocks(row)).toEqual([`${first.id}@1`]);
  });

  it("falls back to a standalone message when the queue cannot be read", async () => {
    const { f } = await seededRow();
    f.threads.queueFail = true;
    const second = await f.ask(f.card, "Second?");
    await waitFor(() => expect(f.threads.sends).toBe(2));
    await quiet(50);
    expect(f.threads.sends).toBe(2);
    expect(f.threads.updates).toBe(0);
    expect(f.blocks(f.rows().at(-1))).toEqual([`${second.id}@1`]);
    if (mode === "autonomous") await f.accepted(second.id);
  });

  it("abandons the copy when the binding or route is gone after the read, and again before a fallback", async () => {
    const f = fixture(mode);
    const real = f.threads.sdk.threads.queuedMessages.list;
    const hold = gate();
    let held = false;
    f.harness.sdk.stub("threads.queuedMessages.list", async (args: never) => { if (!held) { held = true; await hold.promise; } return real(args); });
    const first = await f.ask(f.card, "First?");
    await waitFor(() => expect(held).toBe(true));
    if (mode === "test") f.db.prepare("UPDATE oracle_settings SET thread_id='thr_other'").run();
    else returnToOwner(f.bb, { questionId: first.id, revision: 1, generation: 1 }, "test_return");
    hold.open();
    await quiet();
    expect(f.threads.sends).toBe(0);
    expect(f.threads.updates).toBe(0);

    // A refused edit whose authority vanished during the call sends nothing either.
    const g = fixture(mode);
    const one = await g.ask(g.card, "One?");
    await waitFor(() => expect(g.rows()).toHaveLength(1));
    if (mode === "autonomous") await g.accepted(one.id);
    g.threads.updateRejection = fault("changed", 409);
    let two: { id: string } | undefined;
    g.threads.onUpdate = () => {
      g.threads.onUpdate = undefined;
      if (mode === "test") g.db.prepare("UPDATE oracle_settings SET mode='autonomous'").run();
      else returnToOwner(g.bb, { questionId: two!.id, revision: 1, generation: 1 }, "test_return");
    };
    two = await g.ask(g.card, "Two?");
    await waitFor(() => expect(g.threads.updates).toBe(1));
    await quiet();
    expect(g.threads.sends).toBe(1);
    expect(g.rows()).toHaveLength(1);
  });
});

describe.each(["test", "autonomous"] as const)("competing dispatches for one card (%s mode)", mode => {
  const run = async (order: "replace-first" | "append-first") => {
    const f = fixture(mode);
    const first = await f.ask(f.card, "First?");
    await waitFor(() => expect(f.rows()).toHaveLength(1));
    if (mode === "autonomous") await f.accepted(first.id);
    const held = holdFirstUpdate(f);
    const replace = () => f.revise(first as never, "First, revised?");
    const append = () => f.ask(f.card, "Second?");
    const firstOp = order === "replace-first" ? replace() : append();
    await waitFor(() => expect(held.entered()).toBe(1));
    const listsBefore = f.threads.queueCalls;
    const secondOp = order === "replace-first" ? append() : replace();
    await quiet();
    // The competing edit has not read the queue yet: it waits for the pending edit to settle.
    expect(f.threads.queueCalls).toBe(listsBefore);
    expect(f.threads.updates).toBe(0);
    held.release();
    const [a, b] = await Promise.all([firstOp, secondOp]);
    await waitFor(() => expect(f.threads.updates).toBe(2));
    expect(f.threads.queueCalls).toBeGreaterThan(listsBefore);
    const second = (order === "replace-first" ? b : a) as { id: string };
    expect(f.rows()).toHaveLength(1);
    expect(f.threads.sends).toBe(1);
    expect(f.blocks()).toEqual([`${first.id}@2`, `${second.id}@1`]);
    if (mode === "autonomous") { await f.accepted(first.id); await f.accepted(second.id); }
  };
  it("keeps both a revision replacement and an append when the replacement enters first", () => run("replace-first"));
  it("keeps both a revision replacement and an append when the append enters first", () => run("append-first"));
});

describe("autonomous lanes", () => {
  it("lets another card on the same thread reach accepted while one card's edit is pending", async () => {
    const f = fixture("autonomous");
    const first = await f.ask(f.card, "First?");
    await waitFor(() => expect(f.rows()).toHaveLength(1));
    await f.accepted(first.id);
    const held = holdFirstUpdate(f);
    const revised = await f.revise(first as never, "First, revised?");
    await waitFor(() => expect(held.entered()).toBe(1));
    const other = f.makeCard("Another card");
    const elsewhere = await f.ask(other, "Elsewhere?");
    await f.accepted(elsewhere.id);
    expect(f.route(revised.id)).toMatchObject({ delivery: "in_flight" });
    held.release();
    await f.accepted(revised.id);
    expect(f.rows().map(row => f.blocks(row))).toEqual([[`${first.id}@2`], [`${elsewhere.id}@1`]]);
  });

  it("does not wait for a standalone test send that is still unacknowledged after the mode changed", async () => {
    const f = fixture("test");
    const hold = gate();
    const real = f.threads.sdk.threads.send;
    let calls = 0;
    f.harness.sdk.stub("threads.send", async (args: never) => { calls += 1; if (calls === 1) await hold.promise; return real(args); });
    await f.ask(f.card, "Test copy?");
    await waitFor(() => expect(calls).toBe(1));
    f.db.prepare("UPDATE oracle_settings SET mode='autonomous'").run();
    const decision = await f.ask(f.card, "Autonomous decision?");
    await f.accepted(decision.id);
    expect(calls).toBe(2);
    expect(f.rows()).toHaveLength(1);
    hold.open();
    await waitFor(() => expect(f.rows()).toHaveLength(2));
    expect(f.threads.updates).toBe(0);
  });

  it("merges into a first send the host already lists, and sends apart while it is not visible yet", async () => {
    const f = fixture("autonomous");
    const real = f.threads.sdk.threads.send;
    let calls = 0;
    // The first send is stuck without an acknowledgement and never reaches the queue.
    f.harness.sdk.stub("threads.send", async (args: never) => { calls += 1; if (calls === 1) return new Promise(() => {}); return real(args); });
    const one = await f.ask(f.card, "One?");
    await waitFor(() => expect(f.route(one.id)?.delivery).toBe("in_flight"));
    const two = await f.ask(f.card, "Two?");
    await f.accepted(two.id);
    expect(f.rows().map(row => f.blocks(row))).toEqual([[`${two.id}@1`]]);
    expect(f.threads.updates).toBe(0);
    expect(f.route(one.id)).toMatchObject({ delivery: "in_flight" });

    // Now the first send is listed by the host but its acknowledgement is still pending: the next question joins it.
    const g = fixture("autonomous");
    const landed = g.threads.sdk.threads.send;
    let seen = 0;
    g.harness.sdk.stub("threads.send", async (args: never) => { seen += 1; if (seen === 1) { await landed(args); return new Promise(() => {}); } return landed(args); });
    const a = await g.ask(g.card, "A?");
    await waitFor(() => expect(g.rows()).toHaveLength(1));
    expect(g.route(a.id)).toMatchObject({ delivery: "in_flight" });
    const b = await g.ask(g.card, "B?");
    await g.accepted(b.id);
    expect(g.rows()).toHaveLength(1);
    expect(g.blocks()).toEqual([`${a.id}@1`, `${b.id}@1`]);
    expect(seen).toBe(1);
  });
});

describe.each(["test", "autonomous"] as const)("an Oracle session in another BB project (%s mode)", mode => {
  it("reads and edits the bound thread's queue with the expected timestamp", async () => {
    const f = fixture(mode, { oracleProject: "proj_oracle" });
    expect(f.oracleProject).not.toBe(TRACKER_BB);
    const lists: unknown[] = [];
    const edits: unknown[] = [];
    const list = f.threads.sdk.threads.queuedMessages.list;
    const update = f.threads.sdk.threads.queuedMessages.update;
    f.harness.sdk.stub("threads.queuedMessages.list", async (args: never) => { lists.push(args); return list(args); });
    f.harness.sdk.stub("threads.queuedMessages.update", async (args: never) => { edits.push(args); return update(args); });
    const first = await f.ask(f.card, "First?");
    await waitFor(() => expect(f.rows()).toHaveLength(1));
    const row = f.rows()[0]!;
    const stamp = row.updatedAt;
    const second = await f.ask(f.card, "Second?");
    await waitFor(() => expect(edits).toHaveLength(1));
    expect(edits[0]).toMatchObject({ threadId: ORACLE, queuedMessageId: row.id, expectedUpdatedAt: stamp });
    expect(lists.length).toBeGreaterThanOrEqual(2);
    for (const args of lists) expect(args).toMatchObject({ threadId: ORACLE });
    expect(f.blocks(row)).toEqual([`${first.id}@1`, `${second.id}@1`]);
    expect(f.threads.sends).toBe(1);
    if (mode === "autonomous") await f.accepted(second.id);
  });
});

describe("coverage of a queued block by the copy being packaged", () => {
  /** A question whose first revision sits in the queue; `rewrite` stands in for whatever else could have put different bytes there. */
  const queued = async (mode: Mode) => {
    const f = fixture(mode);
    const question = await f.ask(f.card, "Which layout?");
    await waitFor(() => expect(f.rows()).toHaveLength(1));
    if (mode === "autonomous") await f.accepted(question.id);
    const row = f.rows()[0]!;
    const rewrite = (change: (text: string) => string) => { const next = change(f.threads.text(row)); expect(next).not.toBe(f.threads.text(row)); row.content = [{ type: "text", text: next, mentions: [] }]; return next; };
    return { f, question, row, rewrite };
  };
  const otherOption = (question: { options: Array<{ id: string }> }) => (text: string) => text.replace(question.options[0]!.id, ulid(7));
  /** Holds every standalone send until released, so acceptance can be read before and after the host answers. */
  const holdSends = (f: Fixture) => {
    const hold = gate();
    const real = f.threads.sdk.threads.send;
    f.harness.sdk.stub("threads.send", async (args: never) => { await hold.promise; return real(args); });
    return hold.open;
  };

  it("autonomous: the exact block of the live revision covers the copy with no edit and no send", async () => {
    const { f, question, row } = await queued("autonomous");
    const before = { text: f.threads.text(row), updates: f.threads.updates, sends: f.threads.sends };
    // The same revision is still unsent on the plugin's side while the host already lists the identical block.
    f.db.prepare("UPDATE oracle_routes SET state='pending', delivery='queued' WHERE question_id=?").run(question.id);
    dispatchOracle(f.bb, rebuildSnapshot(f.db, f.structured.listQuestions(f.card.id).find(candidate => candidate.id === question.id)!));
    await f.accepted(question.id);
    await quiet();
    expect(f.threads.text(row)).toBe(before.text);
    expect(f.threads.updates).toBe(before.updates);
    expect(f.threads.sends).toBe(before.sends);
    expect(f.route(question.id)).toMatchObject({ state: "assigned", delivery: "accepted", revision: 1 });
  });

  it("autonomous: a higher queued revision is not coverage; the live revision goes alone and stays answerable", async () => {
    const { f, question, row, rewrite } = await queued("autonomous");
    const stale = rewrite(text => text.replace('"revision":1', '"revision":3'));
    const before = { updates: f.threads.updates, sends: f.threads.sends };
    const release = holdSends(f);
    const revised = await f.revise(question as never, "Which layout now?");
    expect(revised.revision).toBe(2);
    await waitFor(() => expect(f.route(question.id)).toMatchObject({ revision: 2, delivery: "in_flight" }));
    await quiet();
    // Acceptance waits for the send; nothing was edited.
    expect(f.route(question.id)?.delivery).toBe("in_flight");
    expect(f.threads.updates).toBe(before.updates);
    release();
    await f.accepted(question.id);
    expect(f.threads.sends).toBe(before.sends + 1);
    expect(f.threads.updates).toBe(before.updates);
    expect(f.threads.text(row)).toBe(stale);
    expect(f.rows().map(candidate => f.blocks(candidate))).toEqual([[`${question.id}@3`], [`${question.id}@2`]]);
    expect(await f.answerAs(f.card.id, question.id, 2, question.options[0]!.id)).not.toHaveProperty("isError");
  });

  it("autonomous: the same revision with different bytes is not coverage either", async () => {
    const { f, question, row, rewrite } = await queued("autonomous");
    // Revision 2 is queued, but its first option carries another valid ULID.
    const other = rewrite(text => otherOption(question)(text.replace('"revision":1', '"revision":2').replace("Which layout?", "Which layout now?")));
    const before = { updates: f.threads.updates, sends: f.threads.sends };
    const release = holdSends(f);
    await f.revise(question as never, "Which layout now?");
    await waitFor(() => expect(f.route(question.id)).toMatchObject({ revision: 2, delivery: "in_flight" }));
    await quiet();
    expect(f.route(question.id)?.delivery).toBe("in_flight");
    release();
    await f.accepted(question.id);
    expect(f.threads.sends).toBe(before.sends + 1);
    expect(f.threads.updates).toBe(before.updates);
    expect(f.threads.text(row)).toBe(other);
    const sent = f.rows().filter(candidate => candidate !== row);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(parseOracleEnvelope(f.threads.text(sent[0]!))![0]!.json).options[0].id).toBe(question.options[0]!.id);
    expect(await f.answerAs(f.card.id, question.id, 2, question.options[0]!.id)).not.toHaveProperty("isError");
  });

  it("autonomous: a lower queued revision is still replaced in place", async () => {
    const { f, question, row } = await queued("autonomous");
    await f.revise(question as never, "Which layout now?");
    await waitFor(() => expect(f.threads.updates).toBe(1));
    expect(f.rows()).toHaveLength(1);
    expect(f.blocks(row)).toEqual([`${question.id}@2`]);
  });

  it.each([
    ["a higher revision", (text: string) => text.replace('"revision":1', '"revision":3')],
    ["the same revision with other option bytes", (text: string, question: { options: Array<{ id: string }> }) => text.replace('"revision":1', '"revision":2').replace(question.options[0]!.id, ulid(7))],
  ])("test: %s in the queue still suppresses the replayed copy", async (_label, change) => {
    const { f, question, row, rewrite } = await queued("test");
    const held = rewrite(text => change(text, question));
    const before = { updates: f.threads.updates, sends: f.threads.sends };
    await f.revise(question as never, "Which layout now?");
    await quiet();
    expect(f.threads.updates).toBe(before.updates);
    expect(f.threads.sends).toBe(before.sends);
    expect(f.threads.text(row)).toBe(held);
    expect(f.rows()).toHaveLength(1);
  });
});

describe("autonomous blocks that stay in an unsent message", () => {
  const twoBlocks = async () => {
    const f = fixture("autonomous");
    const one = await f.ask(f.card, "One?");
    await waitFor(() => expect(f.rows()).toHaveLength(1));
    await f.accepted(one.id);
    const two = await f.ask(f.card, "Two?");
    await f.accepted(two.id);
    expect(f.blocks()).toEqual([`${one.id}@1`, `${two.id}@1`]);
    const snapshot = { text: f.threads.text(f.rows()[0]!), updates: f.threads.updates, sends: f.threads.sends };
    const rejected = async (question: typeof two, revisions: number[]) => {
      for (const revision of revisions) expect(await f.answerAs(f.card.id, question.id, revision, question.options[0]!.id), `revision ${revision}`).toMatchObject({ isError: true });
      // The block is still there, and nothing was written to the queue or the card by the refused call.
      expect(f.blocks()).toEqual([`${one.id}@1`, `${two.id}@1`]);
      expect(f.threads.text(f.rows()[0]!)).toBe(snapshot.text);
      expect(f.threads.updates).toBe(snapshot.updates);
      expect(f.threads.sends).toBe(snapshot.sends);
    };
    return { f, one, two, rejected };
  };

  it("rejects an answer to a block whose question the owner answered", async () => {
    const { f, one, two, rejected } = await twoBlocks();
    await f.call("answerQuestion", { questionId: two.id, revision: 1, selectedOptionIds: [two.options[1]!.id], authorName: "You" });
    await rejected(two, [1, 2]);
    expect(f.structured.listQuestions(f.card.id).find(question => question.id === two.id)?.answeredBy).toBe("You");
    // The other block in the same message is untouched and still answerable by Oracle.
    expect(await f.answerAs(f.card.id, one.id, 1, one.options[0]!.id)).not.toHaveProperty("isError");
  });

  it("rejects an answer to a block whose question was withdrawn", async () => {
    const { f, two, rejected } = await twoBlocks();
    await f.structured.handlers.withdrawQuestion({ taskId: f.card.id, questionId: two.id, revision: 1, reason: "No longer needed", authorName: "You" });
    await rejected(two, [1, 2]);
  });

  it("saves an opinion when the route went back to the owner", async () => {
    const { f, two } = await twoBlocks();
    expect(returnToOwner(f.bb, { questionId: two.id, revision: 1, generation: 1 }, "test_return")).toBe(true);
    const result = await f.answerAs(f.card.id, two.id, 1, two.options[0]!.id);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ opinion: "saved" });
    expect(f.structured.listQuestions(f.card.id).find(q => q.id === two.id)?.answeredBy).toBeNull();
  });

  it("does not let a later edit or a longer batch authorize an old revision", async () => {
    const { f, one, two } = await twoBlocks();
    const revised = await f.revise(two as never, "Two, revised?");
    await waitFor(() => expect(f.blocks()).toEqual([`${one.id}@1`, `${two.id}@2`]));
    expect(await f.answerAs(f.card.id, two.id, 1, two.options[0]!.id)).toMatchObject({ isError: true });
    await f.accepted(revised.id);
    expect(await f.answerAs(f.card.id, two.id, 2, two.options[0]!.id)).not.toHaveProperty("isError");
  });
});

describe.each(["test", "autonomous"] as const)("a standalone send rejected with an empty value (%s mode)", mode => {
  it.each([["undefined", undefined], ["null", null], ["an empty string", ""]])("is a rejection of unknown outcome, never an acceptance: %s", async (_label, reason) => {
    const f = fixture(mode);
    const warn = vi.spyOn(f.bb.log, "warn");
    f.harness.sdk.stub("threads.send", async () => { throw reason; });
    const question = await f.ask(f.card, "Rejected?");
    if (mode === "autonomous") {
      await waitFor(() => expect(warn.mock.calls.map(call => String(call[0]))).toContainEqual(expect.stringContaining("oracle_send_inconclusive")));
      // Unknown outcome: never accepted and never sent again; the owner can still take it over.
      expect(f.route(question.id)).toMatchObject({ state: "pending", delivery: "in_flight" });
      await quiet();
      expect(f.route(question.id)).toMatchObject({ state: "pending", delivery: "in_flight" });
    } else {
      await waitFor(() => expect(warn.mock.calls.map(call => String(call[0]))).toContainEqual(expect.stringContaining("oracle_send_failed")));
    }
    expect(f.threads.sends).toBe(0);
  });
});
