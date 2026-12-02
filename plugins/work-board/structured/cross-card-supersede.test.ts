import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { checkOutbox } from "./check-outbox";
import { createStructuredStore } from "./store";
import { questionSchema } from "../shared/contract";

const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const db = bb.storage.database();
  const project = store.tasks.createProject({ name: "Linked cards", prefix: "LNK", color: "purple" });
  const source = store.tasks.createTask({ projectId: project.id, title: "Original card" });
  const target = store.tasks.createTask({ projectId: project.id, title: "Follow-up card" });
  const structured = createStructuredStore(bb, store);
  const relate = (a: string, b: string) => {
    const [first, second] = [a, b].sort();
    db.prepare("INSERT INTO task_relations (task_id, related_task_id) VALUES (?, ?)").run(first, second);
  };
  const block = (task: string, blocker: string) => db.prepare("INSERT INTO task_dependencies (task_id, blocking_task_id) VALUES (?, ?)").run(task, blocker);
  const ask = async (taskId: string, prompt: string, extra: object = {}) =>
    (await structured.handlers.createQuestion({ taskId, kind: "check", askedByThread: "thr_example", prompt, mode: "single", options: [], ...extra })).question;
  const reject = async (question: { id: string; revision: number; options: { id: string; label: string }[] }) =>
    (await structured.handlers.answerQuestion({
      questionId: question.id, revision: question.revision, authorName: "Owner", answerText: "Does not render", selectedOptionIds: [question.options.find((option) => option.label === "Reject")!.id],
    })).question;
  const approve = async (question: { id: string; revision: number; options: { id: string; label: string }[] }) =>
    (await structured.handlers.answerQuestion({
      questionId: question.id, revision: question.revision, authorName: "Owner", answerText: null, selectedOptionIds: [question.options.find((option) => option.label === "Approve")!.id],
    })).question;
  const replace = (from: { id: string; revision: number }, taskId: string, sourceId: string, prompt = "Does the follow-up render?", extra: object = {}) =>
    structured.handlers.createQuestion({
      kind: "check", askedByThread: "thr_example", taskId, prompt, mode: "single", options: [], supersedes: { questionId: from.id, revision: from.revision, taskId: sourceId }, ...extra,
    });
  const both = () => [structured.listQuestions(source.id), structured.listQuestions(target.id)];
  return { bb, harness, store, db, project, source, target, structured, relate, block, ask, reject, approve, replace, both };
}

describe("replacing a rejected check from a linked card", () => {
  it("closes the rejection on the source, asks an ordinary pending check on the target and links both ends", async () => {
    const { structured, source, target, relate, ask, reject, replace, both, store } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    const result = await replace(old, target.id, source.id);
    const [sourceQuestions, targetQuestions] = both();
    expect(sourceQuestions).toHaveLength(1);
    expect(sourceQuestions[0]).toMatchObject({ id: old.id, revision: old.revision, answerText: old.answerText, answeredBy: "Owner", supersededBy: result.question.id, history: old.history });
    expect(sourceQuestions[0]!.supersededAt).toBeTruthy();
    expect(targetQuestions).toEqual([expect.objectContaining({ id: result.question.id, supersedes: old.id, answeredBy: null, answerText: null, selectedOptionIds: [], revision: 1 })]);
    expect((await structured.handlers.questionCounts({ taskIds: [source.id, target.id] })).counts).toEqual([
      expect.objectContaining({ taskId: source.id, unanswered: 0, waitingOnOwner: false }),
      expect.objectContaining({ taskId: target.id, unanswered: 1, checks: 1, waitingOnOwner: true }),
    ]);
    const listed = async (taskId: string) => (await structured.handlers.listQuestions({ taskId })).questions;
    expect((await listed(source.id))[0]).toMatchObject({ supersededByTask: { taskId: target.id, key: target.key, archived: false } });
    expect((await listed(source.id))[0]).not.toHaveProperty("supersedesTask");
    expect((await listed(target.id))[0]).toMatchObject({ supersedesTask: { taskId: source.id, key: source.key, archived: false } });
    // The metadata is read-side only: nothing of it is stored.
    expect(Object.keys(sourceQuestions[0]!)).not.toContain("supersededByTask");
    // The other card stays shown once it is archived.
    store.tasks.updateTask(source.id, { status: "done" });
    store.tasks.setTaskArchived(source.id, true);
    expect((await listed(target.id))[0]).toMatchObject({ supersedesTask: { taskId: source.id, archived: true } });
  });

  it("works through the CLI with the source key and refuses the flag without its partners", async () => {
    const { harness, source, target, relate, ask, reject, both, structured } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    const add = (...args: string[]) => harness.runCli(["question", "add", target.key, "--kind", "check", "--prompt", "Does the follow-up load?", ...args]);
    expect((await add("--supersedes-task", source.key)).stderr).toContain("--supersedes-task goes with --supersedes and --supersedes-revision");
    expect((await add("--supersedes", old.id, "--supersedes-task", source.key)).stderr).toContain("--supersedes and --supersedes-revision go together");
    expect((await add("--supersedes", old.id, "--supersedes-revision", String(old.revision), "--supersedes-task", "NOPE-1")).exitCode).not.toBe(0);
    expect(both()[0]![0]!.supersededBy).toBeUndefined();
    const done = await add("--supersedes", old.id, "--supersedes-revision", String(old.revision), "--supersedes-task", source.key, "--json");
    expect(done.exitCode, done.stderr).toBe(0);
    const created = JSON.parse(done.stdout).question;
    expect(created).toMatchObject({ supersedes: old.id });
    const listed = JSON.parse((await harness.runCli(["question", "list", source.key, "--json"])).stdout).questions;
    expect(listed[0]).toMatchObject({ id: old.id, state: "superseded", supersededBy: created.id, supersededByTask: { key: target.key } });
    const text = await harness.runCli(["question", "list", source.key]);
    expect(text.stderr).toContain(`superseded by ${created.id} on ${target.key}`);
    const brief = JSON.parse((await harness.runCli(["show", source.key, "--json", "--brief"])).stdout).questions;
    expect(brief[0]).toMatchObject({ supersededBy: created.id, supersededByTask: { key: target.key } });
    expect(structured.listQuestions(target.id)).toHaveLength(1);
  });

  it("accepts a dependency in either direction as the link", async () => {
    const { source, target, block, ask, reject, replace } = setup();
    block(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    await expect(replace(old, target.id, source.id)).resolves.toBeTruthy();
    const other = setup();
    other.block(other.target.id, other.source.id);
    const again = await other.reject(await other.ask(other.source.id, "Does the page load?"));
    await expect(other.replace(again, other.target.id, other.source.id)).resolves.toBeTruthy();
  });

  it("leaves both cards untouched when the request is refused", async () => {
    const { store, project, source, target, relate, ask, reject, approve, replace, both, structured } = setup();
    const third = store.tasks.createTask({ projectId: project.id, title: "Third card" });
    const old = await reject(await ask(source.id, "Does the page load?"));
    const refused = async (attempt: () => unknown, message: string | RegExp) => {
      const before = JSON.stringify(both());
      await expect((async () => attempt())()).rejects.toThrow(message);
      expect(JSON.stringify(both())).toBe(before);
    };
    await refused(() => replace(old, target.id, source.id), /are not linked/);
    relate(source.id, target.id);
    await refused(() => replace({ id: old.id, revision: old.revision + 1 }, target.id, source.id), /is now at revision/);
    await refused(() => replace(old, target.id, third.id), /are not linked/);
    relate(third.id, target.id);
    await refused(() => replace(old, target.id, third.id), /is not on /);
    const open = await ask(source.id, "Does the list load?");
    await refused(() => replace(open, target.id, source.id), /still open/);
    const approved = await approve(await ask(source.id, "Does the form save?"));
    await refused(() => replace(approved, target.id, source.id), /not rejected/);
    const decision = (await structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: source.id, prompt: "Which layout?", mode: "single", options: ["A", "B"] })).question;
    await refused(() => replace(decision, target.id, source.id), /is a decision/);
    await refused(() => replace(old, target.id, "01UNKNOWN0000000000000000"), /Task not found/);
    // Neither card gets a successor, and the same-card diagnostics are as before.
    await expect(structured.handlers.createQuestion({
      kind: "check", askedByThread: null, taskId: target.id, prompt: "Next?", mode: "single", options: [], supersedes: { questionId: old.id, revision: old.revision },
    })).rejects.toThrow(`Question ${old.id} is not on ${target.key}`);
    await replace(old, target.id, source.id);
    await refused(() => replace(old, target.id, source.id, "Once more?"), /already superseded/);
  });

  it("refuses another tracker and an archived card", async () => {
    const { store, source, target, relate, ask, reject, replace, both } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    const before = JSON.stringify(both());
    const foreignProject = store.tasks.createProject({ name: "Elsewhere", prefix: "ELS", color: "blue" });
    const foreign = store.tasks.createTask({ projectId: foreignProject.id, title: "Foreign card" });
    await expect(replace(old, foreign.id, source.id)).rejects.toThrow(/another tracker/);
    store.tasks.updateTask(target.id, { status: "done" });
    store.tasks.setTaskArchived(target.id, true);
    await expect(replace(old, target.id, source.id)).rejects.toThrow(/is archived/);
    store.tasks.setTaskArchived(target.id, false);
    store.tasks.updateTask(source.id, { status: "done" });
    store.tasks.setTaskArchived(source.id, true);
    await expect(replace(old, target.id, source.id)).rejects.toThrow(/is archived/);
    expect(JSON.stringify(both())).toBe(before);
  });

  it("rechecks the relation inside the write and writes nothing when it was removed meanwhile", async () => {
    const { db, source, target, relate, ask, reject, replace, both } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    const before = JSON.stringify(both());
    const pending = replace(old, target.id, source.id);
    // The first checks ran synchronously; the write is still ahead of the receipt step.
    db.prepare("DELETE FROM task_relations").run();
    await expect(pending).rejects.toThrow(/are not linked/);
    expect(JSON.stringify(both())).toBe(before);
  });

  it("lets one of two concurrent replacements win", async () => {
    const { source, target, relate, ask, reject, replace, both } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    const results = await Promise.allSettled([replace(old, target.id, source.id, "First?"), replace(old, target.id, source.id, "Second?")]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [sourceQuestions, targetQuestions] = both();
    expect(targetQuestions).toHaveLength(1);
    expect(sourceQuestions[0]!.supersededBy).toBe(targetQuestions[0]!.id);
  });

  it("keeps the target's readiness gate and the plan debt rule, and leaves the source alone when they refuse", async () => {
    const { store, project, source, target, relate, ask, reject, replace, both } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    const before = JSON.stringify(both());
    store.tasks.updateProject(project.id, { checkReadiness: "on" });
    await expect(replace(old, target.id, source.id)).rejects.toThrow(`--supersedes ${old.id} --supersedes-revision ${old.revision} --supersedes-task ${source.key}`);
    expect(JSON.stringify(both())).toBe(before);
    await expect(replace(old, target.id, source.id, "Does the follow-up render?", { smoke: "Opened the page and saw the table." })).resolves.toBeTruthy();
    const next = setup();
    next.relate(next.source.id, next.target.id);
    const rejected = await next.reject(await next.ask(next.source.id, "Does the page load?"));
    next.store.tasks.updateTask(next.target.id, { status: "in_progress" });
    next.store.tasks.updateProject(next.project.id, { planning: "required" });
    const snapshot = JSON.stringify(next.both());
    await expect(next.replace(rejected, next.target.id, next.source.id)).rejects.toThrow(/Owner checks wait for an approved plan/);
    expect(JSON.stringify(next.both())).toBe(snapshot);
  });

  it("keeps a same-card replacement as it was, also when the card is named", async () => {
    const { structured, source, ask, reject } = setup();
    const old = await reject(await ask(source.id, "Does the page load?"));
    const { question } = await structured.handlers.createQuestion({
      kind: "check", askedByThread: null, taskId: source.id, prompt: "Does it load now?", mode: "single", options: [], supersedes: { questionId: old.id, revision: old.revision, taskId: source.id },
    });
    const [first] = structured.listQuestions(source.id);
    expect(first).toMatchObject({ supersededBy: question.id });
    expect((await structured.handlers.listQuestions({ taskId: source.id })).questions.some((entry) => "supersededByTask" in entry || "supersedesTask" in entry)).toBe(false);
  });

  it("keeps the successor's own checks and refuses to delete either end of the chain", async () => {
    const { structured, source, target, relate, ask, reject, replace } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    const { question } = await replace(old, target.id, source.id);
    await expect(structured.handlers.deleteQuestion({ questionId: old.id, revision: old.revision })).rejects.toThrow(/part of a supersede chain/);
    await expect(structured.handlers.deleteQuestion({ questionId: question.id, revision: 1 })).rejects.toThrow(/part of a supersede chain/);
    await expect(structured.handlers.answerQuestion({ questionId: old.id, revision: old.revision, selectedOptionIds: [], answerText: "late", authorName: "Owner" }))
      .rejects.toThrow(`superseded by ${question.id}`);
  });
});

describe("the check flow of a card whose chain crosses cards", () => {
  it("ends the source chain at the replacement and starts a new chain on the target", async () => {
    const { structured, source, target, relate, ask, reject, approve, replace, harness } = setup();
    relate(source.id, target.id);
    const kept = await approve(await ask(source.id, "Does it open?"));
    const failed = await reject(await ask(source.id, "Does the page load?"));
    const held = await ask(source.id, "Does it print?");
    const listed = async (taskId: string) => JSON.parse((await harness.runCli(["question", "list", taskId === source.id ? source.key : target.key, "--json"])).stdout).questions as Array<{ id: string; state: string; number: number; round: number; heldBy?: unknown }>;
    expect((await listed(source.id)).find((question) => question.id === held.id)).toMatchObject({ state: "held" });
    const { question: successor } = await replace(failed, target.id, source.id);
    const sourceFlow = await listed(source.id);
    expect(sourceFlow.map((question) => [question.id, question.state, question.number, question.round])).toEqual([
      [kept.id, "confirmed", 1, 1], [failed.id, "superseded", 1, 2], [held.id, "open", 2, 2],
    ]);
    expect(sourceFlow.find((question) => question.id === held.id)?.heldBy).toBeUndefined();
    const targetFlow = await listed(target.id);
    expect(targetFlow).toEqual([expect.objectContaining({ id: successor.id, state: "open", number: 1, round: 1 })]);
    const counts = (await structured.handlers.questionCounts({ taskIds: [source.id] })).counts[0]!;
    expect(counts).toMatchObject({ unanswered: 1, waitingOnOwner: true });
    expect(structured.listQuestions(source.id).find((question) => question.id === failed.id)?.supersededBy).toBe(successor.id);
  });
});

describe("messages about a check replaced across cards", () => {
  it("drops an unsent notice of the predecessor and names the card of the successor in a kept withdrawal notice", async () => {
    const { bb, store, harness, source, target, relate, ask, reject, structured, replace } = setup();
    relate(source.id, target.id);
    harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }));
    harness.sdk.stub("threads.send", async () => {});
    const sent = () => harness.sdk.callsTo("threads.send").map((call) => JSON.stringify(call));
    const rejection = await ask(source.id, "Does the page load?");
    // The first claim's send is held open, so everything after it waits unsent.
    let open!: () => void;
    harness.sdk.stub("threads.get", async ({ threadId }) => {
      await new Promise<void>((resolve) => { open = resolve; });
      return makeThreadResponse({ id: threadId, status: "idle" });
    });
    const answer = (question: { id: string; revision: number; options: { id: string; label: string }[] }, label: string | null) =>
      structured.handlers.answerQuestion({
        questionId: question.id, revision: question.revision, authorName: "Owner", answerText: null,
        selectedOptionIds: label ? [question.options.find((option) => option.label === label)!.id] : [],
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const current = () => structured.listQuestions(source.id).find((question) => question.id === rejection.id)!;
    const delivered = checkOutbox(bb, store);
    const firstAnswer = answer(rejection, "Reject");
    await settle();
    const cleared = answer(current(), null);
    await settle();
    const again = answer(current(), "Reject");
    await settle();
    const latest = current();
    const { question: next } = await replace(latest, target.id, source.id);
    harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }));
    open();
    await Promise.all([firstAnswer, cleared, again]);
    await delivered.drain();
    const messages = sent();
    expect(messages.join("\n")).toContain(`This check is superseded by ${next.id} on ${target.key}`);
    expect(messages.join("\n")).toContain(`bb work-board question list ${target.key}`);
    // The replacement's own rejection never went out: the agent never saw it.
    expect(messages.join("\n").match(/Answer:\*\* Reject/g)?.length ?? 0).toBe(1);
    expect(questionSchema.parse(structured.listQuestions(source.id).find((question) => question.id === latest.id)).supersededBy).toBe(next.id);
  });
});

describe("cards joined by a replaced check", () => {
  it("refuses to delete or move one end alone, and allows both ends together or the whole tracker", async () => {
    const { store, project, source, target, relate, ask, reject, replace } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    await replace(old, target.id, source.id);
    const elsewhere = store.tasks.createProject({ name: "Elsewhere", prefix: "ELS", color: "blue" });
    expect(() => store.tasks.deleteTask(source.id)).toThrow(/cannot be deleted/);
    expect(() => store.tasks.deleteTask(target.id)).toThrow(/cannot be deleted/);
    expect(() => store.tasks.moveTaskToProject(source.id, elsewhere.id)).toThrow(/cannot be moved to another tracker/);
    expect(() => store.tasks.moveTaskToProject(target.id, elsewhere.id)).toThrow(/cannot be moved to another tracker/);
    expect(store.tasks.getTask(source.id)?.projectId).toBe(project.id);
    expect(store.tasks.getTask(target.id)?.projectId).toBe(project.id);
    // A family moves as one set, so both ends leave together.
    store.tasks.updateTask(target.id, { parentTaskId: source.id });
    expect(store.tasks.moveTaskToProject(source.id, elsewhere.id).moved).toHaveLength(2);
    expect(store.tasks.getTask(target.id)?.projectId).toBe(elsewhere.id);
    expect(store.tasks.deleteProject(elsewhere.id)).toBe(true);
    expect(store.tasks.getTask(source.id)).toBeUndefined();
  });

  it("keeps the link after the relation is removed and when a card is archived", async () => {
    const { db, store, source, target, relate, ask, reject, replace, structured } = setup();
    relate(source.id, target.id);
    const old = await reject(await ask(source.id, "Does the page load?"));
    const { question } = await replace(old, target.id, source.id);
    db.prepare("DELETE FROM task_relations").run();
    store.tasks.updateTask(source.id, { status: "done" });
    store.tasks.setTaskArchived(source.id, true);
    expect(structured.listQuestions(source.id)[0]).toMatchObject({ id: old.id, supersededBy: question.id });
    expect(structured.listQuestions(target.id)[0]).toMatchObject({ id: question.id, supersedes: old.id });
  });
});
