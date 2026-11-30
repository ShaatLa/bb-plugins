import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const PLAN = "# Plan\n\n## Steps\nAdd the table.\n\n## Risks\nNone known.\n";
const AUTHOR = "thr_author";
const REVIEWER = "thr_reviewer";
const MANAGER = "thr_manager";
const OWNER = { kind: "person", threadId: null, name: "Owner" };

async function setup(options: { send?: (input: { threadId: string }) => Promise<unknown> } = {}) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }),
        send: options.send ?? (async () => ({ delivery: "queued", queuedMessage: { id: "queued_example" } })),
      },
    },
  });
  disposers.push(() => harness.dispose());
  await plugin(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  // Planning is the owner's setting, so the fixture writes it directly.
  const db = bb.storage.database();
  db.prepare("UPDATE projects SET planning = 'optional'").run();
  await harness.runCli(["create", "--project", "EXA", "--title", "Planned work"]);
  const taskId = db.prepare<[], { id: string }>("SELECT id FROM tasks").get()!.id;
  const projectId = db.prepare<[], { id: string }>("SELECT id FROM projects").get()!.id;
  const run = (args: string[], threadId?: string) => harness.runCli(args, threadId ? { threadId } : undefined);
  const ok = async (args: string[], threadId?: string) => {
    const result = await run(args, threadId);
    expect(result, `${args.join(" ")}: ${result.stderr}`).toMatchObject({ exitCode: 0, stderr: "" });
    return result.stdout;
  };
  const sentTo = (threadId: string) => (harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>).filter((entry) => entry[0].threadId === threadId).map((entry) => entry[0].input[0]!.text);
  const strictOn = () => ok(["config", "set", "strictPlanning", "on", "--project", "EXA"]);
  const plan = async () => JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan as { version: number; state: string; approvedVersion: number | null; approvedAt: string | null; scopeQuestionId: string | null; firstApprovedVersion: number | null };
  const comments = () => db.prepare<[], { body: string }>("SELECT body FROM comments ORDER BY rowid").all().map((row) => row.body);
  /** Adds an understanding question and has the owner answer it (RPC, like the app). */
  const spec = async (label: string | null, text?: string) => {
    const { question } = JSON.parse(await ok(["question", "add", "EXA-1", "--spec", "--prompt", "You get one table; no UI; it is ready for rollout.", "--json"], AUTHOR));
    if (label === null && text === undefined) return question as { id: string; revision: number };
    const option = question.options.find((entry: { label: string }) => entry.label === label);
    await harness.callRpc("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: option ? [option.id] : [], answerText: text ?? null, authorName: "Owner" });
    return question as { id: string; revision: number };
  };
  const setPlan = (body = PLAN, base = 0, extra: string[] = []) => run(["plan", "set", "EXA-1", "--body", body, "--base-version", String(base), "--summary", "Plan", ...extra], AUTHOR);
  /** A strict project with a plan approved by a reviewer thread at v1. */
  const approved = async () => {
    await strictOn();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    await spec("Confirm");
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    // A question posted "after the approval" must have a later timestamp.
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { bb, db, harness, taskId, projectId, run, ok, sentTo, strictOn, plan, comments, spec, setPlan, approved };
}

describe("strictPlanning setting", () => {
  it("lets an agent turn it on, keeps it off by default and leaves turning it off to the owner", async () => {
    const { run, ok, harness, projectId } = await setup();
    expect(JSON.parse(await ok(["config", "get", "strictPlanning", "--project", "EXA", "--json"])).values).toEqual({ strictPlanning: "off" });
    expect(await ok(["project", "show", "EXA"])).toContain("Strict planning");
    expect(await ok(["config", "set", "strictPlanning", "on", "--project", "EXA"], AUTHOR)).toBe("strictPlanning=on");
    const refused = await run(["config", "set", "strictPlanning", "off", "--project", "EXA", "--json"], AUTHOR);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("strict planning is turned off by the owner in the project settings");
    expect(JSON.parse(refused.stdout).error.code).toBe("owner_only");
    expect(JSON.parse(await ok(["config", "get", "strictPlanning", "--project", "EXA", "--json"])).values).toEqual({ strictPlanning: "on" });
    // The owner's switch in the project settings writes it through updateProject.
    await harness.callRpc("updateProject", { projectId, strictPlanning: "off" });
    expect(JSON.parse(await ok(["config", "get", "strictPlanning", "--project", "EXA", "--json"])).values).toEqual({ strictPlanning: "off" });
  });
});

describe("spec confirmation gate", () => {
  it("posts an understanding question with the fixed options and refuses the combinations the plan names", async () => {
    const { ok, run, spec, taskId, harness } = await setup();
    const question = (await spec(null)) as { id: string };
    const [listed] = (JSON.parse(await ok(["question", "list", "EXA-1", "--json"])).questions as Array<{ id: string; spec?: boolean; kind: string; options: Array<{ label: string }> }>);
    expect(listed).toMatchObject({ id: question.id, spec: true, kind: "decision" });
    expect(listed!.options.map((option) => option.label)).toEqual(["Confirm", "Correct"]);
    const add = (...extra: string[]) => run(["question", "add", "EXA-1", "--spec", "--prompt", "Understanding.", ...extra], AUTHOR);
    expect((await add("--kind", "check")).stderr).toContain("do not combine it with --kind check or --supersedes");
    expect((await add("--option", "Yes")).stderr).toContain("fixed options Confirm and Correct");
    expect((await add("--multiple")).stderr).toContain("fixed options Confirm and Correct");
    expect((await add("--supersedes", question.id, "--supersedes-revision", "1")).stderr).toContain("do not combine it with --kind check or --supersedes");
    // The flag cannot change by update, and neither can the options.
    const shown = (await harness.callRpc("listQuestions", { taskId })) as { questions: Array<{ id: string; revision: number; options: Array<{ id: string; label: string }> }> };
    const q = shown.questions[0]!;
    await expect(harness.callRpc("updateQuestion", { questionId: q.id, revision: q.revision, prompt: "Changed.", mode: "single", options: [{ id: q.options[0]!.id, label: "Yes" }, { id: q.options[1]!.id, label: "Correct" }] })).rejects.toThrow(/keeps its options Confirm and Correct/);
  });

  it("refuses a submit without a confirmed understanding, with the plan's texts", async () => {
    const { run, ok, strictOn, spec, harness } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    // Off: submit as today.
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).exitCode).toBe(0);
    await harness.callRpc("updateProject", { projectId: (await harness.callRpc("listProjects", {}) as { projects: Array<{ id: string }> }).projects[0]!.id, planning: "optional" });
    await strictOn();
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nNone at all.\n", "--base-version", "1", "--summary", "Risks"], AUTHOR);
    const submit = () => run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER, "--json"], AUTHOR);

    const none = await submit();
    expect(none.exitCode).toBe(1);
    expect(JSON.parse(none.stdout).error.code).toBe("spec_unconfirmed");
    expect(none.stderr).toContain('EXA-1: confirm your understanding with the owner before you submit the plan. Post one question: bb work-board question add EXA-1 --spec --prompt "<what the owner gets and sees; out of scope; assumptions>" (each open choice is a separate question add), then submit after the owner answers Confirm.');

    // Open: the open-decision refusal runs first.
    const first = await spec(null);
    expect((await submit()).stderr).toContain(`EXA-1 has an open owner decision (${first.id}); submit after it is answered.`);

    // An agent cannot answer it.
    const agent = await run(["question", "answer", "EXA-1", "--question", first.id, "--text", "Confirm", "--revision", "1"], AUTHOR);
    expect(agent.stderr).toContain("Only the owner answers an understanding question");

    // Withdrawn: the latest one counts.
    await ok(["question", "withdraw", "EXA-1", "--question", first.id, "--revision", "1", "--reason", "Wrong"], AUTHOR);
    expect((await submit()).stderr).toContain(`EXA-1: your latest understanding question ${first.id} was withdrawn. Post a new one: bb work-board question add EXA-1 --spec --prompt "…", then submit after the owner answers Confirm.`);

    // Correct, and a remark without Confirm, are not confirmed.
    const correct = await spec("Correct");
    expect((await submit()).stderr).toContain(`EXA-1: the owner did not confirm your understanding in ${correct.id} (answer: Correct). Post a new one with the corrections: bb work-board question add EXA-1 --spec --prompt "…", then submit after the owner answers Confirm.`);
    const remark = await spec(null, "Almost, but no migration.");
    expect((await submit()).stderr).toContain(`in ${remark.id} (answer: remark only)`);

    // Confirm, with a remark, opens the gate.
    await spec("Confirm", "Fine, mind the rollout.");
    expect((await submit()).exitCode).toBe(0);
    expect(JSON.parse(await ok(["plan", "reviews", "EXA-1", "--json"])).reviews.at(-1).outcome).toBe("pending");

    // A newer question that is not confirmed closes the gate again, and withdrawing it never exposes the older confirmation.
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nOne more.\n", "--base-version", "2", "--summary", "More"], AUTHOR);
    const newer = await spec(null);
    await ok(["question", "withdraw", "EXA-1", "--question", newer.id, "--revision", "1", "--reason", "Changed my mind"], AUTHOR);
    expect((await submit()).stderr).toContain(`your latest understanding question ${newer.id} was withdrawn`);
  });

  it("reopens a confirmed question when its text is edited, and leaves the owner's own submit and the plan writes ungated", async () => {
    const { run, ok, strictOn, spec, harness, taskId } = await setup();
    await strictOn();
    // plan set and plan edit before the confirmation stay allowed.
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nNone.\n", "--base-version", "1", "--summary", "Risks"], AUTHOR);
    const confirmed = await spec("Confirm");
    await ok(["question", "update", "EXA-1", "--question", confirmed.id, "--revision", "2", "--prompt", "You get one table and a backfill.", "--reopen"], AUTHOR);
    const [reopened] = JSON.parse(await ok(["question", "list", "EXA-1", "--json"])).questions as Array<{ answeredBy: string | null; spec: boolean }>;
    expect(reopened).toMatchObject({ answeredBy: null, spec: true });
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).stderr).toContain("open owner decision");
    // The owner sends it to review from the Plan tab without a confirmation.
    const state = (await harness.callRpc("setTaskPlanState", { taskId, state: "in_review", author: OWNER })) as { ok: boolean };
    expect(state.ok).toBe(false); // still paused by the open decision: the same rule as before
    await harness.callRpc("withdrawQuestion", { taskId, questionId: confirmed.id, revision: 3, reason: "Replaced", authorName: "Owner" });
    expect(await harness.callRpc("setTaskPlanState", { taskId, state: "in_review", author: OWNER })).toMatchObject({ ok: true, plan: { state: "in_review" } });
  });
});

describe("approved plan freeze", () => {
  it("sets approvedVersion on the owner's approval and on the owner's state change from a draft, and a defect fix keeps it", async () => {
    const owner = await setup();
    await owner.ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    await owner.ok(["plan", "submit", "EXA-1", "--reviewer", "owner"], AUTHOR);
    expect(await owner.harness.callRpc("approvePlan", { taskId: owner.taskId, author: OWNER })).toMatchObject({ ok: true });
    expect(await owner.plan()).toMatchObject({ version: 1, approvedVersion: 1, firstApprovedVersion: 1 });
    await owner.strictOn();
    await owner.ok(["plan", "set", "EXA-1", "--body", "# Fixed\n", "--base-version", "1", "--summary", "Fix", "--kind", "defect"], AUTHOR);
    expect(await owner.plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, firstApprovedVersion: 1 });

    // From a draft with no review attempt at all.
    const draft = await setup();
    await draft.ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    expect(await draft.harness.callRpc("setTaskPlanState", { taskId: draft.taskId, state: "approved", author: OWNER })).toMatchObject({ ok: true });
    expect(await draft.plan()).toMatchObject({ version: 1, state: "approved", approvedVersion: 1, firstApprovedVersion: 1 });
    await draft.strictOn();
    await draft.ok(["plan", "set", "EXA-1", "--body", "# Fixed\n", "--base-version", "1", "--summary", "Fix", "--kind", "defect"], AUTHOR);
    expect(await draft.plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, firstApprovedVersion: 1 });
  });

  it("has no approved version before the first approval", async () => {
    const { ok, run, strictOn, plan } = await setup();
    await strictOn();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    expect(await plan()).toMatchObject({ approvedVersion: null, firstApprovedVersion: null });
    const none = await run(["plan", "show", "EXA-1", "--approved"]);
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toContain("EXA-1 has no approved plan version");
  });

  it("refuses an agent's plain set, edit and restore on an approved plan, and never refuses the owner", async () => {
    const { ok, run, approved, plan, harness, taskId, setPlan } = await setup();
    await approved();
    expect(await plan()).toMatchObject({ version: 1, state: "approved", approvedVersion: 1, firstApprovedVersion: 1 });
    const frozen = "EXA-1 plan is frozen since the approval of v1. Declare the change: --kind defect (a fix inside the approved scope; it goes back to review as the diff from v1) or --kind scope (a new or changed part; accepted only after the owner confirms a new understanding question).";
    for (const args of [
      ["plan", "set", "EXA-1", "--body", "# Other\n", "--base-version", "1", "--summary", "x"],
      ["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nNew.\n", "--base-version", "1", "--summary", "x"],
      ["plan", "restore", "EXA-1", "--version", "1", "--base-version", "1", "--summary", "x"],
    ]) {
      const refused = await run([...args, "--json"], AUTHOR);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain(frozen);
      expect(JSON.parse(refused.stdout).error.code).toBe("plan_frozen");
    }
    expect((await plan()).version).toBe(1);
    // --kind on a plan that is not frozen is ignored: turn the project off, the same write is accepted.
    await harness.callRpc("updateProject", { projectId: (await harness.callRpc("listProjects", {}) as { projects: Array<{ id: string }> }).projects[0]!.id, strictPlanning: "off" });
    expect((await setPlan("# Other\n", 1, ["--kind", "scope"])).exitCode).toBe(0);
    expect((await plan()).version).toBe(2);
    await harness.callRpc("updateProject", { projectId: (await harness.callRpc("listProjects", {}) as { projects: Array<{ id: string }> }).projects[0]!.id, strictPlanning: "on" });
    // A person author is never refused.
    expect(await harness.callRpc("saveTaskPlan", { taskId, op: "replace", baseVersion: 2, summary: "Owner edit", body: "# Owner\n", author: OWNER })).toMatchObject({ ok: true });
    expect(await ok(["plan", "show", "EXA-1", "--approved"])).toContain("Plan v3");
  });

  it("treats a call with BB_THREAD_ID set and no context thread id as an agent's, so a plain edit is frozen", async () => {
    const { run, approved, plan } = await setup();
    await approved();
    vi.stubEnv("BB_THREAD_ID", AUTHOR);
    try {
      const refused = await run(["plan", "set", "EXA-1", "--body", "# Other\n", "--base-version", "1", "--summary", "x", "--json"]);
      expect(refused.exitCode).toBe(1);
      expect(JSON.parse(refused.stdout).error.code).toBe("plan_frozen");
    } finally { vi.unstubAllEnvs(); }
    expect((await plan()).version).toBe(1);
  });

  it("saves a defect fix, returns it to the reviewer as the diff from the approved version and moves approvedVersion on re-approval", async () => {
    const { ok, run, approved, plan, sentTo, comments } = await setup();
    await approved();
    const saved = await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA typo fixed.\n", "--base-version", "1", "--summary", "Fix typo", "--kind", "defect"], AUTHOR);
    expect(saved).toContain("EXA-1 plan saved as v2");
    expect(saved).toContain("state draft");
    expect(saved.endsWith("\nSubmit it for review of the diff from v1: bb work-board plan submit EXA-1 [--reviewer <thread>]")).toBe(true);
    expect(comments().some((body) => body.includes("defect fix of approved v1") && body.includes("state approved → draft"))).toBe(true);
    expect(await plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, firstApprovedVersion: 1 });
    // The plan stays frozen in draft.
    expect((await run(["plan", "set", "EXA-1", "--body", "# X\n", "--base-version", "2", "--summary", "x"], AUTHOR)).stderr).toContain("frozen since the approval of v1");
    const json = JSON.parse(await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA second typo.\n", "--base-version", "2", "--summary", "Fix again", "--kind", "defect", "--json"], AUTHOR));
    expect(json).toMatchObject({ approvedVersion: 1, version: { version: 3 } });
    // A bare submit reuses the reviewer; the request names only the diff from the approved version.
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain("Defect fix of approved v1: review only the diff from it: bb work-board plan diff EXA-1 --from 1 --to 3");
    await ok(["plan", "approve", "EXA-1", "--version", "3"], REVIEWER);
    expect(await plan()).toMatchObject({ version: 3, state: "approved", approvedVersion: 3, firstApprovedVersion: 1 });
    const approvedBody = JSON.parse(await ok(["plan", "show", "EXA-1", "--approved", "--json"]));
    expect(approvedBody.requested.version).toBe(3);
    expect(approvedBody.plan.approvedVersion).toBe(3);
    expect(JSON.parse(await ok(["plan", "log", "EXA-1", "--json"])).plan.approvedVersion).toBe(3);
    expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).plan).toMatchObject({ approvedVersion: 3, firstApprovedVersion: 1, approvedAt: (await plan()).approvedAt, scopeQuestionId: null });
    expect((await plan()).approvedAt).toEqual(expect.any(String));
    // --approved prints the approved version while a later draft exists.
    await ok(["plan", "set", "EXA-1", "--body", "# Later\n", "--base-version", "3", "--summary", "Later", "--kind", "defect"], AUTHOR);
    expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--approved", "--json"])).requested.version).toBe(3);
  });

  it("refuses a scope change, writes nothing to the plan and tells a live manager once", async () => {
    const { run, approved, plan, sentTo, comments, db, projectId } = await setup();
    await approved();
    db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(projectId, MANAGER);
    const versionsBefore = db.prepare("SELECT COUNT(*) AS n FROM task_plan_versions").get();
    const refused = await run(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nNew part.\n", "--base-version", "1", "--summary", "Add a new part", "--kind", "scope", "--json"], AUTHOR);
    expect(refused.exitCode).toBe(1);
    const error = JSON.parse(refused.stdout).error;
    expect(error).toMatchObject({ code: "plan_scope", notice: { recipient: MANAGER, outcome: "told" } });
    expect(error.message).toBe("EXA-1 plan v1 is approved and frozen: scope changes are refused. Put the new part into the next PR of this card, or take it back to the owner as a new understanding question (bb work-board question add EXA-1 --spec …) and retry with --kind scope after the owner answers Confirm. The project manager thr_manager was told.");
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_plan_versions").get()).toEqual(versionsBefore);
    expect(await plan()).toMatchObject({ version: 1, state: "approved", approvedVersion: 1 });
    expect(sentTo(MANAGER)).toHaveLength(1);
    expect(sentTo(MANAGER)[0]).toContain("scope change of the approved plan v1 was refused");
    expect(comments().at(-1)).toBe(`Scope change refused on approved plan v1 by ${AUTHOR}: Add a new part (section, Risks). Manager: ${MANAGER} · told`);
    // Each attempt notifies again.
    await run(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nNew part.\n", "--base-version", "1", "--summary", "Again", "--kind", "scope"], AUTHOR);
    expect(sentTo(MANAGER)).toHaveLength(2);
  });

  it("states a failed delivery and a missing manager in the refusal, and logs the attempt on the card either way", async () => {
    const failing = await setup({ send: async ({ threadId }) => { if (threadId === MANAGER) throw Object.assign(new Error("thread is gone"), { code: "thread_not_found" }); return { delivery: "queued", queuedMessage: { id: "q" } }; } });
    await failing.approved();
    failing.db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(failing.projectId, MANAGER);
    const scope = ["plan", "set", "EXA-1", "--body", "# New\n", "--base-version", "1", "--summary", "Replace it", "--kind", "scope"];
    const failed = await failing.run(scope, AUTHOR);
    expect(failed.stderr).toMatch(/Telling the project manager thr_manager failed \(.+\); the attempt is logged on the card\.$/m);
    expect(failing.comments().at(-1)).toMatch(/^Scope change refused on approved plan v1 by thr_author: Replace it \(replace\)\. Manager: thr_manager · (failed: .+)$/);

    const lonely = await setup();
    await lonely.approved();
    const none = await lonely.run(scope, AUTHOR);
    expect(none.stderr).toContain("This project has no live manager; the attempt is logged on the card.");
    expect(lonely.comments().at(-1)).toBe(`Scope change refused on approved plan v1 by ${AUTHOR}: Replace it (replace). Manager: none · none`);
    expect(lonely.sentTo(MANAGER)).toEqual([]);
  });

  it("changes nothing for a project with strict planning off", async () => {
    const { ok, run, plan } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    // No spec question: submit as today.
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    expect(await plan()).toMatchObject({ approvedVersion: 1 });
    expect((await run(["plan", "set", "EXA-1", "--body", "# Free\n", "--base-version", "1", "--summary", "Free edit"], AUTHOR)).exitCode).toBe(0);
    const saved = await ok(["plan", "set", "EXA-1", "--body", "# Free again\n", "--base-version", "2", "--summary", "Again", "--kind", "defect"], AUTHOR);
    expect(saved).not.toContain("Submit it for review of the diff");
  });
});

describe("gate before the first approval only", () => {
  it("lets a plan that was approved once resubmit after a defect fix with no understanding question", async () => {
    const { ok, strictOn, plan } = await setup();
    // Approved before strict planning was turned on, so the card has no understanding question at all.
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    await strictOn();
    await ok(["plan", "set", "EXA-1", "--body", "# Fixed\n", "--base-version", "1", "--summary", "Fix", "--kind", "defect"], AUTHOR);
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(await plan()).toMatchObject({ version: 2, state: "in_review", firstApprovedVersion: 1 });
  });
});

describe("specLabels", () => {
  it("validates the two labels, posts questions with them, confirms by the first option and keeps posted questions as they were", async () => {
    const { ok, run, harness, taskId, spec, setPlan, strictOn } = await setup();
    expect(JSON.parse(await ok(["config", "get", "specLabels", "--project", "EXA", "--json"])).values).toEqual({ specLabels: ["Confirm", "Correct"] });
    for (const bad of ['["Only"]', '["A","A"]', '["A","  "]', '["A","B","C"]', JSON.stringify(["A", "x".repeat(61)])])
      expect((await run(["config", "set", "specLabels", bad, "--project", "EXA"], AUTHOR)).exitCode, bad).toBe(1);
    expect(await ok(["config", "set", "specLabels", '["Yes","Not quite"]', "--project", "EXA"], AUTHOR)).toBe('specLabels=["Yes","Not quite"]');
    await strictOn();
    await setPlan();
    const { question } = JSON.parse(await ok(["question", "add", "EXA-1", "--spec", "--prompt", "You get one table.", "--json"], AUTHOR));
    expect(question.options.map((option: { label: string }) => option.label)).toEqual(["Yes", "Not quite"]);
    expect((await run(["question", "add", "EXA-1", "--spec", "--prompt", "Again.", "--option", "Yes"], AUTHOR)).stderr).toContain("fixed options Yes and Not quite");
    const submit = () => run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    // The second option is not a confirmation, and the refusal names the project's first label.
    await harness.callRpc("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[1].id], authorName: "Owner" });
    expect((await submit()).stderr).toContain(`(answer: Not quite). Post a new one with the corrections: bb work-board question add EXA-1 --spec --prompt "…", then submit after the owner answers Yes.`);
    // A later label change leaves the posted question alone; a new label may even repeat the word of the other option.
    await ok(["config", "set", "specLabels", '["Not quite","Yes"]', "--project", "EXA"], AUTHOR);
    const again = await spec("Not quite");
    const listed = (await harness.callRpc("listQuestions", { taskId })) as { questions: Array<{ id: string; options: Array<{ label: string }> }> };
    expect(listed.questions.find((entry) => entry.id === question.id)!.options.map((option) => option.label)).toEqual(["Yes", "Not quite"]);
    expect(listed.questions.find((entry) => entry.id === again.id)!.options.map((option) => option.label)).toEqual(["Not quite", "Yes"]);
    // The first option confirms by position, whatever its text: "Not quite" is the confirm label now.
    expect((await submit()).exitCode).toBe(0);
  });
});

describe("scope change after a newer confirmation", () => {
  const scope = (summary = "Add the report", base = "1") => ["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA new report.\n", "--base-version", base, "--summary", summary, "--kind", "scope"];

  it("stays refused for a question posted before the approval, and for a newer one that is open, withdrawn or corrected", async () => {
    const { run, ok, approved, spec, plan, db } = await setup();
    await approved();
    // The confirmed understanding that preceded the approval does not unlock it.
    expect((await run(scope(), AUTHOR)).stderr).toContain("scope changes are refused");
    const open = await spec(null);
    expect((await run(scope(), AUTHOR)).stderr).toContain("scope changes are refused");
    await ok(["question", "withdraw", "EXA-1", "--question", open.id, "--revision", "1", "--reason", "Wrong"], AUTHOR);
    expect((await run(scope(), AUTHOR)).stderr).toContain("scope changes are refused");
    await spec("Correct");
    expect((await run(scope(), AUTHOR)).stderr).toContain("scope changes are refused");
    expect(await plan()).toMatchObject({ version: 1, state: "approved" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_plan_versions").get()).toEqual({ n: 1 });
  });

  it("saves it after a question posted after the approval is confirmed, tells the manager it was accepted and asks the reviewer for a full review", async () => {
    const { run, ok, approved, spec, plan, comments, db, projectId, sentTo } = await setup();
    await approved();
    db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(projectId, MANAGER);
    const confirmed = await spec("Confirm");
    const saved = await run(scope(), AUTHOR);
    expect(saved).toMatchObject({ exitCode: 0, stderr: "" });
    expect(saved.stdout).toContain("EXA-1 plan saved as v2");
    expect(saved.stdout.endsWith(`\nScope change saved after the owner confirmed ${confirmed.id}; it needs a full review: bb work-board plan submit EXA-1 [--reviewer <thread>]. The project manager ${MANAGER} was told.`)).toBe(true);
    expect(await plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1 });
    const log = comments();
    expect(log.some((body) => body.includes(`scope change of approved v1 after ${confirmed.id}`) && body.includes("state approved → draft"))).toBe(true);
    expect(log.at(-1)).toBe(`Scope change accepted after ${confirmed.id} on approved plan v1 by ${AUTHOR}: Add the report (section, Risks). Manager: ${MANAGER} · told`);
    expect(sentTo(MANAGER).at(-1)).toContain("was accepted after the owner confirmed");
    // The plan stays frozen, and a bare submit needs no new question: the reviewer is asked to read the whole plan.
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain(`Scope change of approved v1 after the owner confirmed ${confirmed.id}: review the whole plan; what changed: bb work-board plan diff EXA-1 --from 1 --to 2`);
    await ok(["plan", "approve", "EXA-1", "--version", "2"], REVIEWER);
    expect(await plan()).toMatchObject({ version: 2, state: "approved", approvedVersion: 2, firstApprovedVersion: 1 });
    // The new approval is later than the confirmation, so a further scope change needs another question.
    expect((await run(scope("Another", "2"), AUTHOR)).stderr).toContain("scope changes are refused");
  });

  it.each(["withdrawn", "second option"])("keeps the full-review line after the confirming question is followed by one that is %s, and clears it on approval", async (followUp) => {
    const { ok, approved, spec, plan, sentTo } = await setup();
    await approved();
    const confirmed = await spec("Confirm");
    await ok(scope(), AUTHOR);
    expect(await plan()).toMatchObject({ version: 2, scopeQuestionId: confirmed.id });
    // A newer understanding question that does not confirm cannot turn the pending change into a defect-only one.
    if (followUp === "withdrawn") {
      const open = await spec(null);
      await ok(["question", "withdraw", "EXA-1", "--question", open.id, "--revision", "1", "--reason", "Wrong"], AUTHOR);
    } else await spec("Correct");
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA typo fixed.\n", "--base-version", "2", "--summary", "Fix", "--kind", "defect"], AUTHOR);
    expect(await plan()).toMatchObject({ version: 3, scopeQuestionId: confirmed.id });
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain(`Scope change of approved v1 after the owner confirmed ${confirmed.id}: review the whole plan; what changed: bb work-board plan diff EXA-1 --from 1 --to 3`);
    // Approval clears it; the next defect edit gets the defect line.
    await ok(["plan", "approve", "EXA-1", "--version", "3"], REVIEWER);
    expect(await plan()).toMatchObject({ version: 3, state: "approved", approvedVersion: 3, scopeQuestionId: null });
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nAnother typo.\n", "--base-version", "3", "--summary", "Fix again", "--kind", "defect"], AUTHOR);
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain("Defect fix of approved v3: review only the diff from it: bb work-board plan diff EXA-1 --from 3 --to 4");
  });

  it("reports the notice of an accepted change in --json", async () => {
    const { run, approved, spec } = await setup();
    await approved();
    await spec("Confirm");
    const json = JSON.parse((await run([...scope(), "--json"], AUTHOR)).stdout);
    expect(json).toMatchObject({ approvedVersion: 1, version: { version: 2 }, notice: { outcome: "none", recipient: null } });
  });
});

