import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { refreshCheckFlow } from "../db/check-flow";
import { checkFlow } from "../shared/check-flow";
import { questionSchema, type TaskQuestion } from "../shared/contract";
import { createStructuredStore } from "./store";
import { openDecisionIds } from "../plans/pause";
import { staleRows } from "../attention/observe";
import { navigationBadgeCount } from "../api/badge";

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
  const project = store.tasks.createProject({ name: "Flow", prefix: "FLW", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Checks", status: "in_progress" });
  const structured = createStructuredStore(bb, store);
  const db = bb.storage.database();
  /** Asks a check; its creation time is set explicitly so the order never depends on the clock. */
  const ask = async (prompt: string, second: number, extra: Record<string, unknown> = {}) => {
    const { question } = await structured.handlers.createQuestion({ taskId: task.id, kind: "check", askedByThread: null, prompt, mode: "single", options: [], ...extra });
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    db.prepare("UPDATE task_questions SET payload = json_set(payload, '$.createdAt', ?) WHERE id = ?").run(at, question.id);
    refreshCheckFlow(db, task.id);
    return question;
  };
  const answer = (question: { id: string; options: { id: string }[] }, selected: number[], text?: string) =>
    structured.handlers.answerQuestion({
      questionId: question.id, revision: structured.listQuestions(task.id).find((q) => q.id === question.id)!.revision,
      selectedOptionIds: selected.map((index) => question.options[index]!.id), answerText: text, authorName: "You",
    });
  const held = () => db.prepare<[], { question_id: string; held_by: string }>("SELECT question_id, held_by FROM task_question_holds ORDER BY question_id").all();
  return { bb, harness, store, project, task, structured, db, ask, answer, held };
}

describe("a check answer is a verdict plus a comment", () => {
  it("accepts an option with text for a check and refuses it for a single-choice decision", async () => {
    const { structured, task } = setup();
    const check = (await structured.handlers.createQuestion({ taskId: task.id, kind: "check", askedByThread: null, prompt: "Works?", mode: "single", options: [] })).question;
    const decision = (await structured.handlers.createQuestion({ taskId: task.id, kind: "decision", askedByThread: null, prompt: "Which?", mode: "single", options: ["A", "B"] })).question;
    const answered = (question: typeof check) => ({ ...question, selectedOptionIds: [question.options[0]!.id], answerText: "with a note", answeredBy: "You" });
    expect(questionSchema.safeParse(answered(check)).success).toBe(true);
    expect(questionSchema.safeParse(answered(decision)).success).toBe(false);
    expect(questionSchema.safeParse({ ...answered(check), selectedOptionIds: check.options.map((option) => option.id) }).success).toBe(false);
  });

  it("stores both on answerQuestion and keeps both through a later edit", async () => {
    const { structured, task, ask, answer } = setup();
    const check = await ask("Does it work?", 1);
    const { question } = await answer(check, [0], "Looks fine");
    expect(question).toMatchObject({ selectedOptionIds: [check.options[0]!.id], answerText: "Looks fine", answeredBy: "You" });
    expect(structured.listQuestions(task.id)[0]).toMatchObject({ selectedOptionIds: [check.options[0]!.id], answerText: "Looks fine" });
    await expect(structured.handlers.answerQuestion({ questionId: check.id, revision: question.revision, selectedOptionIds: [check.options[0]!.id], answerText: "Another note", authorName: "You" })).resolves.toBeTruthy();
  });

  it("still counts Confirmed with a comment as a confirmation for the readiness reminder", async () => {
    const { harness, structured, task } = setup();
    harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }));
    harness.sdk.stub("threads.send", async () => {});
    const { question } = await structured.handlers.createQuestion({ taskId: task.id, kind: "check", askedByThread: "thr_example", prompt: "Does reload work?", mode: "single", options: [], smoke: "Opened the form and saved a draft.", beyondDesign: "none" });
    await structured.handlers.answerQuestion({ questionId: question.id, revision: 1, selectedOptionIds: [question.options[0]!.id], answerText: "Checked twice", authorName: "You" });
    expect(JSON.stringify(harness.sdk.callsTo("threads.send").at(-1))).toContain("confirmed the last open check");
  });
});

describe("holds after a failed check", () => {
  it("holds the later open checks after a text-only answer, and lifts on replacement", async () => {
    const { structured, task, ask, answer, held } = setup();
    const [one, two, three] = [await ask("One?", 1), await ask("Two?", 2), await ask("Three?", 3)];
    expect(held()).toEqual([]);
    await answer(one, [], "It is broken");
    expect(held()).toEqual([two, three].map((question) => ({ question_id: question.id, held_by: one.id })).sort((a, b) => a.question_id.localeCompare(b.question_id)));
    const current = structured.listQuestions(task.id).find((question) => question.id === one.id)!;
    const replacement = await ask("One again?", 4, { supersedes: { questionId: one.id, revision: current.revision } });
    expect(held()).toEqual([]);
    const flow = checkFlow(structured.listQuestions(task.id));
    expect(flow.chains.map((chain) => [chain.number, chain.headId, chain.state])).toEqual([[1, replacement.id, "open"], [2, two.id, "open"], [3, three.id, "open"]]);
  });

  it("lifts the hold when the failed check is reopened, and holds again on a Problem found option", async () => {
    const { structured, task, ask, answer, held } = setup();
    const [one, two] = [await ask("One?", 1), await ask("Two?", 2)];
    const { question } = await answer(one, [1]);
    expect(held()).toEqual([{ question_id: two.id, held_by: one.id }]);
    await structured.handlers.updateQuestion({ questionId: one.id, revision: question.revision, prompt: one.prompt, mode: "single", options: one.options, reopen: true, authorName: "Agent" });
    expect(held()).toEqual([]);
    expect(structured.listQuestions(task.id)).toHaveLength(2);
  });

  it("a held check can still be answered, and a withdrawn or deleted one leaves the table", async () => {
    const { structured, task, ask, answer, held } = setup();
    const [one, two, three] = [await ask("One?", 1), await ask("Two?", 2), await ask("Three?", 3)];
    await answer(one, [], "broken");
    await answer(two, [0]);
    expect(held().map((row) => row.question_id)).toEqual([three.id]);
    const current = structured.listQuestions(task.id).find((question) => question.id === three.id)!;
    await structured.handlers.withdrawQuestion({ taskId: task.id, questionId: three.id, revision: current.revision, reason: "obsolete", authorName: "Agent" });
    expect(held()).toEqual([]);
  });

  it("keeps the table equal to checkFlow after every kind of write, on generated fixtures", async () => {
    let writes = 0, heldSeen = 0;
    for (const seed of [3, 11, 29]) {
      const { structured, task, db, ask, held } = setup();
      let state = seed;
      const random = (n: number) => ((state = (state * 1103515245 + 12345) % 2147483648) >> 8) % n;
      let second = 1;
      const parity = () => {
        const expected = [...checkFlow(structured.listQuestions(task.id)).held].map(([question_id, held_by]) => ({ question_id, held_by })).sort((a, b) => a.question_id.localeCompare(b.question_id));
        expect(held()).toEqual(expected);
      };
      for (let step = 0; step < 30; step++) {
        const all = structured.listQuestions(task.id);
        const heads = all.filter((question) => question.kind === "check" && !question.supersededBy && !question.withdrawnAt);
        const target = heads[random(heads.length)];
        try {
          const op = random(7);
          if (op === 0 || !target) await ask(`Check ${step}`, random(3) ? second++ : second);
          else if (op === 1 || op === 2) await structured.handlers.answerQuestion({ questionId: target.id, revision: target.revision, selectedOptionIds: random(2) ? [target.options[random(2)]!.id] : [], answerText: random(2) ? "note" : undefined, authorName: "You" });
          else if (op === 3) await structured.handlers.updateQuestion({ questionId: target.id, revision: target.revision, prompt: target.prompt, mode: "single", options: target.options, reopen: true, authorName: "Agent" });
          else if (op === 4) await structured.handlers.withdrawQuestion({ taskId: task.id, questionId: target.id, revision: target.revision, reason: "obsolete", authorName: "Agent" });
          else if (op === 5) await ask(`Replacement ${step}`, random(3) ? second++ : second, { supersedes: { questionId: target.id, revision: target.revision } });
          else await structured.handlers.deleteQuestion({ questionId: target.id, revision: target.revision });
          writes++;
        } catch {
          // A refused write (for example a clear of an open question) changes nothing; the table must still match.
        }
        parity();
        heldSeen += held().length;
      }
      expect(db).toBeTruthy();
    }
    // The fixtures must exercise real writes and real holds, not only refusals.
    expect(writes).toBeGreaterThan(30);
    expect(heldSeen).toBeGreaterThan(5);
  });

  it("rebuilds one card's held checks from its current questions", async () => {
    const { structured, task, db, ask, answer, held } = setup();
    const [one, two] = [await ask("One?", 1), await ask("Two?", 2)];
    await answer(one, [], "broken");
    const expected = [{ question_id: two.id, held_by: one.id }];
    expect(held()).toEqual(expected);
    db.prepare("DELETE FROM task_question_holds").run();
    refreshCheckFlow(db, task.id);
    expect(held()).toEqual(expected);
    expect(structured.listQuestions(task.id)).toHaveLength(2);
  });
});

describe("a new check that is held at once", () => {
  /** The argument lists of every `bb` call in the command, as a shell reads it. */
  const shellArgs = (command: string) => execFileSync("bash", ["-c", `bb() { printf '%s\\0' "$@" '<end>'; }\n${command}`], { encoding: "utf8" })
    .split("<end>\0").filter(Boolean).map((call) => call.split("\0").slice(1, -1));
  const add = async (harness: ReturnType<typeof setup>["harness"], args: string[]) => {
    const result = await harness.runCli([...args, "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as { question: { id: string }; warnings: string[] };
  };
  const holdWarnings = (warnings: readonly string[] = []) => warnings.filter((warning) => warning.startsWith("This check is on hold"));

  it("names the rejected check, and its command leaves one open check in the rejected one's place", async () => {
    const { harness, task, ask, answer, structured, held } = setup();
    const rejected = await ask("Does the list load?", 1);
    await answer(rejected, [1]);
    const prompt = `Does the owner's list load "now"\nwith $HOME, a \\ and \`ticks\`?`;
    const result = await add(harness, ["question", "add", task.key, "--kind", "check", "--prompt", prompt, "--step", "Open the owner's list", "--option", "Yes", "--option", "No", "--multiple", "--recommend", "2", "--recommendation-reason", "It's ready", "--smoke", "Opened the list and saw all three rows."]);
    const [warning] = holdWarnings(result.warnings);
    expect(warning).toContain(`check 1 (${rejected.id}, revision 2) on ${task.key}`);
    const asked = structured.listQuestions(task.id).find((question) => question.id === result.question.id)!;

    const [remove, replace] = shellArgs(warning!.split("\n")[1]!);
    expect((await harness.runCli(remove!)).exitCode).toBe(0);
    const replaced = await add(harness, replace!);
    expect(holdWarnings(replaced.warnings)).toEqual([]);
    const questions = structured.listQuestions(task.id);
    const successor = questions.find((question) => question.id === replaced.question.id)!;
    expect(questions.map((question) => question.id).sort()).toEqual([rejected.id, successor.id].sort());
    expect(successor).toMatchObject({ supersedes: rejected.id, prompt: asked.prompt, steps: asked.steps, mode: "multiple" });
    const content = (question: typeof asked) => question.options.map(({ id: _id, ...option }) => option);
    expect(content(successor)).toEqual(content(asked));
    expect(checkFlow(questions).chainOf.get(successor.id)).toMatchObject({ number: 1, state: "open" });
    expect(held()).toEqual([]);
  });

  it("is returned by the RPC and printed by the text output", async () => {
    const { harness, task, ask, answer, structured } = setup();
    const rejected = await ask("Does the list load?", 1);
    await answer(rejected, [1]);
    const rpc = await structured.handlers.createQuestion({ taskId: task.id, kind: "check", askedByThread: null, prompt: "Does the form save?", mode: "single", options: [] });
    expect(holdWarnings(rpc.warnings)).toHaveLength(1);
    expect(holdWarnings(rpc.warnings)[0]).not.toContain("--option");
    const text = await harness.runCli(["question", "add", task.key, "--kind", "check", "--prompt", "Does the list sort?"]);
    expect(text.stdout).toContain(`Warning: This check is on hold and the owner does not see it: check 1 (${rejected.id}, revision 2)`);
    expect(text.stdout).toContain(`Warning: bb work-board question delete ${task.key} --question `);
  });

  it("says nothing for a first check, a replacement or a decision", async () => {
    const { harness, task, ask, answer } = setup();
    const first = await add(harness, ["question", "add", task.key, "--kind", "check", "--prompt", "Does the list load?"]);
    expect(holdWarnings(first.warnings)).toEqual([]);
    const second = await ask("Does the form save?", 2);
    await answer(second, [1]);
    const later = await ask("Does the list sort?", 3);
    await answer(later, [1]);
    const decision = await add(harness, ["question", "add", task.key, "--prompt", "Which size?", "--option", "Small", "--option", "Large"]);
    expect(holdWarnings(decision.warnings)).toEqual([]);
    // The later rejected check is replaced while the earlier one still holds the round.
    const replacement = await add(harness, ["question", "add", task.key, "--kind", "check", "--prompt", "Does the list sort by date?", "--supersedes", later.id, "--supersedes-revision", "2"]);
    expect(holdWarnings(replacement.warnings)).toEqual([]);
  });
});

describe("what waits on the owner", () => {
  it("does not count a held check, and counts it again once its predecessor is fixed", async () => {
    const { bb, store, project, task, structured, db, ask, answer } = setup();
    const [one, two] = [await ask("One?", 1), await ask("Two?", 2)];
    const waiting = async () => ({
      stale: Boolean(staleRows(db, [task.id])[0]!.waiting_owner),
      filter: store.tasks.listTasks({ waitingOnOwner: true }).some((item) => item.id === task.id),
      badge: { waiting_on_owner: navigationBadgeCount(bb) },
      counts: (await structured.handlers.questionCounts({ taskIds: [task.id] })).counts[0]!,
    });
    expect(await waiting()).toMatchObject({ stale: true, filter: true, badge: { waiting_on_owner: 1 }, counts: { unanswered: 2, checks: 2, waitingOnOwner: true } });
    await answer(one, [], "broken");
    expect(await waiting()).toMatchObject({ stale: false, filter: false, badge: { waiting_on_owner: 0 }, counts: { unanswered: 0, checks: 0, waitingOnOwner: false } });
    // The plan-review pause counts open decisions only, so held checks never touch it.
    expect(openDecisionIds(db, task.id)).toEqual([]);
    const current = structured.listQuestions(task.id).find((question) => question.id === one.id)!;
    await ask("One again?", 3, { supersedes: { questionId: one.id, revision: current.revision } });
    expect(await waiting()).toMatchObject({ stale: true, filter: true, counts: { unanswered: 2 } });
    expect(project.id).toBeTruthy();
    expect(two.id).toBeTruthy();
  });
});

describe("agents read the stable verdict", () => {
  it("carries verdict on every question of question list --json and show --json, labels included", async () => {
    const { harness, task, ask, answer, structured } = setup();
    const russian = ["Подтверждаю", "Есть замечание"];
    const confirmed = await ask("One?", 1);
    const problem = await ask("Two?", 2);
    const text = await ask("Three?", 3);
    const open = await ask("Four?", 4);
    const ru = await ask("Five?", 5, { options: russian });
    const ruOther = await ask("Six?", 6, { options: russian });
    const legacy = await ask("Seven?", 7, { options: ["Confirmed", "Problem found"] });
    const custom = await ask("Eight?", 8, { options: ["Approve", "Maybe", "Reject"] });
    const { question: decision } = await structured.handlers.createQuestion({ taskId: task.id, kind: "decision", askedByThread: null, prompt: "Which?", mode: "single", options: ["A", "B"] });
    await answer(confirmed, [0], "fine");
    await answer(problem, [1]);
    await answer(text, [], "cut off");
    await answer(ru, [0]);
    await answer(ruOther, [1]);
    await answer(legacy, [0]);
    await answer(custom, [0]);
    // Answered, so --brief slims it like other closed questions and must still carry verdict: null.
    await answer(decision as typeof confirmed, [0]);
    const expected = [[confirmed.id, "approve"], [problem.id, "reject"], [text.id, "reject"], [open.id, null], [ru.id, "approve"], [ruOther.id, null], [legacy.id, "approve"], [custom.id, null], [decision.id, null]];
    // A missing key must fail: "verdict" in question, not a value that toEqual would match against null.
    const read = (questions: { id: string; verdict?: string | null }[]) => expected.map(([id]) => { const question = questions.find((entry) => entry.id === id)!; return [id, "verdict" in question ? question.verdict : "missing"]; });
    const list = JSON.parse((await harness.runCli(["question", "list", task.key, "--json"])).stdout) as { questions: { id: string; verdict: string | null; state: string }[] };
    expect(read(list.questions)).toStrictEqual(expected);
    expect(list.questions.find((question) => question.id === ru.id)!.state).toBe("confirmed");
    expect(list.questions.find((question) => question.id === custom.id)!.state).toBe("answered");
    expect(confirmed.options.map((option) => option.label)).toEqual(["Approve", "Reject"]);
    for (const flags of [[], ["--brief"]]) {
      const show = JSON.parse((await harness.runCli(["show", task.key, "--json", ...flags])).stdout) as { questions: { id: string; verdict?: string | null }[] };
      expect(read(show.questions)).toStrictEqual(expected);
    }
  });
});

describe("agents read the flow", () => {
  it("lists checks in flow order with number, state, heldBy and round, and says why one is held", async () => {
    const { harness, task, ask, answer, structured } = setup();
    const [one, two] = [await ask("One?", 1), await ask("Two?", 2)];
    await answer(one, [], "broken");
    const json = JSON.parse((await harness.runCli(["question", "list", task.key, "--json"])).stdout) as { questions: (TaskQuestion & { number: number; state: string; round: number; heldBy?: { id: string; number: number } })[] };
    expect(json.questions.map((question) => [question.id, question.number, question.state, question.round])).toEqual([[one.id, 1, "problem", 1], [two.id, 2, "held", 1]]);
    expect(json.questions[1]!.heldBy).toEqual({ id: one.id, number: 1 });
    const text = await harness.runCli(["question", "list", task.key]);
    expect(text.stderr).toContain(`On hold: waiting for the fix of check 1 (${one.id})`);
    const brief = JSON.parse((await harness.runCli(["show", task.key, "--brief", "--json"])).stdout) as { questions: { id: string; number: number; state: string }[]; task: { waitingOnOwner: boolean } };
    expect(brief.questions.map((question) => [question.id, question.number, question.state])).toEqual([[one.id, 1, "problem"], [two.id, 2, "held"]]);
    expect(brief.task.waitingOnOwner).toBe(false);
    expect((await harness.runCli(["show", task.key, "--brief"])).stdout).toContain("On hold: waiting for the fix of check 1");
    expect(structured.listQuestions(task.id)).toHaveLength(2);
  });
});
