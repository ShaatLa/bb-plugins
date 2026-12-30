import { afterEach, describe, expect, it, vi } from "vitest";
import { writeOracleBinding, writeOracleCardSetting, writeOracleMode, writeUiOracleEnabled } from "../attention/oracle-settings";
import { closureFixture } from "../closure/fixture";
import { getTaskCostSpans } from "../costs";
import { deliveryHistory } from "../delivery";
import { onThreadGone, onThreadIdle } from "./oracle";
import { createStructuredStore } from "./store";
import { registerOracleAnswerTool } from "./oracle-tool";
import { parseOracleEnvelope } from "./oracle-batch";
import { UI_ORACLE_ANSWER_INSTRUCTIONS, UI_ORACLE_LINK_ANSWER_INSTRUCTIONS, UI_ORACLE_PREFIX } from "./oracle-ui-message";

const ORACLE_PROJECT = "proj_oracle";
const ORACLE = "thr_oracle";
const UI = "thr_ui_oracle";
const ASKER = "thr_asker";
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map((dispose) => dispose())); });

type Mode = "test" | "autonomous";
type Question = { id: string; revision: number; options: { id: string; label: string }[] };
type StartInput = { projectId: string; title: string; brief: string };
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

/** The decision Oracle is autonomous and permanent; `ui` is how the UI Oracle is set, or off. */
async function setup(options: { ui?: Mode | "off"; perCard?: boolean; start?: "refused" } = {}) {
  const f = await closureFixture();
  disposers.push(() => f.harness.dispose());
  f.harness.sdk.stub("threads.events.list", async () => []);
  const db = f.bb.storage.database();
  const starts: StartInput[] = [];
  f.world.spawnGate = async (_method, input) => {
    starts.push(input as StartInput);
    if (options.start === "refused") return { outcome: "refused", tier: "top", reasonCode: "tier_unavailable", message: "No model", retryable: false, skipped: [] };
    const threadId = `thr_card_oracle_${starts.length}`;
    f.world.threads.set(threadId, { projectId: (input as StartInput).projectId });
    return { outcome: "success", threadId, hostId: "host_example", providerId: "codex", model: "model-example" };
  };
  const structured = registerOracleAnswerTool(f.bb, f.store);
  const tool = f.harness.inspection.registrations.agentTools.find(({ name }) => name === "work_board_answer_oracle_question")!;
  for (const id of [ORACLE, UI]) f.world.threads.set(id, { projectId: ORACLE_PROJECT });
  await writeOracleBinding(f.bb, f.project.id, { threadId: ORACLE });
  writeOracleMode(f.bb, f.project.id, "autonomous");
  const ui = options.ui ?? "autonomous";
  if (ui !== "off") {
    writeUiOracleEnabled(f.bb, f.project.id, true);
    await writeOracleBinding(f.bb, f.project.id, { threadId: UI }, undefined, "ui");
    writeOracleMode(f.bb, f.project.id, ui, undefined, "ui");
  }
  if (options.perCard) {
    for (const audience of ["decision", "ui"] as const) {
      writeOracleCardSetting(f.bb, f.project.id, "sessionType", "card", undefined, audience);
      writeOracleCardSetting(f.bb, f.project.id, "cardProject", ORACLE_PROJECT, undefined, audience);
    }
  }
  const card = f.card();
  const attach = (fileName = "mockup.html", taskId = card.id) =>
    f.store.tasks.createAttachment({ taskId, fileName, mime: "text/html", sizeBytes: 10, blobPath: `blob-${fileName}-${Math.random()}`, isImage: false }).id;
  const create = async (input: Record<string, unknown>) =>
    await structured.handlers.createQuestion({ taskId: card.id, kind: "decision", askedByThread: ASKER, prompt: "Which layout?", mode: "single", options: ["Compact", "Spacious"], ...input } as never);
  const ask = async (input: Record<string, unknown> = {}) => (await create(input)).question;
  const check = (input: Record<string, unknown> = {}) => ask({ kind: "check", prompt: "Is the mockup right?", options: ["Approve", "Reject"], ...input });
  const update = async (question: Question, input: Record<string, unknown>) => await structured.handlers.updateQuestion({
    questionId: question.id, revision: question.revision, prompt: "Is the mockup right?", mode: "single", options: question.options, reopen: true, authorName: "Lead", ...input,
  } as never);
  const sent = (threadId: string) => f.world.sent.filter((message) => message.threadId === threadId).map((message) => message.text);
  const uiBlocks = (threadId = UI) => sent(threadId).filter((text) => text.startsWith(UI_ORACLE_PREFIX)).map((text) => JSON.parse(text.slice(UI_ORACLE_PREFIX.length)));
  const recipients = (questionId: string) => [ORACLE, UI].filter((threadId) => sent(threadId).some((text) => text.includes(`"questionId":"${questionId}"`)));
  const route = (questionId: string) => db.prepare<[string], { audience: string; state: string; delivery: string; reason: string | null }>("SELECT audience, state, delivery, reason FROM oracle_routes WHERE question_id=?").get(questionId);
  const delivered = (questionId: string) => vi.waitFor(() => expect(route(questionId)?.delivery).toBe("accepted"));
  const saved = (questionId: string) => structured.listQuestions(card.id).find((question) => question.id === questionId)!;
  const answer = (threadId: string, question: Question, option: number | null, extra: Record<string, unknown> = {}) =>
    tool.execute({ cardId: card.id, questionId: question.id, revision: question.revision, ...(option === null ? {} : { selectedOptionIds: [question.options[option]!.id] }), ...extra } as never,
      { threadId, projectId: ORACLE_PROJECT, signal: new AbortController().signal } as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const ownerAnswer = async (questionId: string, option: number) => {
    const current = saved(questionId);
    return await structured.handlers.answerQuestion({ questionId, revision: current.revision, selectedOptionIds: [current.options[option]!.id], answerText: current.answerText, authorName: "You" } as never);
  };
  const owned = async () => ((await f.harness.callRpc("questionCounts", { taskIds: [card.id] })) as { counts: { unanswered: number }[] }).counts[0]!.unanswered;
  return { ...f, db, starts, structured, card, newCard: f.card, attach, create, ask, check, update, sent, uiBlocks, recipients, route, delivered, saved, answer, ownerAnswer, owned };
}

describe("which Oracle gets a question", () => {
  it.each([
    ["off", { uiDecision: [ORACLE], uiText: [ORACLE], uiCheck: [], decision: [ORACLE], check: [] }],
    ["test", { uiDecision: [UI], uiText: [ORACLE], uiCheck: [UI], decision: [ORACLE], check: [] }],
    ["autonomous", { uiDecision: [UI], uiText: [ORACLE], uiCheck: [UI], decision: [ORACLE], check: [] }],
  ] as const)("sends each question to one recipient with the UI Oracle %s", async (ui, expected) => {
    const f = await setup({ ui });
    const mockup = f.attach();
    const questions = {
      uiDecision: await f.ask({ ui: true, mockup, prompt: "Which button look?" }),
      uiText: await f.ask({ ui: true, prompt: "Which button label?" }),
      uiCheck: await f.check({ ui: true, mockup }),
      decision: await f.ask({ prompt: "Which store?" }),
      check: await f.check({ prompt: "Is the release right?" }),
    };
    for (const [name, question] of Object.entries(questions)) {
      const want = expected[name as keyof typeof expected];
      await vi.waitFor(() => expect(f.recipients(question.id)).toEqual(want));
    }
    await pause();
    for (const [name, question] of Object.entries(questions)) expect(f.recipients(question.id)).toEqual(expected[name as keyof typeof expected]);
    // A test copy is never a route: the owner answers.
    if (ui === "test") expect(f.route(questions.uiCheck.id)).toBeUndefined();
  });

  it("leaves the question with the owner when the UI Oracle has no session", async () => {
    const f = await setup();
    await writeOracleBinding(f.bb, f.project.id, { threadId: null }, undefined, "ui");
    const question = await f.ask({ ui: true, mockup: f.attach() });
    await pause();
    expect(f.recipients(question.id)).toEqual([]);
    expect(f.route(question.id)).toBeUndefined();
    expect(await f.owned()).toBe(1);
  });
});

describe("a mockup added to an interface decision", () => {
  it.each(["unanswered", "answered"])("moves the new revision of an %s question to the UI Oracle", async (state) => {
    const f = await setup();
    const question = await f.ask({ ui: true });
    await f.delivered(question.id);
    expect(f.route(question.id)).toMatchObject({ audience: "decision" });
    if (state === "answered") expect((await f.answer(ORACLE, question, 0)).isError).toBeUndefined();

    const next = (await f.update(f.saved(question.id), { mockup: f.attach(), prompt: "Which layout?", reopen: state === "answered" })).question;
    await f.delivered(question.id);
    expect(f.route(question.id)).toMatchObject({ audience: "ui", state: "assigned" });
    expect(f.uiBlocks()).toEqual([expect.objectContaining({ questionId: question.id, revision: next.revision })]);
    expect((await f.answer(ORACLE, question, 1)).isError).toBe(true);
    expect((await f.answer(ORACLE, next, 1)).isError).toBe(true);
    expect(f.saved(question.id)).toMatchObject({ answeredBy: null, selectedOptionIds: [] });
    expect(f.saved(question.id).history.at(-1)).toMatchObject({ answeredBy: state === "answered" ? "Oracle" : null });
  });
});

describe("a mockup check of the UI Oracle", () => {
  it("carries the file, takes a Reject with remarks once, and comes back with them after the fix", async () => {
    const f = await setup();
    const mockup = f.attach("mockup.html");
    const question = await f.check({ ui: true, mockup });
    await f.delivered(question.id);
    expect(f.uiBlocks()).toEqual([expect.objectContaining({
      cardId: f.card.id, cardKey: "EXA-1", questionId: question.id, revision: 1, mode: "autonomous", kind: "check",
      mockup: expect.objectContaining({ attachmentId: mockup, fileName: "mockup.html", mime: "text/html", sizeBytes: 10 }),
      previous: null, answerInstructions: UI_ORACLE_ANSWER_INSTRUCTIONS,
    })]);
    expect(await f.owned()).toBe(0);

    expect((await f.answer(ORACLE, question, 0)).content[0]!.text).toContain("not authorized");
    expect((await f.answer(UI, question, 1)).content[0]!.text).toContain("A Reject needs your remarks");
    expect((await f.answer(UI, question, null, { answerText: "Looks fine" })).content[0]!.text).toContain("exactly one listed option");
    expect((await f.answer(UI, question, 1, { answerText: "The switch is missing" })).isError).toBeUndefined();
    await vi.waitFor(() => expect(f.sent(ASKER)).toHaveLength(1));
    expect(f.sent(ASKER)[0]).toContain("Answered by UI Oracle (autonomous mode)");
    expect(f.sent(ASKER)[0]).toContain("The switch is missing");
    expect(f.saved(question.id).answeredBy).toBe("UI Oracle");

    const fixed = f.attach("mockup.html");
    const reopened = (await f.update(f.saved(question.id), { mockup: fixed })).question;
    await vi.waitFor(() => expect(f.uiBlocks()).toHaveLength(2));
    expect(f.uiBlocks()[1]).toMatchObject({
      questionId: question.id, revision: reopened.revision, mockup: { attachmentId: fixed },
      previous: { questionId: question.id, answer: "Reject", remarks: "The switch is missing", answeredBy: "UI Oracle", mockupAttachmentId: mockup },
    });

    await f.delivered(question.id);
    expect((await f.answer(UI, reopened, 1, { answerText: "Still missing on a phone" })).isError).toBeUndefined();
    const next = f.attach("mockup.html");
    const unmarked = await f.create({ kind: "check", prompt: "Changed: is it right now?", options: ["Approve", "Reject"], supersedes: { questionId: question.id, revision: f.saved(question.id).revision } });
    expect(unmarked.warnings?.join("\n")).toContain("pass --ui --mockup");
    const replacement = await f.check({ ui: true, mockup: next, prompt: "Changed: is the new one right?", supersedes: { questionId: unmarked.question.id, revision: 1 } });
    await f.delivered(replacement.id);
    // The unmarked link in between was never answered, so there is no round to carry from it.
    expect(f.uiBlocks().at(-1)).toMatchObject({ questionId: replacement.id, previous: null });
  });

  it("carries the replaced check's remarks, and releases the route of the check it replaces", async () => {
    const f = await setup();
    const first = await f.check({ ui: true, mockup: f.attach("a.html") });
    await f.delivered(first.id);
    await f.answer(UI, first, 1, { answerText: "Too wide" });
    const next = await f.check({ ui: true, mockup: f.attach("b.html"), prompt: "Changed: is it narrow enough?", supersedes: { questionId: first.id, revision: f.saved(first.id).revision } });
    await f.delivered(next.id);
    expect(f.uiBlocks().at(-1)).toMatchObject({ questionId: next.id, previous: { questionId: first.id, remarks: "Too wide" } });

    const last = await f.check({ prompt: "Changed: check the release", supersedes: { questionId: next.id, revision: 1 } });
    expect(f.route(next.id)).toMatchObject({ state: "released", reason: "superseded" });
    expect((await f.answer(UI, next, 0)).isError).toBe(true);
    expect(f.route(last.id)).toBeUndefined();
  });

  it("delivers an Approve once, and the owner's takeover with the same choice sends nothing again", async () => {
    const f = await setup();
    const question = await f.check({ ui: true, mockup: f.attach() });
    await f.delivered(question.id);
    expect((await f.answer(UI, question, 0)).isError).toBeUndefined();
    await vi.waitFor(() => expect(f.sent(ASKER)).toHaveLength(1));
    expect(f.sent(ASKER)[0]).toContain("1 of 1 check approved");
    expect(f.sent(ASKER)[0]).not.toContain("The owner confirmed");
    await f.ownerAnswer(question.id, 0);
    await pause();
    expect(f.saved(question.id).answeredBy).toBe("You");
    expect(f.sent(ASKER)).toHaveLength(1);
    // The newest answer wins and is sent; the Oracle can no longer change it.
    await f.ownerAnswer(question.id, 1);
    await vi.waitFor(() => expect(f.sent(ASKER)).toHaveLength(2));
    expect(f.sent(ASKER)[1]).toContain("rejected");
    expect((await f.answer(UI, f.saved(question.id), 0)).isError).toBe(true);
  });

  it("answers a UI decision with a listed option, which the decision Oracle cannot", async () => {
    const f = await setup();
    const ui = await f.ask({ ui: true, mockup: f.attach() });
    const plain = await f.ask({ prompt: "Which store?" });
    await f.delivered(ui.id);
    await f.delivered(plain.id);
    expect((await f.answer(ORACLE, ui, 0)).isError).toBe(true);
    expect((await f.answer(UI, plain, 0)).isError).toBe(true);
    expect((await f.answer(UI, ui, 1)).isError).toBeUndefined();
    await vi.waitFor(() => expect(f.sent(ASKER)).toHaveLength(1));
    expect(f.sent(ASKER)[0]).toContain("Spacious");
    expect(f.saved(ui.id).answeredBy).toBe("UI Oracle");
    const listed = (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions.find((question) => question.id === ui.id) as unknown as { oracle: unknown };
    expect(listed.oracle).toEqual({ state: "answered", threadId: UI, audience: "ui" });
  });
});

describe("back to the owner", () => {
  const open = (f: Awaited<ReturnType<typeof setup>>, id: string) => expect(f.saved(id)).toMatchObject({ answeredBy: null, selectedOptionIds: [] });

  it("returns a check it cannot decide, one of an archived session and one of a turned-off Oracle, without a verdict", async () => {
    const f = await setup();
    const check = () => f.check({ ui: true, mockup: f.attach() });
    const declined = await check();
    await f.delivered(declined.id);
    const result = await f.answer(UI, declined, null, { cannotDecide: true, answerText: "Could not open" });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ routing: "owner", opinion: "saved" });
    const listed = (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions.find(q => q.id === declined.id);
    expect(listed?.opinion).toMatchObject({ audience: "ui", cannotDecide: true, answerText: "Could not open" });
    expect(f.route(declined.id)).toMatchObject({ state: "released", reason: "cannot_decide" });
    open(f, declined.id);

    const archived = await check();
    await f.delivered(archived.id);
    onThreadGone(f.bb, { id: UI }, "archived");
    expect(f.route(archived.id)).toMatchObject({ state: "released", reason: "thread_archived" });
    open(f, archived.id);

    const off = await check();
    await f.delivered(off.id);
    writeUiOracleEnabled(f.bb, f.project.id, false);
    expect(f.route(off.id)).toMatchObject({ state: "released", reason: "settings_changed" });
    open(f, off.id);
    expect(await f.owned()).toBe(3);
    expect(f.sent(ASKER)).toEqual([]);
  });

  it("changes of one Oracle keep the other's held questions", async () => {
    const f = await setup();
    const ui = await f.check({ ui: true, mockup: f.attach() });
    const plain = await f.ask({ prompt: "Which store?" });
    await f.delivered(ui.id);
    await f.delivered(plain.id);
    writeOracleMode(f.bb, f.project.id, "test");
    expect(f.route(plain.id)).toMatchObject({ state: "released" });
    expect(f.route(ui.id)).toMatchObject({ state: "assigned" });
    writeOracleMode(f.bb, f.project.id, "autonomous");
    const again = await f.ask({ prompt: "Which queue?" });
    await f.delivered(again.id);
    writeOracleMode(f.bb, f.project.id, "test", undefined, "ui");
    expect(f.route(ui.id)).toMatchObject({ state: "released", reason: "settings_changed" });
    expect(f.route(again.id)).toMatchObject({ state: "assigned" });
  });

  it("keeps a check whose mockup was removed, and says so", async () => {
    const f = await setup();
    const mockup = f.attach();
    const question = await f.check({ ui: true, mockup });
    await f.delivered(question.id);
    await f.answer(UI, question, 1, { answerText: "Too wide" });
    f.store.tasks.deleteAttachment(mockup);
    const result = await f.update(f.saved(question.id), {});
    expect(result.warnings?.join("\n")).toContain("pass --mockup");
    expect(f.route(question.id)).toMatchObject({ state: "released" });
    open(f, question.id);
    expect(await f.owned()).toBe(1);
  });

  it("returns a question whose card session does not start", async () => {
    const f = await setup({ perCard: true, start: "refused" });
    const question = await f.check({ ui: true, mockup: f.attach() });
    await vi.waitFor(() => expect(f.route(question.id)).toMatchObject({ state: "released", reason: "start_failed" }));
    open(f, question.id);
  });
});

describe("a mockup check by link", () => {
  const FIRST = "http://localhost:3000/settings";
  const FIXED = "http://localhost:3000/settings?v=2";
  const NEXT = "https://staging.example.com/settings";

  it("gives the UI Oracle the link, and the new one with the remarks after a fix, a repeat and a replacement", async () => {
    const f = await setup();
    const question = await f.check({ ui: true, mockup: FIRST });
    await f.delivered(question.id);
    expect(f.uiBlocks()[0]).toMatchObject({ mockup: { url: FIRST }, previous: null, answerInstructions: UI_ORACLE_LINK_ANSWER_INSTRUCTIONS });
    await f.answer(UI, question, 1, { answerText: "Too wide" });

    await f.update(f.saved(question.id), { mockup: FIXED });
    await vi.waitFor(() => expect(f.uiBlocks()).toHaveLength(2));
    expect(f.uiBlocks()[1]).toMatchObject({ mockup: { url: FIXED }, previous: { remarks: "Too wide", mockupAttachmentId: null, mockupUrl: FIRST } });

    // Asked again with no new mockup: the link carries over.
    await f.update(f.saved(question.id), {});
    await f.update(f.saved(question.id), { prompt: "Is it narrow now?" });
    await vi.waitFor(() => expect(f.uiBlocks().at(-1)).toMatchObject({ prompt: "Is it narrow now?", mockup: { url: FIXED }, previous: { mockupUrl: FIRST } }));

    const next = await f.check({ ui: true, mockup: NEXT, prompt: "Changed: is the new one right?", supersedes: { questionId: question.id, revision: f.saved(question.id).revision } });
    await f.delivered(next.id);
    expect(f.uiBlocks().at(-1)).toMatchObject({ questionId: next.id, mockup: { url: NEXT }, previous: { questionId: question.id, remarks: "Too wide", mockupUrl: FIRST } });
  });

  it("leaves a link that does not open with the owner, without a Reject", async () => {
    const f = await setup();
    const question = await f.check({ ui: true, mockup: FIRST });
    await f.delivered(question.id);
    expect((await f.answer(UI, question, null, { cannotDecide: true })).isError).toBeUndefined();
    expect(f.route(question.id)).toMatchObject({ state: "released" });
    expect(await f.owned()).toBe(1);
    const { questions } = (await f.harness.callRpc("listQuestions", { taskId: f.card.id })) as { questions: unknown[] };
    expect(questions).toEqual([expect.objectContaining({ id: question.id, mockupUrl: FIRST, answeredBy: null, selectedOptionIds: [] })]);
  });

  it("copies the link to the UI Oracle in test mode, and refuses other values", async () => {
    const f = await setup({ ui: "test" });
    const question = await f.check({ ui: true, mockup: FIRST });
    await vi.waitFor(() => expect(f.uiBlocks()).toEqual([expect.objectContaining({ questionId: question.id, mockup: { url: FIRST }, answerInstructions: expect.stringContaining("Your opinion is shown to the owner") })]));
    expect(f.route(question.id)).toBeUndefined();
    // Through the RPC contract, which the CLI uses: the raw handler would refuse these as missing attachments.
    const call = (mockup: string) => f.harness.callRpc("createQuestion", { taskId: f.card.id, kind: "check", askedByThread: ASKER, prompt: "Is it right?", mode: "single", options: [], ui: true, mockup });
    for (const mockup of ["file:///tmp/mockup.html", "localhost:3000/settings", "mockup.html"])
      await expect(call(mockup)).rejects.toThrow("rpc input validation failed");
    await expect(call(NEXT)).resolves.toMatchObject({ question: { kind: "check" } });
  });

  it("saves an unavailable opinion without answering the check, even after the owner answered", async () => {
    const f = await setup({ ui: "test" });
    const q = await f.check({ ui: true, mockup: FIRST });
    await f.ownerAnswer(q.id, 0);
    expect((await f.answer(UI, q, null, { cannotDecide: true, answerText: "The page did not open" })).isError).toBeUndefined();
    const { questions } = (await f.harness.callRpc("listQuestions", { taskId: f.card.id })) as { questions: Array<{ opinion: unknown }> };
    expect(questions[0]!.opinion).toMatchObject({ audience: "ui", cannotDecide: true, answerText: "The page did not open" });
    expect(f.saved(q.id).answeredBy).toBe("You");
  });

  it("rejects missing reasons and keeps an edited question free of the earlier opinion", async () => {
    const f = await setup({ ui: "test" });
    const q = await f.check({ ui: true, mockup: FIRST });
    expect((await f.answer(UI, q, null, { cannotDecide: true })).isError).toBe(true);
    expect((await f.answer(ORACLE, q, 0)).isError).toBe(true);
    expect((await f.answer(UI, q, 0)).isError).toBeUndefined();
    const edited = (await f.update(q, { reopen: false, prompt: "Is the updated mockup right?" })).question;
    const { questions } = (await f.harness.callRpc("listQuestions", { taskId: f.card.id })) as { questions: Array<{ opinion?: unknown }> };
    expect(questions[0]!.opinion).toBeUndefined();
    expect((await f.answer(UI, q, 0)).isError).toBe(true);
    expect((await f.answer(UI, edited, 0)).isError).toBeUndefined();
  });
});

describe("one UI Oracle session per card", () => {
  it("is separate from the decision Oracle's, with its own role, time and close", async () => {
    const f = await setup({ perCard: true });
    const plain = await f.ask({ prompt: "Which store?" });
    await f.delivered(plain.id);
    const ui = await f.check({ ui: true, mockup: f.attach() });
    await f.delivered(ui.id);
    expect(f.starts.map(({ title, brief }) => [title, brief.split(".")[0]])).toEqual([
      ["Oracle · EXA-1", "You are the Oracle of card EXA-1"],
      ["UI Oracle · EXA-1", "You are the UI Oracle of card EXA-1, not the decision Oracle"],
    ]);
    expect(f.starts[1]!.brief).toContain("instructions/ui/role.md");
    expect(f.starts[1]!.brief).toContain(`${UI_ORACLE_PREFIX}{`);
    expect(f.starts[1]!.brief).toContain(`"questionId":"${ui.id}"`);
    expect(f.sent("thr_card_oracle_2")).toEqual([]);
    const view = await f.structured.handlers.listQuestions({ taskId: f.card.id });
    expect(view).toMatchObject({ oracleThreadId: "thr_card_oracle_1", uiOracleThreadId: "thr_card_oracle_2" });

    const listed = async (role?: string) => ((await f.harness.callRpc("listTaskThreads", { taskId: f.card.id, reconcile: false, ...(role ? { role } : {}) })) as { oracleSessions?: { threadId: string; role: string }[] }).oracleSessions?.map(({ threadId, role }) => [threadId, role]);
    expect(await listed()).toEqual([["thr_card_oracle_1", "oracle"], ["thr_card_oracle_2", "ui-oracle"]]);
    expect(await listed("ui-oracle")).toEqual([["thr_card_oracle_2", "ui-oracle"]]);
    expect(getTaskCostSpans(f.db, f.card.id).spans.map((span) => span.threadId)).toEqual(["thr_card_oracle_1", "thr_card_oracle_2"]);
    const reported = deliveryHistory(f.db, f.store.tasks, { projectId: "proj_example", from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" }).cards[0]!;
    expect(reported.sessions.map(({ threadId, role }) => [threadId, role]).sort()).toEqual([["thr_card_oracle_1", "oracle"], ["thr_card_oracle_2", "ui-oracle"]]);

    await f.close(f.card);
    await vi.waitFor(() => expect([...f.world.archived].sort()).toEqual(["thr_card_oracle_1", "thr_card_oracle_2"]));
  });

  it.each(["done", "canceled"] as const)("archives the UI Oracle on %s in test mode (busy after idle) and starts a new one after reopening, while keeping open cards and permanent sessions", async (status) => {
    const f = await setup({ ui: "test", perCard: true });
    const other = f.newCard("Open card");
    await f.delivered((await f.ask({ prompt: "Which store?" })).id);
    const uiCheck = await f.check({ ui: true, mockup: f.attach() });
    await vi.waitFor(() => expect(f.starts).toHaveLength(2));
    await f.structured.handlers.createQuestion({ taskId: other.id, kind: "check", askedByThread: ASKER, prompt: "Open mockup?", mode: "single", options: ["Approve", "Reject"], ui: true, mockup: f.attach("open.html", other.id) } as never);
    await vi.waitFor(() => expect(f.starts).toHaveLength(3));
    expect(uiCheck.id).toBeDefined();

    f.world.threads.set("thr_card_oracle_2", { projectId: ORACLE_PROJECT, status: "active", runtime: { displayStatus: "active" } });
    await f.close(f.card, undefined, status);
    await vi.waitFor(() => expect(f.world.archived).toEqual(["thr_card_oracle_1"]));
    expect(f.world.archived).not.toContain("thr_card_oracle_2");
    expect(f.world.archived).not.toContain("thr_card_oracle_3");

    f.store.tasks.updateTask(f.card.id, { status: "in_progress" });
    await f.check({ ui: true, mockup: f.attach("reopened.html") });
    await vi.waitFor(() => expect(f.starts).toHaveLength(4));
    expect(f.starts[3]!.title).toBe("UI Oracle · EXA-1");

    await f.emit("thread.active", "thr_card_oracle_2");
    f.world.threads.set("thr_card_oracle_2", { projectId: ORACLE_PROJECT, status: "idle" });
    await f.emit("thread.idle", "thr_card_oracle_2");
    await vi.waitFor(() => expect([...f.world.archived].sort()).toEqual(["thr_card_oracle_1", "thr_card_oracle_2"]));
    expect(f.db.prepare<[], { thread_id: string }>("SELECT thread_id FROM oracle_sessions ORDER BY thread_id").all().map((row) => row.thread_id)).toEqual(["thr_card_oracle_3", "thr_card_oracle_4"]);

    writeOracleCardSetting(f.bb, f.project.id, "sessionType", "permanent", undefined, "ui");
    const permanent = f.newCard("Permanent");
    const permCheck = await f.structured.handlers.createQuestion({ taskId: permanent.id, kind: "check", askedByThread: ASKER, prompt: "Permanent mockup?", mode: "single", options: ["Approve", "Reject"], ui: true, mockup: f.attach("perm.html", permanent.id) } as never);
    await vi.waitFor(() => expect(f.recipients(permCheck.question.id)).toEqual([UI]));
    await f.close(other);
    await f.close(permanent);
    await vi.waitFor(() => expect(f.world.archived).toContain("thr_card_oracle_3"));
    expect(f.world.archived).not.toContain(UI);
    expect(f.world.archived).not.toContain(ORACLE);
  });
});

describe("the question a card's UI Oracle is started for", () => {
  it("is in the brief and no message, and the session answers it", async () => {
    const f = await setup({ perCard: true });
    const question = await f.check({ ui: true, mockup: f.attach() });
    await f.delivered(question.id);
    expect(f.starts[0]!.brief).toContain(`"questionId":"${question.id}"`);
    expect(f.world.sent).toEqual([]);
    expect((await f.answer("thr_card_oracle_1", question, 0)).isError).toBeUndefined();
    expect(f.saved(question.id)).toMatchObject({ answeredBy: "UI Oracle" });
  });
});

describe("asking and settings", () => {
  it("refuses a check without a mockup, a foreign or unmarked mockup, one session for both and the reserved name", async () => {
    const f = await setup();
    const other = f.newCard("Other");
    const mockup = f.attach();
    await expect(f.check({ ui: true })).rejects.toThrow(/needs --mockup/);
    await expect(f.check({ mockup })).rejects.toThrow("--mockup requires --ui");
    await expect(f.check({ ui: true, mockup: f.attach("other.html", other.id) })).rejects.toThrow(/is not on EXA-1/);
    const comment = f.store.tasks.createComment({ taskId: f.card.id, kind: "agent", authorName: "Lead", body: "Mockup" });
    const onComment = f.store.tasks.createAttachment({ commentId: comment.id, fileName: "c.html", mime: "text/html", sizeBytes: 1, blobPath: "blob-comment", isImage: false }).id;
    await expect(f.check({ ui: true, mockup: onComment })).resolves.toBeDefined();
    const plain = await f.ask({ prompt: "Which store?" });
    await expect(f.update(plain, { mockup, prompt: "Which store?", reopen: false })).rejects.toThrow(/asked with --ui/);
    await expect(writeOracleBinding(f.bb, f.project.id, { threadId: ORACLE }, undefined, "ui")).rejects.toThrow(/both/);
    await expect(writeOracleBinding(f.bb, f.project.id, { threadId: UI })).rejects.toThrow(/both/);
    await expect(f.harness.callRpc("answerQuestion", { questionId: plain.id, revision: 1, selectedOptionIds: [plain.options[0]!.id], authorName: "ui oracle" })).rejects.toThrow("The author name UI Oracle is reserved");
  });

  it("asks from the CLI with --ui and --mockup and lists the UI Oracle's session by name", async () => {
    const f = await setup({ perCard: true });
    const added = await f.harness.runCli(["question", "add", "EXA-1", "--kind", "check", "--ui", "--mockup", f.attach(), "--prompt", "Is it right?"]);
    expect(added.exitCode, added.stderr).toBe(0);
    await vi.waitFor(() => expect(f.starts[0]?.brief).toContain(UI_ORACLE_PREFIX));
    await vi.waitFor(async () => expect((await f.harness.runCli(["threads", "EXA-1"])).stdout).toContain("UI Oracle · EXA-1"));
  });

  it("takes a --ui decision without --mockup and says it went as an ordinary one", async () => {
    const f = await setup();
    const add = (...extra: string[]) => f.harness.runCli(["question", "add", "EXA-1", "--kind", "decision", "--ui", "--prompt", "Which layout?", "--option", "Compact", "--option", "Spacious", ...extra]);
    const bare = await add();
    expect(bare.exitCode, bare.stderr).toBe(0);
    expect(bare.stdout).toMatch(/^Warning: .*goes as an ordinary decision.*UI Oracle.*--mockup/m);
    expect((await add("--mockup", f.attach())).stdout).not.toContain("Warning: This question has no mockup");
  });

  it("reports the UI Oracle's keys, off by default", async () => {
    const f = await setup({ ui: "off" });
    expect(((await f.harness.callRpc("config.get", { projectId: f.project.id })) as { values: Record<string, unknown> }).values).toMatchObject({
      uiOracleEnabled: "off", uiOracleMode: "test", uiOracleThread: null, uiOracleProject: null, uiOracleSessionType: "permanent", oracleThread: ORACLE, oracleMode: "autonomous",
    });
    await expect(f.harness.callRpc("config.set", { projectId: f.project.id, key: "uiOracleProject", value: "proj_oracle" })).rejects.toThrow(/read-only/);
    await expect(f.harness.callRpc("config.set", { projectId: f.project.id, key: "uiOracleEnabled", value: "on" })).rejects.toThrow(/project manager/);
  });
});

describe("explicit Oracle opinions on owner checks", () => {
  it.each(["test", "autonomous"] as const)("keeps the check with the owner in %s mode and sends only once", async mode => {
    const f = await setup({ ui: "off" });
    writeOracleMode(f.bb, f.project.id, mode);
    const question = await f.check();
    const view = async () => (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions.find(q => q.id === question.id)!;
    expect((await view()).oracleOpinionRequest).toEqual({ state: "available" });
    const before = await f.owned();
    await Promise.all([f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision }), f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision })]);
    await vi.waitFor(() => expect(f.sent(ORACLE).filter(text => text.includes(`"questionId":"${question.id}"`))).toHaveLength(1));
    expect(f.sent(ORACLE)[0]).toContain('"mode":"test"');
    expect(f.sent(ORACLE)[0]).toContain("Do not enter the live product");
    expect(parseOracleEnvelope(f.sent(ORACLE)[0]!)?.[0]).toMatchObject({ questionId: question.id, mode: "test" });
    expect(f.route(question.id)).toBeUndefined();
    expect(await f.owned()).toBe(before);
    expect((await view()).oracleOpinionRequest).toEqual({ state: "pending" });
    const result = await f.answer(ORACLE, question, 0, { answerText: "Looks good" });
    expect(result.isError).not.toBe(true);
    expect((await view()).opinion).toMatchObject({ audience: "decision", answerText: "Looks good" });
    expect(f.saved(question.id).answeredBy).toBeNull();
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    expect(f.sent(ORACLE).filter(text => text.includes(`"questionId":"${question.id}"`))).toHaveLength(1);
  });

  it("retains an opinion when the owner answers while Oracle is thinking", async () => {
    const f = await setup({ ui: "off" });
    const question = await f.check();
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(() => expect(f.sent(ORACLE)).toHaveLength(1));
    await f.ownerAnswer(question.id, 0);
    const result = await f.answer(ORACLE, question, null, { cannotDecide: true, answerText: "The live product is required." });
    expect(result.isError).not.toBe(true);
    const listed = (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions.find(q => q.id === question.id)!;
    expect(listed.answeredBy).toBe("You");
    expect(listed.opinion).toMatchObject({ cannotDecide: true, answerText: "The live product is required." });
  });

  it("starts the card session and exposes a refusal with retry", async () => {
    const f = await setup({ ui: "off", perCard: true, start: "refused" });
    const question = await f.check();
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(async () => expect((await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions[0]!.oracleOpinionRequest).toMatchObject({ state: "failed", reason: expect.stringContaining("tier_unavailable") }));
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(() => expect(f.starts).toHaveLength(2));
    expect(f.route(question.id)).toBeUndefined();
  });

  it("does not offer a decision Oracle opinion for a mockup check or a decision", async () => {
    const f = await setup();
    const check = await f.check({ ui: true, mockup: f.attach() });
    const decision = await f.ask();
    const list = (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions;
    expect(list.find(q => q.id === check.id)?.oracleOpinionRequest).toBeUndefined();
    expect(list.find(q => q.id === decision.id)?.oracleOpinionRequest).toBeUndefined();
    expect(() => f.structured.handlers.requestOracleOpinion({ questionId: check.id, revision: check.revision })).toThrow();
  });

  it("allows a fresh request after the question changes", async () => {
    const f = await setup({ ui: "off" });
    const question = await f.check();
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(() => expect(f.sent(ORACLE)).toHaveLength(1));
    const edited = (await f.update(question, { prompt: "Is the updated text right?", reopen: false })).question;
    const listed = (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions.find(q => q.id === question.id)!;
    expect(listed.oracleOpinionRequest).toEqual({ state: "available" });
    await f.structured.handlers.requestOracleOpinion({ questionId: edited.id, revision: edited.revision });
    await vi.waitFor(() => expect(f.sent(ORACLE)).toHaveLength(2));
    expect((await f.answer(ORACLE, question, 0)).isError).toBe(true);
    expect((await f.answer(ORACLE, edited, 0)).isError).not.toBe(true);
  });


  it("starts and reuses the card Oracle session for explicit requests", async () => {
    const f = await setup({ ui: "off", perCard: true });
    const first = await f.check();
    await f.structured.handlers.requestOracleOpinion({ questionId: first.id, revision: first.revision });
    await vi.waitFor(() => expect(f.starts).toHaveLength(1));
    await vi.waitFor(async () => expect((await f.structured.handlers.listQuestions({ taskId: f.card.id })).oracleThreadId).toBe("thr_card_oracle_1"));
    expect(f.starts[0]!.brief).toContain(`"questionId":"${first.id}"`);
    expect((await f.answer("thr_card_oracle_1", first, 0)).isError).not.toBe(true);
    const second = await f.check({ prompt: "Check the second text?" });
    await f.structured.handlers.requestOracleOpinion({ questionId: second.id, revision: second.revision });
    await vi.waitFor(() => expect(f.sent("thr_card_oracle_1")).toHaveLength(1));
    expect(f.starts).toHaveLength(1);
  });

  it("exposes a definite delivery failure and permits retry", async () => {
    const f = await setup({ ui: "off" });
    f.harness.sdk.stub("threads.send", async () => { throw Object.assign(new Error("unavailable"), { status: 400 }); });
    const question = await f.check();
    const view = async () => (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions.find(q => q.id === question.id)!;
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(async () => expect((await view()).oracleOpinionRequest).toMatchObject({ state: "failed" }));
    f.harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(async () => expect((await view()).oracleOpinionRequest).toMatchObject({ state: "pending" }));
  });


  it("fails a taken unanswered turn and does not mistake an old turn for a retry", async () => {
    const f = await setup({ ui: "off" });
    const events: Array<{ seq: number; type: string; data: unknown; scope: { kind: string; turnId?: string } }> = [];
    f.harness.sdk.stub("threads.list", async () => [f.thread(ORACLE, { activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeWorkflowCount: 0 } } as never)]);
    f.harness.sdk.stub("threads.events.list", async ({ types, beforeSeq, limit }: { types: string[]; beforeSeq?: string; limit: string }) => events.filter(e => types.includes(e.type) && (!beforeSeq || e.seq < Number(beforeSeq))).reverse().slice(0, Number(limit)));
    const endTurn = (index: number) => {
      const n = index + 1, turnId = `turn_${n}`, requestId = `req_${n}`;
      events.push({ seq: events.length + 1, type: "client/turn/requested", data: { requestId, input: [{ type: "text", text: f.sent(ORACLE)[index] }] }, scope: { kind: "thread" } });
      events.push({ seq: events.length + 1, type: "turn/input/accepted", data: { clientRequestId: requestId }, scope: { kind: "turn", turnId } });
      events.push({ seq: events.length + 1, type: "turn/completed", data: {}, scope: { kind: "turn", turnId } });
    };
    const question = await f.check();
    const view = async () => (await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions.find(q => q.id === question.id)!;
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(() => expect(f.sent(ORACLE)).toHaveLength(1));
    endTurn(0);
    await onThreadIdle(f.bb, ORACLE);
    expect((await view()).oracleOpinionRequest).toMatchObject({ state: "failed", reason: expect.stringContaining("without saving") });
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(() => expect(f.sent(ORACLE)).toHaveLength(2));
    await onThreadIdle(f.bb, ORACLE);
    expect((await view()).oracleOpinionRequest).toEqual({ state: "pending" });
    endTurn(1);
    await onThreadIdle(f.bb, ORACLE);
    expect((await view()).oracleOpinionRequest).toMatchObject({ state: "failed" });
  });

  it("forgets a pending request when the plugin restarts", async () => {
    const f = await setup({ ui: "off" });
    const question = await f.check();
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    const restarted = createStructuredStore(Object.create(f.bb) as typeof f.bb, f.store);
    const view = (await restarted.handlers.listQuestions({ taskId: f.card.id })).questions.find(q => q.id === question.id)!;
    expect(view.oracleOpinionRequest).toEqual({ state: "available" });
  });


  it("reports a failed first turn even when it ended before the session bound", async () => {
    const f = await setup({ ui: "off", perCard: true });
    f.world.spawnGate = async (_method, input) => {
      f.world.threads.set("thr_first_error", { projectId: (input as StartInput).projectId, status: "error" });
      return { outcome: "success", threadId: "thr_first_error", hostId: "host_example", providerId: "codex", model: "model-example" };
    };
    const question = await f.check();
    await f.structured.handlers.requestOracleOpinion({ questionId: question.id, revision: question.revision });
    await vi.waitFor(async () => expect((await f.structured.handlers.listQuestions({ taskId: f.card.id })).questions.find(q => q.id === question.id)?.oracleOpinionRequest).toMatchObject({ state: "failed", reason: "Oracle session failed" }));
  });

});
