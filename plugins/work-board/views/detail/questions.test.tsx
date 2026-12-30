// @vitest-environment jsdom
import { registerAttachments, saveAttachmentFromBytes } from "../../attachments";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHarness,
} from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { readAnswerDraft } from "./answer-draft";
import * as answerDraft from "./answer-draft";
import { createStore, registerTasksApi } from "../../api";
import { tasksRpcContract, type TaskQuestion } from "../../shared/contract";
import { createStructuredStore } from "../../structured/store";
import { ORACLE_ANSWER_TOOL } from "../../structured/oracle";
import { registerOracleAnswerTool } from "../../structured/oracle-tool";
import { refreshCheckFlow } from "../../db/check-flow";
import { taskTab } from "../../test-fixtures.js";
import { stubDetailWidth } from "./test-width.js";

window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
const setDetailWidth = stubDetailWidth(1000);
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});
function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerAttachments(bb, store.tasks);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({
    name: "Questions",
    prefix: "Q",
    color: "blue",
    linkedBbProjectId: "proj_questions",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    title: "Make a decision",
  });
  const rpc: Record<string, (input: unknown) => Promise<unknown>> =
    Object.fromEntries(
      Object.keys(tasksRpcContract).map((method) => [
        method,
        (input: unknown) => harness.callRpc(method, input),
      ]),
    );
  return {
    bb,
    store,
    project,
    task,
    rpc,
    structured: createStructuredStore(bb, store),
  };
}

it("reveals a live Oracle opinion inside the question only when opened", async () => {
  const { task, project, rpc, structured, bb } = setup();
  const { question } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "Check the design?", mode: "single", options: ["Approve", "Reject"] });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const group = await slot.findByRole("group", { name: "Check the design?" });
  expect(within(group).queryByText("UI Oracle opinion")).toBeNull();
  const save = (opinion: object) => bb.storage.database().prepare("INSERT OR REPLACE INTO oracle_opinions(question_id, revision, payload) VALUES (?, ?, ?)").run(question.id, question.revision, JSON.stringify(opinion));
  save({ audience: "ui", selectedOptionIds: [question.options[1]!.id], answerText: "The action is unclear", cannotDecide: false });
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id, projectId: project.id });
  const disclosure = (await within(group).findByText("UI Oracle opinion")).closest("details")!;
  expect(disclosure.open).toBe(false);
  expect(disclosure.closest("fieldset")).toBe(group);
  fireEvent.click(within(disclosure).getByText("UI Oracle opinion"));
  expect(disclosure.open).toBe(true);
  expect(within(disclosure).getByText("The action is unclear")).toBeTruthy();
  save({ audience: "ui", selectedOptionIds: [], answerText: "The mockup did not open", cannotDecide: true });
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id, projectId: project.id });
  const unavailable = (await within(group).findByText("UI Oracle opinion unavailable")).closest("details")!;
  fireEvent.click(within(unavailable).getByText("UI Oracle opinion unavailable"));
  expect(within(unavailable).getByText("The mockup did not open")).toBeTruthy();
});

it("does not restore answer files after the question view unmounts", async () => {
  const { task, rpc, structured } = setup();
  await structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: task.id, prompt: "Draft files?", mode: "single", options: ["Yes"] });
  let resolve!: (files: File[]) => void;
  const read = vi.spyOn(answerDraft, "readAnswerFiles").mockImplementation(() => new Promise<File[]>(done => { resolve = done; }));
  const write = vi.spyOn(answerDraft, "writeAnswerFiles");
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  await slot.findByRole("group", { name: "Draft files?" });
  await waitFor(() => expect(read).toHaveBeenCalled());
  slot.lifecycle.unmount();
  resolve([new File(["saved"], "saved.txt")]);
  await Promise.resolve();
  expect(write).not.toHaveBeenCalled();
});

it("shows the mockup link of the current revision on the owner's check", async () => {
  const { task, rpc, structured } = setup();
  const { question } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "Is the mockup right?", mode: "single", options: ["Approve", "Reject"], ui: true, mockup: "http://localhost:3000/settings" });
  await structured.handlers.updateQuestion({ questionId: question.id, revision: 1, prompt: question.prompt, mode: "single", options: question.options, authorName: "Lead", mockup: "http://localhost:3000/settings?v=2" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const check = await slot.findByRole("group", { name: "Is the mockup right?" });
  expect(within(check).getByRole("link", { name: "http://localhost:3000/settings?v=2" }).getAttribute("href")).toBe("http://localhost:3000/settings?v=2");
});

/** Opens Earlier and the answer form of its only confirmed or answered check. */
async function changeAnswer(slot: ReturnType<typeof renderSlot>) {
  fireEvent.click(await slot.findByText(/^Earlier \(/));
  fireEvent.click(await slot.findByRole("button", { name: "Change answer" }));
}

it("moves an answered iteration decision into Earlier and opens it from the Plan status to change the answer", async () => {
  const { task, project, rpc, store } = setup();
  store.tasks.updateProject(project.id, { planning: "optional", maxPlanIterations: 1 });
  const author = { kind: "agent", name: "Planner", threadId: "thr_example" };
  const write = (baseVersion: number) => rpc.saveTaskPlan!({
    taskId: task.id, op: "replace", baseVersion, author, summary: "Plan", body: `Plan ${baseVersion}`, editKind: "defect",
  });
  await write(0);
  await rpc.setTaskPlanState!({ taskId: task.id, state: "approved", author: { kind: "person", name: "You", threadId: null } });
  expect(await write(1)).toMatchObject({ error: { code: "plan_iteration_limit" } });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const link = await slot.findByRole("link", { name: "Waiting for your decision" });
  const questions = await slot.findByRole("region", { name: "Questions" });
  const { questions: [initial] } = await rpc.listQuestions!({ taskId: task.id }) as { questions: TaskQuestion[] };
  const target = slot.container.querySelector(link.getAttribute("href")!);
  expect(target?.closest("details")).toBeNull();
  expect(target?.contains(within(questions).getByRole("radio", { name: /^allow \d+ more plan revisions?/i }))).toBe(true);
  const scroll = vi.fn();
  Object.defineProperty(target, "scrollIntoView", { value: scroll });
  fireEvent.click(link);
  expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
  expect(slot.queryByRole("spinbutton", { name: "Additional plan versions" })).toBeNull();
  expect(slot.queryByRole("button", { name: "Allow more versions" })).toBeNull();
  fireEvent.click(within(questions).getByRole("radio", { name: /split/i }));
  fireEvent.click(within(questions).getByRole("button", { name: "Save answer" }));
  const splitLink = await slot.findByRole("link", { name: "Splitting · plan frozen" });
  const earlier = (await within(questions).findByText("Earlier (1)")).closest("details");
  expect(earlier?.open).toBe(false);
  expect(earlier?.contains(slot.container.querySelector(splitLink.getAttribute("href")!))).toBe(true);
  expect(earlier?.contains(within(questions).getByRole("button", { name: "Save answer" }))).toBe(true);
  fireEvent.click(splitLink);
  expect(earlier?.open).toBe(true);
  fireEvent.click(within(questions).getByRole("radio", { name: /^allow \d+ more plan revisions?/i }));
  expect(within(questions).getByText(/1 additional version/i)).toBeTruthy();
  fireEvent.click(within(questions).getByRole("button", { name: "Save answer" }));
  expect((await slot.findByRole("link", { name: "Allowed up to 2 versions" })).getAttribute("href")).toBe(link.getAttribute("href"));
  const { questions: [changed] } = await rpc.listQuestions!({ taskId: task.id }) as { questions: TaskQuestion[] };
  expect(changed).toMatchObject({ id: initial!.id, revision: initial!.revision + 2, options: initial!.options });
  expect(within(questions).queryByRole("button", { name: "Edit question" })).toBeNull();
});

/** Binds an autonomous Oracle to the fixture tracker and returns a caller of the native answer tool; the route is marked accepted without any live send. */
function oracle(f: ReturnType<typeof setup>) {
  const harness = harnesses.at(-1)!;
  const db = f.bb.storage.database();
  db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id, mode) VALUES (?, 'proj_questions', 'thr_oracle', 'autonomous')").run(f.project.id);
  registerOracleAnswerTool(f.bb, f.store);
  const tool = harness.inspection.registrations.agentTools.find(({ name }) => name === ORACLE_ANSWER_TOOL)!;
  return {
    accept: () => db.prepare("UPDATE oracle_routes SET delivery='accepted', state='assigned' WHERE state='pending'").run(),
    answer: (input: Record<string, unknown>) => tool.execute({ cardId: f.task.id, ...input } as never, { threadId: "thr_oracle", projectId: "proj_questions", signal: new AbortController().signal } as never) as Promise<{ isError?: boolean }>,
  };
}

it("shows Oracle's wait and lets the owner take over an unchanged Oracle answer in the ordinary form", async () => {
  const f = setup();
  const o = oracle(f);
  const { question } = await f.structured.handlers.createQuestion({ taskId: f.task.id, kind: "decision", askedByThread: null, prompt: "Pick a layout?", mode: "single", options: ["Compact", "Spacious"] });
  o.accept();
  const waiting = renderSlot(app.navPanels[0]!, { subPath: `task/${f.task.key}` }, { rpc: f.rpc });
  expect((await waiting.findByText(/Waiting for Oracle/)).textContent).toMatch(/Waiting for Oracle/);
  cleanup();
  expect((await o.answer({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id] })).isError).toBeUndefined();
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${f.task.key}` }, { rpc: f.rpc });
  const take = await slot.findByRole("button", { name: "Take over answer" });
  expect(take).toHaveProperty("disabled", false);
  fireEvent.click(take);
  await waitFor(() => expect(f.structured.listQuestions(f.task.id)[0]).toMatchObject({ answeredBy: "You", selectedOptionIds: [question.options[0]!.id], revision: 3 }));
  expect(f.bb.storage.database().prepare("SELECT state FROM oracle_routes").get()).toEqual({ state: "released" });
});

function limited(f: ReturnType<typeof setup>) {
  f.store.tasks.updateProject(f.project.id, { planning: "optional", maxPlanIterations: 1 });
  const author = { kind: "agent", name: "Planner", threadId: "thr_example" };
  const write = (baseVersion: number) => f.rpc.saveTaskPlan!({ taskId: f.task.id, op: "replace", baseVersion, author, summary: "Plan", body: `Plan ${baseVersion}`, editKind: "defect" });
  return async () => {
    await write(0);
    await f.rpc.setTaskPlanState!({ taskId: f.task.id, state: "approved", author: { kind: "person", name: "You", threadId: null } });
    expect(await write(1)).toMatchObject({ error: { code: "plan_iteration_limit" } });
  };
}

it.each([["allow", /^allow \d+ more plan revisions?/i], ["reduce", /reduce|minimum/i]])("lets the owner take over Oracle's %s decision in the iteration form without repeating its outcome", async (_name, option) => {
  const f = setup();
  const o = oracle(f);
  await limited(f)();
  o.accept();
  const { questions: [asked] } = await f.rpc.listQuestions!({ taskId: f.task.id }) as { questions: Array<TaskQuestion & { oracle?: { state: string } }> };
  expect(asked!.oracle).toMatchObject({ state: "assigned" });
  const waiting = renderSlot(app.navPanels[0]!, { subPath: `task/${f.task.key}` }, { rpc: f.rpc });
  expect((await within(await waiting.findByRole("region", { name: "Questions" })).findByText(/Waiting for Oracle/)).textContent).toMatch(/off your list/);
  cleanup();
  const chosen = asked!.options.find(candidate => option.test(candidate.label))!;
  expect((await o.answer({ questionId: asked!.id, revision: 1, selectedOptionIds: [chosen.id] })).isError).toBeUndefined();
  const notices = () => f.bb.storage.database().prepare("SELECT COUNT(*) AS n FROM plan_iteration_notices").get();
  const noticesBefore = notices();
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${f.task.key}` }, { rpc: f.rpc });
  const questions = await slot.findByRole("region", { name: "Questions" });
  const earlier = questions.querySelector("details");
  if (earlier && !earlier.open) fireEvent.click(earlier.querySelector("summary")!);
  expect((await within(questions).findByText(/Answered by/)).textContent).toMatch(/Oracle/);
  fireEvent.click(await within(questions).findByRole("button", { name: "Take over answer" }));
  await waitFor(async () => expect(((await f.rpc.listQuestions!({ taskId: f.task.id })) as { questions: TaskQuestion[] }).questions[0]).toMatchObject({ answeredBy: "Owner app", selectedOptionIds: [chosen.id], revision: 3 }));
  expect(notices()).toEqual(noticesBefore);
});

describe("question and evidence UI", () => {
  it("shows the manager's attribution on a completed check in Earlier", async () => {
    const { bb, project, task, rpc, structured } = setup();
    bb.storage.database().prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at) VALUES (?, ?, ?)").run(project.id, "thr_manager", new Date().toISOString());
    const { question } = await structured.handlers.createQuestion({ taskId: task.id, askedByThread: null, kind: "check", prompt: "Does the view render?", mode: "single", options: [] });
    await structured.answerQuestionFromSession({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id], authorName: "agent (thr_manager)" }, "thr_manager", "Please confirm this check for me.");
    const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    const earlier = await slot.findByText("Earlier (1)");
    fireEvent.click(earlier);
    const attribution = await within(earlier.closest("details")!).findByText(/for the owner/);
    expect(attribution.textContent).toMatch(/Answered by .* for the owner/);
  });

  it.each([false, true])("uploads selected/pasted/dropped files before answering and cleans up on failure=%s", async fails => {
    const { task, rpc, structured, store } = setup();
    const { question } = await structured.handlers.createQuestion({ taskId: task.id, kind: "decision", askedByThread: null, prompt: "Approve files?", mode: "single", options: ["Yes"] });
    const uploaded: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/token")) return { ok: true, json: async () => ({ token: "test" }) };
      if (url.includes("/attachments/upload")) {
        const file = init!.body as File;
        const attachment = await saveAttachmentFromBytes(store.tasks, new Uint8Array(file.size), { taskId: task.id, fileName: file.name, mime: file.type });
        uploaded.push(attachment.id);
        return { ok: true, json: async () => ({ attachmentId: attachment.id, url: "/download" }) };
      }
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const save = rpc.answerQuestion!;
    rpc.answerQuestion = async input => {
      expect(uploaded).toHaveLength(3);
      if (fails) throw new Error("Answer failed");
      return save(input);
    };
    const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    const answer = await slot.findByRole("textbox", { name: "Your answer" });
    const image = new File(["png"], "screen.png", { type: "image/png" });
    fireEvent.change(slot.getByLabelText("Answer files"), { target: { files: [image] } });
    expect(slot.getByRole("button", { name: "Attach files" })).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Preview screen.png" }));
    // The SDK lightbox renders the full image next to the thumbnail.
    expect(slot.getAllByRole("img", { name: "screen.png" })).toHaveLength(2);
    fireEvent.paste(answer, { clipboardData: { files: [new File(["log"], "log.txt", { type: "text/plain" })] } });
    fireEvent.drop(answer, { dataTransfer: { files: [new File(["drop"], "drop.txt", { type: "text/plain" })] } });
    expect(slot.getByRole("button", { name: "Save answer" })).toHaveProperty("disabled", true);
    fireEvent.click(slot.getByRole("radio", { name: "Yes" }));
    fireEvent.click(slot.getByRole("button", { name: "Save answer" }));
    if (fails) {
      await slot.findByText("Answer failed");
      await waitFor(() => expect(store.tasks.listAttachmentsForTask(task.id)).toEqual([]));
      expect(uploaded.every(id => !store.tasks.getAttachment(id))).toBe(true);
    } else {
      await slot.findByText("Earlier (1)");
      const section = slot.getByRole("region", { name: "Questions" });
      await waitFor(() => expect(within(section).getByRole("img", { name: "screen.png", hidden: true })).toBeTruthy());
      expect(within(section).getByText("log.txt").closest("a")?.getAttribute("download")).toBe("log.txt");
      fireEvent.click(within(section).getByRole("img", { name: "screen.png", hidden: true }));
      expect(slot.getByRole("dialog", { name: "screen.png" })).toBeTruthy();
      expect(structured.listQuestions(task.id)[0]?.answeredBy).toBe("You");
      expect(store.tasks.listAttachmentsForTask(task.id)).toEqual([]);
    }
  });

  it("creates and edits bold recommendations without preselecting an answer", async () => {
    const { task, rpc, structured } = setup();
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: `task/${task.key}` },
      { rpc },
    );
    fireEvent.click(
      within(await slot.findByRole("complementary")).getByRole("button", {
        name: "Add question",
      }),
    );
    fireEvent.change(slot.getByRole("textbox", { name: "Question" }), {
      target: { value: "Which approach?" },
    });
    for (const [index, label] of ["A", "B"].entries())
      fireEvent.change(
        slot.getByRole("textbox", { name: `Option ${index + 1}` }),
        { target: { value: label } },
      );
    fireEvent.click(
      slot.getByRole("checkbox", { name: "Allow multiple answers" }),
    );
    fireEvent.click(slot.getByRole("checkbox", { name: "Recommend option 1" }));
    fireEvent.click(slot.getByRole("checkbox", { name: "Recommend option 2" }));
    fireEvent.click(
      slot.getByRole("checkbox", { name: "Allow multiple answers" }),
    );
    expect(
      slot.getByRole("checkbox", { name: "Recommend option 2" }),
    ).toHaveProperty("checked", false);
    fireEvent.change(
      slot.getByRole("textbox", { name: "Recommendation reason 1" }),
      { target: { value: "Safer" } },
    );
    fireEvent.click(slot.getByRole("button", { name: "Create question" }));
    const group = await slot.findByRole("group", { name: "Which approach?" });
    const choice = within(group).getByRole("radio", { name: /A/ });
    expect(choice).toHaveProperty("checked", false);
    expect(choice.closest("label")?.querySelector("strong")?.textContent).toBe(
      "A",
    );
    expect(within(group).getByText("Safer")).toBeTruthy();
    expect(structured.listQuestions(task.id)[0]?.selectedOptionIds).toEqual([]);
    fireEvent.click(
      within(group).getByRole("button", { name: "Edit question" }),
    );
    fireEvent.click(slot.getByRole("checkbox", { name: "Recommend option 2" }));
    fireEvent.click(slot.getByRole("button", { name: "Save question" }));
    await waitFor(() =>
      expect(
        structured.listQuestions(task.id)[0]?.options[1]?.recommended,
      ).toBe(true),
    );
    await waitFor(() =>
      expect(slot.queryByRole("textbox", { name: "Question" })).toBeNull(),
    );
    const current = structured.listQuestions(task.id)[0]!;
    expect(current.options[0]!.recommended).toBeUndefined();
    expect(current.history[0]!.options[0]).toMatchObject({
      recommended: true,
      recommendationReason: "Safer",
    });
  });

  it("renders explicit legacy recommendation suffixes in bold without changing their stored labels", async () => {
    const { task, rpc, structured } = setup();
    await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
      taskId: task.id,
      prompt: "Legacy?",
      mode: "single",
      options: ["A (рекомендую)", "B"],
    });
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: `task/${task.key}` },
      { rpc },
    );
    const group = await slot.findByRole("group", { name: "Legacy?" });
    const choice = within(group).getByRole("radio", { name: "A" });
    expect(choice).toHaveProperty("checked", false);
    expect(choice.closest("label")?.querySelector("strong")?.textContent).toBe(
      "A",
    );
    expect(structured.listQuestions(task.id)[0]!.options[0]!.label).toBe(
      "A (рекомендую)",
    );
  });

  it("links bare URLs in a question prompt without the trailing punctuation", async () => {
    const { task, rpc, structured } = setup();
    const prompt = "Open http://127.0.0.1:8796/Example%20Avatar.html?lang=ru&theme=dark. Correct?";
    await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt, mode: "single", options: [] });
    const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    const group = await slot.findByRole("group", { name: prompt });
    const link = within(group).getByRole("link", { name: "http://127.0.0.1:8796/Example%20Avatar.html?lang=ru&theme=dark" });
    expect(link.getAttribute("href")).toBe("http://127.0.0.1:8796/Example%20Avatar.html?lang=ru&theme=dark");
    fireEvent.click(link);
    expect(slot.navigateCalls).toContainEqual(expect.objectContaining({ method: "openUrl", url: "http://127.0.0.1:8796/Example%20Avatar.html?lang=ru&theme=dark" }));
  });

  it("lists a check's steps between the question and its answers", async () => {
    const { task, rpc, structured } = setup();
    await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "Does the form save?", steps: ["Open the form", "Press Save"], mode: "single", options: [] });
    const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    const group = await slot.findByRole("group", { name: "Does the form save?" });
    const steps = within(group).getByRole("list", { name: "How to check" });
    expect(within(steps).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Open the form", "Press Save"]);
  });

  it("requires explicit confirmation to revise an answered question and displays the old decision", async () => {
    const { task, rpc, structured } = setup();
    const { question } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
      taskId: task.id,
      prompt: "Original question",
      mode: "single",
      options: ["Small", "Large"],
    });
    await structured.handlers.answerQuestion({
      questionId: question.id,
      revision: 1,
      selectedOptionIds: [question.options[0]!.id],
      authorName: "Owner",
    });
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: `task/${task.key}` },
      { rpc },
    );
    fireEvent.click(await slot.findByRole("button", { name: "Edit question" }));
    fireEvent.change(slot.getByRole("textbox", { name: "Question" }), {
      target: { value: "New question" },
    });
    fireEvent.change(slot.getByRole("textbox", { name: "Option 1" }), {
      target: { value: "Compact" },
    });
    const save = slot.getByRole("button", { name: "Save question" });
    expect(save).toHaveProperty("disabled", true);
    fireEvent.click(
      slot.getByRole("checkbox", {
        name: "Clear the saved answer and request a new decision",
      }),
    );
    fireEvent.click(save);
    const group = await slot.findByRole("group", { name: "New question" });
    await waitFor(() =>
      expect(slot.queryByRole("textbox", { name: "Question" })).toBeNull(),
    );
    expect(within(group).getByLabelText("Compact")).toHaveProperty(
      "checked",
      false,
    );
    expect(
      within(group).getByText(/new answer is required.*retained in history/i),
    ).toBeTruthy();
    expect(within(group).getByText("Answer: Small · Owner")).toBeTruthy();
    const current = structured.listQuestions(task.id)[0]!;
    expect(current.history.at(-1)?.options).toEqual(question.options);
    expect(current.options[0]!.id).toBe(question.options[0]!.id);
  });

  it("keeps an unsaved answer across leaving the task until it is saved", async () => {
    const { task, rpc, structured } = setup();
    const { question } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: task.id, prompt: "Draft?", mode: "single", options: ["Now", "Later"] });
    const open = () => renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    const first = open();
    fireEvent.change(within(await first.findByRole("group", { name: "Draft?" })).getByRole("textbox", { name: "Your answer" }), { target: { value: "Half written" } });
    first.lifecycle.unmount();
    const second = open();
    const group = await second.findByRole("group", { name: "Draft?" });
    expect(within(group).getByRole("textbox", { name: "Your answer" })).toHaveProperty("value", "Half written");
    fireEvent.click(within(group).getByRole("button", { name: "Save answer" }));
    await waitFor(() => expect(structured.listQuestions(task.id)[0]?.answerText).toBe("Half written"));
    expect(readAnswerDraft(question.id, question.revision)).toBeNull();
    window.localStorage.clear();
  });

  it("hides the unanswered snapshot an answer replaces and labels versions replaced before an answer", async () => {
    const { task, rpc, structured } = setup();
    const { question } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "First wording?", mode: "single", options: [] });
    const revised = (await structured.handlers.updateQuestion({ questionId: question.id, revision: question.revision, prompt: "Second wording?", mode: "single", options: question.options, authorName: "Agent" })).question;
    await structured.handlers.answerQuestion({ questionId: question.id, revision: revised.revision, selectedOptionIds: [revised.options[0]!.id], authorName: "You" });
    const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    await changeAnswer(slot);
    const history = await slot.findByText("History · 1");
    const entries = history.closest("details")!.querySelectorAll("ol > li");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.textContent).toContain("First wording?");
    expect(entries[0]!.textContent).toMatch(/none.*replaced before.*answer/i);
  });

  it("withdraws a saved answer after a confirming second click and records it for the agent", async () => {
    const { task, rpc, structured, store } = setup();
    const { question } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "Accept?", mode: "single", options: [] });
    await structured.handlers.answerQuestion({ questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0]!.id], authorName: "You" });
    const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    await changeAnswer(slot);
    fireEvent.click(await slot.findByRole("button", { name: "Withdraw answer" }));
    fireEvent.click(slot.getByRole("button", { name: "Confirm: withdraw and notify the agent" }));
    await waitFor(() => expect(structured.listQuestions(task.id)[0]?.answeredBy).toBeNull());
    expect(store.tasks.listComments(task.id).map(comment => comment.body).join("\n")).toContain("Answer withdrawn (was: Approve)");
    expect(store.tasks.listTasks({ waitingOnOwner: true }).map(t => t.id)).toContain(task.id);
  });

  it("saves an allowed custom answer and restores it in the card", async () => {
    const { task, rpc, structured } = setup();
    await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
      taskId: task.id,
      prompt: "Delivery?",
      mode: "single",
      options: ["Now", "Later"],
      allowOther: true,
    });
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: `task/${task.key}` },
      { rpc },
    );
    const group = await slot.findByRole("group", { name: "Delivery?" });
    expect(
      within(group).getByRole("button", { name: "Save answer" }),
    ).toHaveProperty("disabled", true);
    fireEvent.change(
      within(group).getByRole("textbox", { name: "Your answer" }),
      { target: { value: "After review" } },
    );
    fireEvent.click(within(group).getByRole("button", { name: "Save answer" }));
    await waitFor(() =>
      expect(structured.listQuestions(task.id)[0]?.answerText).toBe(
        "After review",
      ),
    );
    slot.lifecycle.unmount();
    const restored = renderSlot(
      app.navPanels[0]!,
      { subPath: `task/${task.key}` },
      { rpc },
    );
    fireEvent.click(await restored.findByText("Earlier (1)"));
    expect(
      await restored.findByRole("textbox", { name: "Your answer" }),
    ).toHaveProperty("value", "After review");
  });

  it.each(["board", "list", "side"])(
    "filters unanswered questions on the %s surface and retains the preference",
    async (surface) => {
      window.localStorage.clear();
      const { store, project, task, rpc, structured } = setup();
      store.tasks.createTask({
        projectId: project.id,
        title: "No decision needed",
      });
      const { question } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
        taskId: task.id,
        prompt: "Proceed?",
        mode: "single",
        options: ["Yes", "No"],
      });
      const mount = () =>
        surface === "side"
          ? renderSlot(taskTab(app), { threadId: "thr_questions", environment: null }, {
                rpc,
                sdk: {
                  threads: {
                    get: async () =>
                      makeThreadResponse({
                        id: "thr_questions",
                        projectId: "proj_questions",
                      }),
                  },
                },
              })
          : renderSlot(
              app.navPanels[0]!,
              { subPath: `${project.id}?view=${surface}` },
              { rpc },
            );
      const slot = mount();
      await slot.findByText("Waiting for you");
      await slot.findByText("No decision needed");
      fireEvent.click(slot.getByRole("button", { name: "Waiting on me" }));
      await waitFor(() =>
        expect(slot.queryByText("No decision needed")).toBeNull(),
      );
      expect(slot.getByText(task.title)).toBeTruthy();
      await structured.handlers.answerQuestion({
        questionId: question.id,
        revision: question.revision,
        selectedOptionIds: [question.options[0]!.id],
        authorName: "Owner",
      });
      slot.lifecycle.unmount();
      const restored = mount();
      const filter = await restored.findByRole("button", {
        name: "Waiting on me",
      });
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      await waitFor(() => expect(restored.queryByText(task.title)).toBeNull());
      fireEvent.click(filter);
      await restored.findByText(task.title);
      expect(
        restored.queryByRole("img", { name: "1 unanswered question" }),
      ).toBeNull();
    },
  );

  it.each(["single", "multiple"] as const)(
    "creates a %s question centrally, saves the selection and restores it in the side panel",
    async (mode) => {
      const { task, rpc, structured } = setup();
      // The narrow layout has the inline properties' button; the wide one has the rail's.
      if (mode === "multiple") setDetailWidth(480);
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: `task/${task.key}` },
        { rpc },
      );
      await slot.findByRole("textbox", { name: "Task title" });
      expect(slot.queryByRole("region", { name: "Questions" })).toBeNull();
      const addQuestion =
        mode === "single"
          ? within(slot.getByRole("complementary")).getByRole("button", {
              name: "Add question",
            })
          : slot
              .getAllByRole("button", { name: "Add question" })
              .find((button) => !button.closest("aside"))!;
      fireEvent.click(addQuestion);
      fireEvent.click(slot.getByRole("button", { name: "Cancel question" }));
      expect(slot.queryByRole("region", { name: "Questions" })).toBeNull();
      fireEvent.click(addQuestion);
      fireEvent.change(slot.getByRole("textbox", { name: "Question" }), {
        target: { value: "Choose platforms" },
      });
      fireEvent.change(slot.getByRole("textbox", { name: "Option 1" }), {
        target: { value: "macOS" },
      });
      fireEvent.change(slot.getByRole("textbox", { name: "Option 2" }), {
        target: { value: "Linux" },
      });
      if (mode === "multiple")
        fireEvent.click(
          slot.getByRole("checkbox", { name: "Allow multiple answers" }),
        );
      fireEvent.click(slot.getByRole("button", { name: "Create question" }));
      const group = await slot.findByRole("group", {
        name: "Choose platforms",
      });
      const section = slot.getByRole("region", { name: "Questions" });
      expect(
        within(section).queryByRole("button", { name: "Add question" }),
      ).toBeNull();
      expect(slot.queryByRole("textbox", { name: "Question" })).toBeNull();
      fireEvent.click(within(group).getByLabelText("macOS"));
      fireEvent.click(within(group).getByLabelText("Linux"));
      fireEvent.click(
        within(group).getByRole("button", { name: "Save answer" }),
      );
      await waitFor(() =>
        expect(
          structured.listQuestions(task.id)[0]?.selectedOptionIds,
        ).toHaveLength(mode === "single" ? 1 : 2),
      );
      const question = structured.listQuestions(task.id)[0]!;
      expect(question.selectedOptionIds).toEqual(
        mode === "single"
          ? [question.options[1]!.id]
          : question.options.map((option) => option.id),
      );
      slot.lifecycle.unmount();
      const side = renderSlot(taskTab(app), { threadId: "thr_questions", environment: null }, {
          rpc,
          sdk: {
            threads: {
              get: async () =>
                makeThreadResponse({
                  id: "thr_questions",
                  projectId: "proj_questions",
                }),
            },
          }, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: task.key } } });
      const restored = await side.findByRole("group", {
        name: "Choose platforms",
      });
      expect(within(restored).getByLabelText("Linux")).toHaveProperty(
        "checked",
        true,
      );
      expect(within(restored).getByLabelText("macOS")).toHaveProperty(
        "checked",
        mode === "multiple",
      );
      expect(side.navigateCalls).toEqual([]);
    },
  );

  it("renders the evidence index above activity, preserves full hashes and opens its thread", async () => {
    const { task, store, rpc } = setup();
    store.tasks.createComment({
      taskId: task.id,
      kind: "user",
      authorName: "Reviewer",
      body: "Review verdict remark",
      evidence: {
        kind: "review",
        pr: 12,
        head: "a".repeat(40),
        verdict: "approve",
        thread: "thr_review",
      },
    });
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: `task/${task.key}` },
      { rpc },
    );
    const section = await slot.findByRole("region", { name: "Evidence" });
    const details = section.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(within(section).getByText("· 1")).toBeTruthy();
    fireEvent.click(within(section).getByText("Evidence"));
    expect(details.open).toBe(true);
    expect(within(section).getByText("approve")).toBeTruthy();
    expect(within(section).getByText("a".repeat(9)).getAttribute("title")).toBe(
      "a".repeat(40),
    );
    fireEvent.click(
      within(section).getByRole("button", { name: "thr_review" }),
    );
    expect(slot.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thr_review",
    });
    const headings = Array.from(
      slot.container.querySelectorAll("h2"),
      (element) => element.textContent,
    );
    expect(headings.indexOf("Evidence")).toBeLessThan(
      headings.indexOf("Activity"),
    );
  });
});

it("omits the redundant waiting banner", async () => {
  const { task, rpc, structured } = setup();
  await structured.handlers.createQuestion({kind: "check", askedByThread: null, taskId: task.id, prompt: "Validate", mode: "single", options: [] });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  await slot.findByText(task.title);
  expect(slot.queryByRole("button", { name: /Waiting on you/ })).toBeNull();
});

it("orders open questions oldest first and moves an answered check to Earlier with its number", async () => {
  const { task, rpc, structured, bb } = setup();
  const add = async (prompt: string, kind: "decision" | "check", createdAt: string) => {
    const { question } = await structured.handlers.createQuestion({ taskId: task.id, kind, askedByThread: null, prompt, options: ["Proceed"], mode: "single" });
    bb.storage.database().prepare("UPDATE task_questions SET payload=json_set(payload, '$.createdAt', ?) WHERE id=?").run(createdAt, question.id);
    return question;
  };
  const earlier = await add("Old answer", "decision", "2026-01-01T00:00:00Z");
  await structured.handlers.answerQuestion({ questionId: earlier.id, revision: 1, selectedOptionIds: [earlier.options[0]!.id], authorName: "Owner" });
  await add("Older open", "decision", "2026-01-02T00:00:00Z");
  const newest = await add("Newest check", "check", "2026-01-03T00:00:00Z");
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const newestGroup = await slot.findByRole("group", { name: newest.prompt });
  const section = newestGroup.closest('section[aria-label="Questions"]')!;
  await waitFor(() => expect([...section.querySelectorAll("fieldset")].map(group => group.getAttribute("aria-label"))).toEqual(["Older open", "Newest check", "Old answer"]));
  expect(slot.getByText("Earlier (1)").closest("details")?.open).toBe(false);
  expect(within(newestGroup).getByText("Check")).toBeTruthy();
  expect(within(newestGroup).getByRole("textbox", { name: "Comment (optional)" })).toBeTruthy();
  fireEvent.click(within(newestGroup).getByLabelText("Proceed"));
  fireEvent.click(within(newestGroup).getByRole("button", { name: "Save answer" }));
  // An answered check leaves the live list for Earlier, where it keeps its number and shows the verdict read-only.
  await waitFor(() => expect(slot.getByText("Earlier (2)")).toBeTruthy());
  expect([...section.querySelectorAll("fieldset")].map(group => group.getAttribute("aria-label"))).toEqual(["Older open", "Old answer"]);
  const earlierList = slot.getByText("Earlier (2)").closest("details")!;
  expect(earlierList.textContent).toContain("Check 1 · Answered");
  expect(earlierList.textContent).toContain("Proceed");
});

it("closes the edit form and keeps a withdrawn chain head and its predecessor in Earlier", async () => {
  const { task, rpc, structured } = setup();
  const input = { kind: "check" as const, askedByThread: null, taskId: task.id, mode: "single" as const, options: [] };
  const { question: old } = await structured.handlers.createQuestion({ ...input, prompt: "Does the list load?" });
  const { question: head } = await structured.handlers.createQuestion({ ...input, prompt: "Does the [new list](https://example.com/list) load?", supersedes: { questionId: old.id, revision: 1 } });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const group = await slot.findByRole("group", { name: head.prompt });
  fireEvent.click(within(group).getByRole("button", { name: "Edit question" }));
  expect(slot.getByRole("textbox", { name: "Question" })).toBeTruthy();
  const { question } = await structured.handlers.withdrawQuestion({ taskId: task.id, questionId: head.id, revision: 1, reason: "Review canceled", authorName: "Agent" });
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id, projectId: task.projectId });
  await slot.findByText(/withdrawn.*edit was closed/i);
  expect(slot.queryByRole("textbox", { name: "Question" })).toBeNull();
  const earlier = slot.getByText("Earlier (1)").closest("details")!;
  expect(earlier.textContent).toContain("Withdrawn by Agent");
  expect(earlier.textContent).toContain("Review canceled");
  expect(earlier.querySelector("time")?.dateTime).toBe(question.withdrawnAt);
  expect(within(earlier).getByText(/Replaces an earlier/i)).toBeTruthy();
  // The withdrawn card's own prompt renders its Markdown link.
  const promptLink = within(earlier).getAllByRole("link", { name: "new list" }).find((link) => link.getAttribute("href") === "https://example.com/list");
  expect(promptLink).toBeTruthy();
});

it("shows a retired check with its original answer and decision link in Earlier", async () => {
  const { task, rpc, structured } = setup();
  const h = structured.handlers;
  const { question: check } = await h.createQuestion({
    taskId: task.id, kind: "check", askedByThread: null, prompt: "Does the preview open?", mode: "single", options: [],
  });
  const { question: answered } = await h.answerQuestion({
    questionId: check.id, revision: check.revision, selectedOptionIds: [check.options[0]!.id], answerText: "The preview opens", authorName: "You",
  });
  const { question: prompt } = await h.createQuestion({
    taskId: task.id, kind: "decision", askedByThread: null, prompt: "Retire the preview check?", mode: "single", options: ["Retire", "Keep"],
  });
  const { question: decision } = await h.answerQuestion({
    questionId: prompt.id, revision: prompt.revision, selectedOptionIds: [prompt.options[0]!.id], authorName: "You",
  });
  await h.withdrawQuestion({
    taskId: task.id, questionId: answered.id, revision: answered.revision, reason: "The preview is no longer needed",
    ownerDecision: { id: decision.id, revision: decision.revision }, authorName: "Agent",
  });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const earlier = (await slot.findByText("Earlier (2)")).closest("details")!;
  earlier.open = true;
  expect(earlier.textContent).toContain("Withdrawn by Agent");
  expect(earlier.textContent).toContain("Approve; The preview opens");
  expect(within(earlier).getByRole("link", { name: decision.id }).getAttribute("href")).toBe(`#wb-question-${decision.id}`);
});

it("closes an open edit form when the check is superseded and shows it dimmed under its successor without controls", async () => {
  const { task, rpc, structured } = setup();
  const { question: old } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "Does the old list render?", mode: "single", options: [] });
  await structured.handlers.answerQuestion({ questionId: old.id, revision: 1, selectedOptionIds: [], answerText: "Problem found: rows overlap", authorName: "Owner" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  fireEvent.click(await slot.findByRole("button", { name: "Change answer" }));
  const group = await slot.findByRole("group", { name: old.prompt });
  fireEvent.click(within(group).getByRole("button", { name: "Edit question" }));
  expect(slot.getByRole("textbox", { name: "Question" })).toBeTruthy();
  await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "Does the new list render?", mode: "single", options: [], supersedes: { questionId: old.id, revision: 2 } });
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id, projectId: task.projectId });
  await waitFor(() => expect(slot.queryByRole("textbox", { name: "Question" })).toBeNull());
  await slot.findByText(/replaced.*edit was closed/i);
  expect(slot.queryByRole("group", { name: old.prompt })).toBeNull();
  expect(slot.queryByText(/Earlier/)).toBeNull();
  const superseded = slot.getByLabelText(`Superseded check: ${old.prompt}`);
  expect(superseded.closest("details")?.open).toBe(false);
  expect(within(superseded).getByText(/Problem found: rows overlap/)).toBeTruthy();
  expect(within(superseded).getByText(/Replaced by a later check/).textContent).toContain("Does the new list render?");
  expect(within(superseded).queryByRole("button")).toBeNull();
  expect(within(superseded).queryByRole("textbox")).toBeNull();
  expect(within(slot.getByRole("group", { name: "Does the new list render?" })).getByRole("button", { name: "Save answer" })).toBeTruthy();
});

it("reads a superseded check neutrally after withdraw, reopen or withdraw-then-edit, apart from one never answered, and keeps its history", async () => {
  const { task, rpc, structured } = setup();
  const ask = async (prompt: string, supersedes?: { questionId: string; revision: number }) =>
    (await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt, mode: "single", options: [], ...(supersedes ? { supersedes } : {}) })).question;
  const answer = async (question: { id: string }, revision: number, text: string | null) =>
    (await structured.handlers.answerQuestion({ questionId: question.id, revision, selectedOptionIds: [], answerText: text, authorName: "Owner" })).question;
  // withdraw → supersede
  const withdrawn = await ask("Does the chart load?");
  await answer(withdrawn, 1, "Problem found: empty axis");
  await answer(withdrawn, 2, null);
  await ask("Does the chart load now?", { questionId: withdrawn.id, revision: 3 });
  // reopen → supersede
  const reopened = await ask("Does the tooltip show?");
  const answered = await answer(reopened, 1, "Confirmed by hand");
  await structured.handlers.updateQuestion({ questionId: reopened.id, revision: answered.revision, prompt: reopened.prompt, mode: "single", options: answered.options, reopen: true, authorName: "Agent" });
  await ask("Does the tooltip show now?", { questionId: reopened.id, revision: 3 });
  // withdraw → edit → supersede
  const edited = await ask("Does the badge count?");
  await answer(edited, 1, "Problem found: off by one");
  const cleared = await answer(edited, 2, null);
  await structured.handlers.updateQuestion({ questionId: edited.id, revision: cleared.revision, prompt: "Does the badge count correctly?", mode: "single", options: cleared.options, authorName: "Agent" });
  await ask("Does the badge count now?", { questionId: edited.id, revision: 4 });
  // never answered → supersede
  const unanswered = await ask("Does the legend show?");
  await ask("Does the legend show now?", { questionId: unanswered.id, revision: 1 });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  for (const [id, prompt, earlier] of [[withdrawn.id, withdrawn.prompt, "Problem found: empty axis"], [reopened.id, reopened.prompt, "Confirmed by hand"], [edited.id, "Does the badge count correctly?", "Problem found: off by one"]] as const) {
    const row = await slot.findByLabelText(`Superseded check: ${prompt}`);
    expect(within(row).getByText(/previously answered.*no current answer/i)).toBeTruthy();
    expect(within(row).queryByText(/withdrawn/i)).toBeNull();
    const link = slot.getAllByRole("link", { name: "Replaces an earlier check" }).find((candidate) => candidate.getAttribute("href") === `#${row.id}`)!;
    expect(id).toBeTruthy();
    const card = link.closest("section")!;
    expect(card.textContent).toMatch(/No current answer · last answer · Owner · /);
    expect(card.textContent).toContain(earlier);
    // The history view still shows the earlier answer.
    expect(within(row).getByText(/History · /)).toBeTruthy();
    expect(within(row).getByText(new RegExp(earlier))).toBeTruthy();
  }
  const never = slot.getByLabelText(`Superseded check: ${unanswered.prompt}`);
  expect(slot.getByText("Not answered")).toBeTruthy();
  expect(within(never).getByText(/no answer.*superseded/i)).toBeTruthy();
});

async function exampleChain() {
  const { task, rpc, structured } = setup();
  await structured.handlers.createQuestion({
    taskId: task.id, kind: "check", mode: "single", options: ["Confirmed", "Reviewed"],
    prompt: "Check the preview", askedByThread: null,
  });
  const question = structured.listQuestions(task.id)[0]!;
  const first = { ...question, id: "example-001", supersededBy: "example-002" };
  const second = { ...question, id: "example-002", supersedes: first.id };
  const render = (...questions: TaskQuestion[]) => renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, {
    rpc: { ...rpc, listQuestions: async () => ({ questions }) },
  });
  return { first, second, render };
}

it("shows a custom Approve option as the chosen answer under Earlier Answered", async () => {
  const { task, rpc, structured } = setup();
  await structured.handlers.createQuestion({ taskId: task.id, kind: "check", mode: "single", options: ["Approve", "Maybe", "Reject"], prompt: "Check the layout", askedByThread: null });
  const question = structured.listQuestions(task.id)[0]!;
  const answeredQuestion = { ...question, selectedOptionIds: [question.options[0]!.id], answeredBy: "Owner", revision: 2, updatedAt: "2026-01-02T12:00:00Z" };
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc: { ...rpc, listQuestions: async () => ({ questions: [answeredQuestion] }) } });
  const earlier = (await slot.findByText("Earlier (1)")).closest("details")!;
  expect(earlier.textContent).toContain("Check 1 · Answered");
  expect(within(earlier).getByText("Approve")).toBeTruthy();
});

it.each([
  ["single", 1, null, "Confirmed"],
  ["single", 0, "Looks good", "Looks good"],
  ["multiple", 2, "Looks good", "Confirmed; Reviewed; Looks good"],
] as const)("shows the %s predecessor answer (%i selections) before the open prompt", async (mode, count, answerText, expected) => {
  const { first, second, render } = await exampleChain();
  const original = { ...first, mode, selectedOptionIds: first.options.slice(0, count).map(option => option.id),
    answerText, answeredBy: "Reviewer", updatedAt: "2026-01-02T12:00:00Z" };
  const slot = render({ ...original, answeredBy: "Attachment author", updatedAt: "2026-01-03T12:00:00Z",
    revision: 4, history: [{ ...original, revision: 1, answeredBy: "Earlier reviewer" }, { ...first, revision: 2 }, { ...original, revision: 3 }] }, second);
  const link = await slot.findByRole("link", { name: "Replaces an earlier check" });
  const group = slot.getByRole("group", { name: second.prompt });
  expect(link.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const card = group.closest("div")!;
  expect(card.contains(link)).toBe(true);
  expect(card.textContent).toMatch(/Answer · Reviewer · /);
  expect(card.textContent).toMatch(new RegExp(`: ${expected}`));
  expect(card.querySelector("time")?.dateTime).toBe(original.updatedAt);
  expect(slot.getByText("Superseded checks · 1").closest("details")!.open).toBe(false);
  expect(slot.queryByText(/Changed from the replaced check/)).toBeNull();
});

it("follows each direct predecessor from Earlier through a chain with identical prompts", async () => {
  const { first, second, render } = await exampleChain();
  const third = { ...second, id: "example-003", supersedes: second.id };
  const slot = render(first, { ...second, supersededBy: third.id }, third);
  await slot.findByRole("group", { name: third.prompt });
  const link = slot.getAllByRole("link", { name: "Replaces an earlier check" }).find((candidate) => !candidate.closest("details[open] [tabindex]") && !candidate.closest("[tabindex='-1']"))!;
  const group = slot.getByRole("group", { name: third.prompt });
  expect(link.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const disclosure = slot.getByText("Superseded checks · 2").closest("details")!;
  expect(disclosure.open).toBe(false);
  fireEvent.click(link);
  expect(disclosure.open).toBe(true);
  // Identical prompts: the rows are told apart by their place in the chain (the direct predecessor first).
  const [middle, firstRow] = [...disclosure.querySelectorAll<HTMLElement>("[tabindex='-1']")];
  expect(link.getAttribute("href")).toBe(`#${middle!.id}`);
  expect(document.activeElement).toBe(middle);
  expect(within(middle!).getByText(/Replaced by a later check:/)).toBeTruthy();
  const older = within(middle!).getByRole("link", { name: "Replaces an earlier check" });
  expect(older.getAttribute("href")).toBe(`#${firstRow!.id}`);
  fireEvent.click(older);
  expect(document.activeElement).toBe(firstRow);
  expect(within(firstRow!).getByText(/Replaced by a later check:/)).toBeTruthy();
});

it.each([
  ["Old prompt", "New prompt", ["Open"], ["Inspect"], ["the prompt", "− Open", "+ Inspect"]],
  ["Visit https://example.org/old.", "Visit https://example.org/new.", ["Open"], ["Open"], ["a link in the prompt"]],
  ["Check `https://example.org/old`", "Check `https://example.org/new`", ["Open"], ["Open"], ["the prompt"]],
  ["Check", "Check", ["Open", "See https://example.org/a"], ["Open", "See https://example.org/b"], ["a link in step 2"]],
  ["Check", "Check", ["Open", "Inspect"], ["Inspect", "Open"], ["− Open", "+ Open"]],
  ["Check", "Check", [], ["a", "b", "c", "d", "e", "f", "g"], ["+ a", "+ b", "+ c", "+ d", "+ e", "and 2 more"]],
] as [string, string, string[], string[], string[]][])("compares the displayed revision of %s with its predecessor (%j, %j)", async (before, after, oldSteps, steps, expected) => {
  const { task, rpc, structured } = setup();
  const check = { taskId: task.id, kind: "check", mode: "single", askedByThread: null } as const;
  const { createQuestion, updateQuestion } = structured.handlers;
  const { question: first } = await createQuestion({ ...check, options: [], prompt: before, steps: oldSteps });
  const { question: second } = await createQuestion({ ...check, options: [], prompt: after, steps: oldSteps,
    supersedes: { questionId: first.id, revision: first.revision } });
  await updateQuestion({ questionId: second.id, revision: second.revision, prompt: after, steps,
    mode: second.mode, options: second.options, authorName: "Reviewer" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const line = await slot.findByText(/Changed from the replaced check/i);
  expect([...line.querySelectorAll("span")].map(span => span.textContent)).toEqual(expected);
});

it("offers a copy button for inline code in steps, but not in a successor preview", async () => {
  const { task, rpc, structured } = setup();
  const check = { taskId: task.id, kind: "check", mode: "single", askedByThread: null } as const;
  const { question: first } = await structured.handlers.createQuestion({ ...check, options: [], prompt: "Does it save?", steps: ["Set `^/a$`"] });
  await structured.handlers.createQuestion({ ...check, options: [], prompt: "Does `^/b$` save?", steps: ["Set `^/b$`"],
    supersedes: { questionId: first.id, revision: first.revision } });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const current = await slot.findByRole("group", { name: "Does `^/b$` save?" });
  expect(within(current).getAllByRole("button", { name: "Copy code" })).toHaveLength(2);
  const superseded = slot.getByLabelText("Superseded check: Does it save?");
  expect(within(superseded).getByText(/Replaced by a later check/).querySelector("code")?.textContent).toBe("^/b$");
  expect(within(superseded).queryByRole("button", { name: "Copy code" })).toBeNull();
});

it("shows a long code value in a step as a block and a short one inline, also in history", async () => {
  const { task, rpc, structured } = setup();
  const long = `^/(?:${"[0-9a-f]".repeat(8)})/_frame$`;
  const { question } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "Does `example.com` save?", mode: "single", options: [], steps: [`Set \`${long}\``] });
  await structured.handlers.updateQuestion({ questionId: question.id, revision: question.revision, prompt: "Does `example.com` still save?", steps: [`Set \`${long}\` again`], mode: "single", options: question.options, authorName: "Agent" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const current = await slot.findByRole("group", { name: "Does `example.com` still save?" });
  const blocks = (root: Element) => [...root.querySelectorAll("[data-code-block] code")].map(code => code.textContent);
  expect(blocks(within(current).getByRole("list", { name: "How to check" }))).toEqual([long]);
  const promptCode = current.querySelector("[data-question-prompt] code");
  expect(promptCode?.textContent).toBe("example.com");
  expect(promptCode?.closest("[data-code-block]")).toBeNull();
  expect(blocks(within(current).getByText("History · 1").closest("details")!)).toEqual([long]);
});

it("shows a steps-only history revision and omits readiness inputs in an ungated check form", async () => {
  const { task, rpc, structured } = setup();
  const { question } = await structured.handlers.createQuestion({ taskId: task.id, kind: "check", askedByThread: null,
    prompt: "Does Save work?", steps: ["Open the form"], options: [], mode: "single" });
  await structured.handlers.updateQuestion({ questionId: question.id, revision: 1, prompt: question.prompt, steps: ["Press Save"],
    options: question.options, mode: question.mode, authorName: "You" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  expect(await slot.findByText("History · 1")).toBeTruthy();
  expect(slot.getByText("Open the form")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Edit question" }));
  expect(slot.queryByLabelText(/smoke test/i)).toBeNull();
  expect(slot.queryByLabelText("Beyond the design")).toBeNull();
});

it("never shows a stored beyond-the-design line", async () => {
  const { task, rpc, structured } = setup();
  await structured.handlers.createQuestion({ taskId: task.id, kind: "check", askedByThread: null, prompt: "Does Save work?", options: [], mode: "single", beyondDesign: "Extra label" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  expect(await slot.findByText("Does Save work?")).toBeTruthy();
  expect(slot.queryByText(/Beyond the design|Extra label/)).toBeNull();
});

async function threeChecks() {
  const host = setup();
  const { task, structured, bb } = host;
  const db = bb.storage.database();
  const ask = async (prompt: string, second: number, supersedes?: { questionId: string; revision: number }) => {
    const { question } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt, mode: "single", options: [], ...(supersedes ? { supersedes } : {}) });
    db.prepare("UPDATE task_questions SET payload=json_set(payload, '$.createdAt', ?) WHERE id=?").run(new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(), question.id);
    refreshCheckFlow(db, task.id);
    return question;
  };
  return { ...host, ask, checks: [await ask("Check one?", 1), await ask("Check two?", 2), await ask("Check three?", 3)] };
}

const liveOrder = (slot: ReturnType<typeof renderSlot>) => [...slot.container.querySelectorAll("section[aria-label='Questions'] fieldset")]
  .filter((group) => !group.closest("details")).map((group) => group.getAttribute("aria-label"));
const liveNumbers = (slot: ReturnType<typeof renderSlot>) => [...slot.container.querySelectorAll("section[aria-label='Questions'] p > span:first-child")]
  .filter((node) => !node.closest("details") && /^\d+\.$/.test(node.textContent ?? ""))
  .map((node) => node.textContent);
const answerCheck = (structured: ReturnType<typeof setup>["structured"], taskId: string, id: string, selected: string[], text: string | null = null) => {
  const current = structured.listQuestions(taskId).find((question) => question.id === id)!;
  return structured.handlers.answerQuestion({ questionId: id, revision: current.revision, selectedOptionIds: selected, answerText: text, authorName: "You" });
};
const refresh = (slot: ReturnType<typeof renderSlot>, task: { id: string; projectId: string }) => slot.behavior.emitRealtime("tasks:changed", { taskId: task.id, projectId: task.projectId });

it("moves a confirmed check to Earlier, shows a failed one as a compact card and puts the replacement in its place", async () => {
  const { task, rpc, structured, ask, checks } = await threeChecks();
  // The agent is told the answer is held; the owner's form shows nothing about it.
  const save = rpc.answerQuestion!;
  rpc.answerQuestion = async input => ({ ...(await save(input) as Record<string, unknown>), notification: "held" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const first = await slot.findByRole("group", { name: "Check one?" });
  expect(within(first).getByLabelText("Approve")).toBeTruthy();
  expect(within(first).getByLabelText("Reject")).toBeTruthy();
  fireEvent.click(within(first).getByLabelText("Approve"));
  fireEvent.change(within(first).getByRole("textbox", { name: "Comment (optional)" }), { target: { value: "Looks right" } });
  fireEvent.click(within(first).getByRole("button", { name: "Save answer" }));
  await waitFor(() => expect(slot.getByText("Earlier (1)")).toBeTruthy());
  // A held Approve shows no status note: batching is internal.
  expect(slot.queryByText(/Approve held/)).toBeNull();
  // The live list starts at check 2: numbers never move.
  expect(liveOrder(slot)).toEqual(["Check two?", "Check three?"]);
  expect(liveNumbers(slot)).toEqual(["2.", "3."]);
  const earlier = slot.getByText("Earlier (1)").closest("details")!;
  expect(earlier.textContent).toContain("Check 1 · Approved");
  expect(earlier.textContent).toContain("Looks right");
  expect(within(earlier).queryByRole("group")).toBeNull();

  // Text alone on check 2: a compact card without a form, and check 3 is held.
  await answerCheck(structured, task.id, checks[1]!.id, [], "The button is cut off");
  await refresh(slot, task);
  await slot.findByText(/2\.\s*Rejected/i);
  // No form for check 2, and check 3's form is behind "Answer anyway".
  expect(liveOrder(slot)).toEqual([]);
  expect(within(slot.getByRole("region", { name: "Questions" })).getByText("The button is cut off")).toBeTruthy();
  expect(slot.getAllByText(/On hold.*check 2/i)).toHaveLength(1);
  // One link on the compact card, one on check 1 in Earlier.
  expect(slot.getAllByRole("button", { name: "Change answer" })).toHaveLength(2);

  // Replacing check 2 puts an open check 2 in its place, check 3 is open again, and the failed one is in its history.
  const current = structured.listQuestions(task.id).find((question) => question.id === checks[1]!.id)!;
  await ask("Check two again?", 4, { questionId: current.id, revision: current.revision });
  await refresh(slot, task);
  await waitFor(() => expect(slot.queryByText(/On hold until/)).toBeNull());
  expect(liveOrder(slot)).toEqual(["Check two again?", "Check three?"]);
  expect(liveNumbers(slot)).toEqual(["2.", "3."]);
  expect(slot.queryByText(/waiting for the fix/)).toBeNull();
  expect(slot.getByText("Superseded checks · 1")).toBeTruthy();
});

it("changes an answer from the compact failed card back to Approve, which moves it to Earlier and releases the held checks", async () => {
  const { task, rpc, structured, checks } = await threeChecks();
  await answerCheck(structured, task.id, checks[0]!.id, [], "Broken");
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  await slot.findByText(/1\.\s*Rejected/i);
  expect(slot.getAllByText(/On hold.*check 1/i)).toHaveLength(2);
  fireEvent.click(slot.getByRole("button", { name: "Change answer" }));
  const group = await slot.findByRole("group", { name: "Check one?" });
  fireEvent.click(within(group).getByLabelText("Approve"));
  fireEvent.click(within(group).getByRole("button", { name: "Save answer" }));
  await waitFor(() => expect(slot.getByText("Earlier (1)")).toBeTruthy());
  expect(slot.queryByText(/On hold until/)).toBeNull();
  expect(slot.queryByText(/waiting for the fix/)).toBeNull();
  expect(liveOrder(slot)).toEqual(["Check two?", "Check three?"]);
});

it("changes an answer from Earlier to Reject: the check returns as a compact card and holds the later open checks", async () => {
  const { task, rpc, structured, checks } = await threeChecks();
  await answerCheck(structured, task.id, checks[0]!.id, [checks[0]!.options[0]!.id]);
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  await changeAnswer(slot);
  const group = await slot.findByRole("group", { name: "Check one?" });
  fireEvent.click(within(group).getByLabelText("Reject"));
  fireEvent.click(within(group).getByRole("button", { name: "Save answer" }));
  await slot.findByText(/1\.\s*Rejected/i);
  expect(slot.queryByText(/^Earlier/)).toBeNull();
  expect(slot.getAllByText(/On hold.*check 1/i)).toHaveLength(2);
});

it("shows a withdrawn check in Earlier with its number and reason, keeps the later numbers and gives it no answer controls", async () => {
  const { task, rpc, structured, checks } = await threeChecks();
  await structured.handlers.withdrawQuestion({ taskId: task.id, questionId: checks[1]!.id, revision: 1, reason: "Not needed", authorName: "Agent" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  await slot.findByRole("group", { name: "Check one?" });
  expect(liveOrder(slot)).toEqual(["Check one?", "Check three?"]);
  expect(liveNumbers(slot)).toEqual(["1.", "3."]);
  const earlier = slot.getByText("Earlier (1)").closest("details")!;
  expect(earlier.textContent).toContain("Check 2 · Withdrawn");
  expect(earlier.textContent).toContain("Not needed");
  expect(within(earlier).queryByRole("button", { name: "Change answer" })).toBeNull();
  expect(within(earlier).queryByRole("group")).toBeNull();
});

it("keeps a verdict and its comment together while typing and choosing", async () => {
  const { task, rpc, structured, checks } = await threeChecks();
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const group = await slot.findByRole("group", { name: "Check one?" });
  const comment = within(group).getByRole("textbox", { name: "Comment (optional)" });
  fireEvent.click(within(group).getByLabelText("Reject"));
  fireEvent.change(comment, { target: { value: "Looks off" } });
  expect((within(group).getByLabelText("Reject") as HTMLInputElement).checked).toBe(true);
  fireEvent.click(within(group).getByLabelText("Approve"));
  expect(comment).toHaveProperty("value", "Looks off");
  fireEvent.click(within(group).getByRole("button", { name: "Save answer" }));
  await waitFor(() => expect(structured.listQuestions(task.id).find((question) => question.id === checks[0]!.id)).toMatchObject({
    selectedOptionIds: [checks[0]!.options[0]!.id], answerText: "Looks off",
  }));
  await waitFor(() => expect(slot.getByText("Earlier (1)").closest("details")!.textContent).toContain("Check 1 · Approved"));
  expect(slot.getByText("Earlier (1)").closest("details")!.textContent).toContain("Looks off");
  expect(slot.queryByText(/On hold until/)).toBeNull();
});

it("keeps only finished rounds, withdrawn checks and answered decisions under Earlier", async () => {
  const { task, rpc, structured, ask, bb, checks } = await threeChecks();
  const confirm = (question: { id: string; options: { id: string }[] }) => structured.handlers.answerQuestion({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id], authorName: "You" });
  // Round one is finished before round two is asked.
  for (const check of checks) await confirm(check);
  const laterAnswers = bb.storage.database();
  laterAnswers.prepare("UPDATE task_questions SET payload=json_set(payload, '$.updatedAt', ?) WHERE task_id=?").run("2026-01-01T00:00:10.000Z", task.id);
  laterAnswers.prepare("UPDATE task_questions SET payload=json_set(payload, '$.history[0].updatedAt', ?) WHERE task_id=?").run("2026-01-01T00:00:00.000Z", task.id);
  await ask("Round two check?", 20);
  const { question: decision } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: task.id, prompt: "Which one?", mode: "single", options: ["A"] });
  await structured.handlers.answerQuestion({ questionId: decision.id, revision: 1, selectedOptionIds: [decision.options[0]!.id], authorName: "You" });
  const withdrawn = await ask("Not needed?", 21);
  await structured.handlers.withdrawQuestion({ taskId: task.id, questionId: withdrawn.id, revision: 1, reason: "Obsolete", authorName: "Agent" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  await slot.findByRole("group", { name: "Round two check?" });
  const earlier = slot.getByText(/^Earlier \(/).closest("details")!;
  expect(slot.getByText(/^Earlier \(/).textContent).toBe("Earlier (5)");
  for (const prompt of ["Check one?", "Check two?", "Check three?", "Which one?", "Not needed?"]) expect(earlier.textContent).toContain(prompt);
  expect(earlier.textContent).not.toContain("Round two check?");
  // Earlier names the round once the card has more than one; the live list shows round two alone, with no round heading.
  for (const label of ["Round 1 · Check 1 · Approved", "Round 1 · Check 3 · Approved", "Round 2 · Check 2 · Withdrawn"]) expect(earlier.textContent).toContain(label);
  expect(slot.queryByRole("heading", { name: /^Round \d/ })).toBeNull();
});

it("names the card at the other end of a check replaced across cards, on both cards", async () => {
  const { bb, store, project, task, rpc, structured } = setup();
  const target = store.tasks.createTask({ projectId: project.id, title: "Follow-up" });
  const [low, high] = [task.id, target.id].sort();
  bb.storage.database().prepare("INSERT INTO task_relations (task_id, related_task_id) VALUES (?, ?)").run(low, high);
  const { question: old } = await structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: task.id, prompt: "Does the old list render?", mode: "single", options: [] });
  await structured.handlers.answerQuestion({ questionId: old.id, revision: 1, selectedOptionIds: [], answerText: "Problem found: rows overlap", authorName: "Owner" });
  await structured.handlers.createQuestion({
    kind: "check", askedByThread: null, taskId: target.id, prompt: "Does the new list render?", mode: "single", options: [], supersedes: { questionId: old.id, revision: 2, taskId: task.id },
  });
  const source = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  fireEvent.click(await source.findByText(/^Earlier \(/));
  const superseded = await source.findByLabelText(`Superseded check: ${old.prompt}`);
  expect(within(superseded).getByText(/Problem found: rows overlap/)).toBeTruthy();
  expect(within(superseded).getByText(/Replaced by a check on/).textContent).toContain(target.key);
  expect(within(superseded).getByRole("link", { name: target.key }).getAttribute("href")).toBe(`/plugins/work-board/work-board/task/${target.key}`);
  expect(within(superseded).queryByRole("button")).toBeNull();
  cleanup();
  const follow = renderSlot(app.navPanels[0]!, { subPath: `task/${target.key}` }, { rpc });
  const group = await follow.findByRole("group", { name: "Does the new list render?" });
  expect(within(group).getByRole("button", { name: "Save answer" })).toBeTruthy();
  expect(follow.getByText(/Replaces a rejected check on/).textContent).toContain(task.key);
  expect(follow.getByRole("link", { name: task.key }).getAttribute("href")).toBe(`/plugins/work-board/work-board/task/${task.key}`);
});

it.each([["Cut", 2, null], ["Cancel", 3, null], ["Cut after grant", 2, 0], ["Cancel after split", 3, 1]] as const)(
  "shows %s as read-only Earlier history", async (_label, terminalIndex, earlierIndex) => {
    const { task, project, rpc, store } = setup();
    store.tasks.updateProject(project.id, { planning: "optional", maxPlanIterations: 1 });
    const author = { kind: "agent", name: "Planner", threadId: "thr_example" };
    await rpc.saveTaskPlan!({ taskId: task.id, op: "replace", baseVersion: 0, author, summary: "Plan", body: "Plan one" });
    await rpc.saveTaskPlan!({ taskId: task.id, op: "replace", baseVersion: 1, author, summary: "Plan", body: "Plan two" });
    let { questions: [question] } = await rpc.listQuestions!({ taskId: task.id }) as { questions: TaskQuestion[] };
    if (earlierIndex !== null) {
      await rpc.answerQuestion!({ questionId: question!.id, revision: question!.revision, selectedOptionIds: [question!.options[earlierIndex]!.id] });
      ({ questions: [question] } = await rpc.listQuestions!({ taskId: task.id }) as { questions: TaskQuestion[] });
    }
    await rpc.answerQuestion!({ questionId: question!.id, revision: question!.revision, selectedOptionIds: [question!.options[terminalIndex]!.id] });
    const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    const earlier = await slot.findByText("Earlier (1)");
    fireEvent.click(earlier);
    const region = within(earlier.closest("details")!);
    await waitFor(() => {
      expect(region.queryByRole("button", { name: "Save answer" })).toBeNull();
      expect(region.queryByRole("button", { name: "Change answer" })).toBeNull();
      expect(region.getAllByText(question!.options[terminalIndex]!.label).length).toBeGreaterThan(0);
    });
  },
);

it("keeps ordinary decision forms and history usable when iteration lookup fails", async () => {
  const { task, rpc } = setup();
  const asked = await rpc.createQuestion!({ taskId: task.id, kind: "decision", prompt: "First choice?", mode: "single", options: [{ label: "Alpha" }, { label: "Beta" }] }) as {question: TaskQuestion};
  await rpc.answerQuestion!({ questionId: asked.question.id, revision: 1, selectedOptionIds: [asked.question.options[0]!.id], authorName: "You" });
  await rpc.createQuestion!({ taskId: task.id, kind: "decision", prompt: "Second choice?", mode: "single", options: [{ label: "One" }, { label: "Two" }] });
  const failing = vi.fn(async () => { throw new Error("iteration unavailable"); });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc: { ...rpc, getPlanIterationDecision: failing } });
  await waitFor(() => expect(failing).toHaveBeenCalled());
  const choice = await slot.findByRole("radio", { name: "One" });
  fireEvent.click(choice);
  expect(within(choice.closest("fieldset")!.parentElement!).getByRole("button", { name: "Save answer" })).toBeTruthy();
  const earlier = await slot.findByText("Earlier (1)");
  fireEvent.click(earlier);
  expect(within(earlier.closest("details")!).getByText("First choice?")).toBeTruthy();
});

it("shows the requested Oracle opinion states without blocking an owner answer", async () => {
  const f = setup();
  const { question } = await f.structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: f.task.id, prompt: "Check the wording?", mode: "single", options: ["Approve", "Reject"] });
  let state: "available" | "pending" | "failed" | "opinion" = "available";
  let calls = 0;
  const rpc = { ...f.rpc,
    listQuestions: async () => ({ questions: [{ ...question, ...(state === "opinion" ? { opinion: { audience: "decision", selectedOptionIds: [], answerText: "The live product is required.", cannotDecide: true } } : { oracleOpinionRequest: { state, ...(state === "failed" ? { reason: "Could not start Oracle: no provider" } : {}) } }) }] }),
    requestOracleOpinion: async () => { calls++; state = "pending"; return { ok: true }; },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${f.task.key}` }, { rpc });
  const group = await slot.findByRole("group", { name: "Check the wording?" });
  fireEvent.click(within(group).getByRole("button", { name: "Ask Oracle" }));
  await within(group).findByText("Oracle is thinking…");
  expect(calls).toBe(1);
  expect(within(group).getByRole("button", { name: "Save answer" })).toBeTruthy();
  state = "failed";
  await slot.behavior.emitRealtime("tasks:changed", { taskId: f.task.id, projectId: f.project.id });
  await within(group).findByText("Could not start Oracle: no provider");
  expect(within(group).getByRole("button", { name: "Ask Oracle" })).toBeTruthy();
  state = "opinion";
  await slot.behavior.emitRealtime("tasks:changed", { taskId: f.task.id, projectId: f.project.id });
  fireEvent.click(await within(group).findByText("Oracle opinion unavailable"));
  expect(within(group).getByText("The live product is required.")).toBeTruthy();
  expect(within(group).queryByRole("button", { name: "Ask Oracle" })).toBeNull();
});
