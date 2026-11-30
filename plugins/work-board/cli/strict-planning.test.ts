import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { createUlid } from "../db/store";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const RECAP = "## Recap\nYou get one table. Out of scope: the UI. Assumption: the data is small.\n";
const STEPS = "## Steps\nAdd the table.\n\n## Risks\nNone known.\n";
const PLAN = `# Plan\n\n${RECAP}\n${STEPS}`;
const NO_RECAP_PLAN = `# Plan\n\n${STEPS}`;
const AUTHOR = "thr_author";
const REVIEWER = "thr_reviewer";
const MANAGER = "thr_manager";
const OWNER = { kind: "person", threadId: null, name: "Owner" };
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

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
  type Head = { version: number; state: string; approvedVersion: number | null; approvedAt: string | null; scopeChangedAt: string | null; firstApprovedVersion: number | null; recap: { present: boolean; confirmed: boolean; confirmedVersion: number | null; confirmedAt: string | null; confirmedBy: string | null; firstConfirmedAt: string | null; requested: boolean } | null };
  const plan = async () => JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan as Head;
  const comments = () => db.prepare<[], { body: string }>("SELECT body FROM comments ORDER BY rowid").all().map((row) => row.body);
  const confirm = (version: number, author: unknown = OWNER) => harness.callRpc("confirmPlanRecap", { taskId, version, author }) as Promise<{ ok: boolean; error?: { code: string; message: string }; delivered?: string | null; threadId?: string | null }>;
  const setPlan = (body = PLAN, base = 0, extra: string[] = []) => run(["plan", "set", "EXA-1", "--body", body, "--base-version", String(base), "--summary", "Plan", ...extra], AUTHOR);
  const editSection = (section: string, text: string, base: number, kind?: string, thread = AUTHOR) =>
    run(["plan", "edit", "EXA-1", "--section", section, "--body", text, "--base-version", String(base), "--summary", `Edit ${section}`, ...(kind ? ["--kind", kind] : [])], thread);
  /** A strict project with a plan whose Recap the owner confirmed, approved by a reviewer thread at v1. */
  const approved = async () => {
    await strictOn();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    expect((await confirm(1)).ok).toBe(true);
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    // An edit "after the approval" must have a later timestamp.
    await pause();
  };
  /** A stored understanding question of release 0.126.0 (`spec: true`, options Confirm and Correct), as it sits in a live database. */
  const legacySpec = (answer: "first" | "second" | null, flags: { withdrawn?: boolean } = {}) => {
    const id = createUlid(), first = createUlid(), second = createUlid(), now = new Date().toISOString();
    const payload = {
      id, taskId, kind: "decision", spec: true, askedByThread: AUTHOR, prompt: "You get one table.", steps: [], mode: "single",
      options: [{ id: first, label: "Confirm" }, { id: second, label: "Correct" }], allowOther: true,
      selectedOptionIds: answer === "first" ? [first] : answer === "second" ? [second] : [], answerText: null, answeredBy: answer ? "Owner" : null,
      revision: answer ? 2 : 1, createdAt: now, updatedAt: now, history: [],
      ...(flags.withdrawn ? { withdrawnAt: now, withdrawnBy: "Owner", withdrawReason: "Replaced" } : {}),
    };
    db.prepare("INSERT INTO task_questions (id, task_id, payload) VALUES (?, ?, ?)").run(id, taskId, JSON.stringify(payload));
    return { id, first, second, revision: payload.revision };
  };
  return { bb, db, harness, taskId, projectId, run, ok, sentTo, strictOn, plan, comments, confirm, setPlan, editSection, approved, legacySpec };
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
    await harness.callRpc("updateProject", { projectId, strictPlanning: "off" });
    expect(JSON.parse(await ok(["config", "get", "strictPlanning", "--project", "EXA", "--json"])).values).toEqual({ strictPlanning: "off" });
    // The retired settings and flags are gone.
    expect((await run(["config", "get", "specLabels", "--project", "EXA"])).exitCode).toBe(1);
    expect((await run(["question", "add", "EXA-1", "--spec", "--prompt", "Understanding."], AUTHOR)).exitCode).toBe(1);
  });
});

describe("Recap gate", () => {
  it("refuses a submit with no Recap section, with the plan's text", async () => {
    const { run, ok, strictOn, setPlan } = await setup();
    await strictOn();
    await setPlan(NO_RECAP_PLAN);
    const refused = await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER, "--json"], AUTHOR);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe("recap_unconfirmed");
    expect(refused.stderr).toContain('EXA-1: the plan has no Recap section. Add it at the top: bb work-board plan edit EXA-1 --section "Recap" --file recap.md --base-version 1 --summary "Recap" (what the owner gets and sees; out of scope; assumptions), then submit again: the owner confirms it in the Plan card.');
    // No request: there is nothing to confirm yet, so the card does not wait on the owner.
    expect((await ok(["plan", "show", "EXA-1", "--json"])).includes('"requested":false')).toBe(true);
    // The Recap heading is exact: another spelling or level does not count.
    for (const body of [`# Plan\n\n## Рекап\nВы получаете одну таблицу.\n\n${STEPS}`, `# Plan\n\n## Recapitulation\nx\n\n${STEPS}`, `# Plan\n\n### Recap\nx\n\n${STEPS}`, `# Plan\n\n## Summary\nx\n\n${STEPS}`]) {
      await run(["plan", "set", "EXA-1", "--body", body, "--base-version", String(JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan.version), "--summary", "Other"], AUTHOR);
      expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).stderr).toContain("the plan has no Recap section");
      // The head agrees: nothing to confirm, so no Confirm button is offered.
      expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan.recap).toMatchObject({ present: false, confirmed: false });
    }
  });

  it("treats a plan with only a ## Рекап heading as having no Recap section", async () => {
    const { run, ok, strictOn, setPlan } = await setup();
    await strictOn();
    await setPlan(`# Plan\n\n## Рекап\nВы получаете одну таблицу. Вне объёма: интерфейс.\n\n${STEPS}`);
    const head = JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan;
    expect(head.recap).toMatchObject({ present: false, confirmed: false, requested: false });
    const refused = await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER, "--json"], AUTHOR);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe("recap_unconfirmed");
    expect(refused.stderr).toContain("EXA-1: the plan has no Recap section. Add it at the top:");
    // The owner has nothing to confirm either.
    expect(await ok(["plan", "show", "EXA-1"])).toContain("Recap: missing (add a ## Recap section)");
  });

  it("refuses an unconfirmed Recap, asks the owner, and the owner's confirmation clears the request, tells the requester and writes the comment", async () => {
    const { run, ok, strictOn, setPlan, plan, confirm, harness, taskId, sentTo, comments } = await setup();
    await strictOn();
    await setPlan();
    expect(await plan()).toMatchObject({ recap: { present: true, confirmed: false, confirmedAt: null, requested: false } });
    const refused = await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER, "--json"], AUTHOR);
    expect(JSON.parse(refused.stdout).error.code).toBe("recap_unconfirmed");
    expect(refused.stderr).toContain("EXA-1: the owner has not confirmed the Recap of plan v1 yet. Work Board asked the owner to confirm it in the Plan card and tells you when it is confirmed; then run bb work-board plan submit EXA-1 --reviewer <thread>.");
    // The request puts the card in Waiting on me.
    expect(await plan()).toMatchObject({ recap: { requested: true } });
    const counts = (await harness.callRpc("questionCounts", { taskIds: [taskId] })) as { counts: Array<{ waitingOnOwner: boolean; unanswered: number }> };
    expect(counts.counts[0]).toMatchObject({ waitingOnOwner: true, unanswered: 1, recapRequested: true });
    const waiting = (await harness.callRpc("listTasks", { waitingOnOwner: true })) as { tasks: Array<{ id: string }> };
    expect(waiting.tasks.map((task) => task.id)).toEqual([taskId]);
    // The waiting list carries the reason and the link to act on it, in JSON and in text, and show agrees.
    const listed = JSON.parse(await ok(["list", "--project", "EXA", "--waiting-on-owner", "--json"])).tasks as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ key: "EXA-1", waitingOnOwner: true, recapRequested: true, waitingReason: "Confirm the recap", waitingLink: "/plugins/work-board/work-board/task/EXA-1/plan" });
    const table = await ok(["list", "--project", "EXA", "--waiting-on-owner"]);
    expect(table).toContain("WAITING ON ME");
    expect(table).toContain("Confirm the recap: /plugins/work-board/work-board/task/EXA-1/plan");
    expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).task).toMatchObject({ waitingOnOwner: true, waitingReason: "Confirm the recap", waitingLink: "/plugins/work-board/work-board/task/EXA-1/plan" });
    // The owner confirms: the request closes, the submitter is told, the card gets the comment.
    const result = await confirm(1);
    expect(result).toMatchObject({ ok: true, delivered: "sent", threadId: AUTHOR });
    expect(sentTo(AUTHOR).at(-1)).toContain("EXA-1 · the owner confirmed the Recap of plan v1. Submit it now: bb work-board plan submit EXA-1 --reviewer <thread>");
    expect(comments().at(-1)).toBe("Recap of plan v1 confirmed by Owner");
    expect(await plan()).toMatchObject({ recap: { present: true, confirmed: true, confirmedVersion: 1, confirmedBy: "Owner", requested: false } });
    const after = (await harness.callRpc("questionCounts", { taskIds: [taskId] })) as { counts: Array<{ waitingOnOwner: boolean; unanswered: number }> };
    expect(after.counts[0]).toMatchObject({ waitingOnOwner: false, unanswered: 0, recapRequested: false });
    const none = JSON.parse(await ok(["list", "--project", "EXA", "--waiting-on-owner", "--json"])).tasks as unknown[];
    expect(none).toHaveLength(0);
    expect(JSON.parse(await ok(["list", "--project", "EXA", "--json"])).tasks[0]).toMatchObject({ waitingOnOwner: false, recapRequested: false });
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).exitCode).toBe(0);
    // A repeat of a confirmation that holds changes nothing and tells nobody again.
    const sends = sentTo(AUTHOR).length;
    expect(await confirm(1)).toMatchObject({ ok: true, delivered: null });
    expect(sentTo(AUTHOR)).toHaveLength(sends);
  });

  it("keeps the confirmation through an edit of another section and drops it, with the request, on any change of the recap", async () => {
    const { ok, strictOn, setPlan, plan, confirm, editSection, run } = await setup();
    await strictOn();
    await setPlan();
    await confirm(1);
    const first = (await plan()).recap!.firstConfirmedAt;
    expect(first).toEqual(expect.any(String));
    expect((await editSection("Risks", "## Risks\nOne more.\n", 1)).exitCode).toBe(0);
    expect(await plan()).toMatchObject({ version: 2, recap: { confirmed: true, confirmedVersion: 1 } });
    // Whitespace around the text is not a change.
    expect((await editSection("Recap", "## Recap\n\nYou get one table. Out of scope: the UI. Assumption: the data is small.\n\n", 2)).exitCode).toBe(0);
    expect(await plan()).toMatchObject({ version: 3, recap: { confirmed: true } });
    await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    // A real change drops it: the owner sees "Changed since the confirmation".
    expect((await editSection("Recap", "## Recap\nYou get two tables.\n", 3)).exitCode).toBe(0);
    expect(await plan()).toMatchObject({ version: 4, recap: { present: true, confirmed: false, confirmedVersion: 1, requested: false } });
    expect((await plan()).recap!.confirmedAt).toEqual(expect.any(String));
    // A refused submit asks again; a recap change that follows clears that request, and a new submit raises a new one.
    await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    expect(await plan()).toMatchObject({ recap: { requested: true } });
    await editSection("Recap", "## Recap\nYou get three tables.\n", 4);
    expect(await plan()).toMatchObject({ recap: { confirmed: false, requested: false } });
    await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    expect(await plan()).toMatchObject({ recap: { requested: true } });
    // The first confirmation time is durable: a later confirmation, a drop and a deletion leave it as it was.
    expect((await plan()).recap!.firstConfirmedAt).toBe(first);
    await pause();
    await confirm(5);
    expect(await plan()).toMatchObject({ recap: { confirmed: true, firstConfirmedAt: first } });
    // Deleting the section leaves nothing to confirm.
    await ok(["plan", "edit", "EXA-1", "--section", "Recap", "--body", "", "--base-version", "5", "--summary", "Drop"], AUTHOR);
    expect(await plan()).toMatchObject({ recap: { present: false, confirmed: false, firstConfirmedAt: first } });
  });

  it("lets only the owner confirm: an agent author, an old version, a plan with no Recap and a thread's CLI call are refused", async () => {
    const { run, ok, strictOn, setPlan, confirm, plan } = await setup();
    await strictOn();
    await setPlan(NO_RECAP_PLAN);
    expect(await confirm(1)).toMatchObject({ ok: false, error: { message: expect.stringContaining("has no Recap section to confirm") } });
    await setPlan(PLAN, 1);
    const agent = { kind: "agent", threadId: AUTHOR, name: "agent (thr_author)" };
    expect(await confirm(2, agent)).toMatchObject({ ok: false, error: { message: expect.stringContaining("only the owner confirms the Recap, in the Plan card") } });
    expect(await confirm(1)).toMatchObject({ ok: false, error: { code: "plan_conflict" } });
    const refused = await run(["plan", "confirm-recap", "EXA-1", "--version", "2", "--json"], AUTHOR);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout).error).toMatchObject({ code: "owner_only", message: "Only the owner confirms the Recap, in the Plan card" });
    expect((await plan()).recap!.confirmed).toBe(false);
    // The thread of the session is an agent's even when the CLI context carries none.
    vi.stubEnv("BB_THREAD_ID", AUTHOR);
    try { expect((await run(["plan", "confirm-recap", "EXA-1", "--version", "2"])).exitCode).toBe(1); } finally { vi.unstubAllEnvs(); }
    expect((await plan()).recap!.confirmed).toBe(false);
    // From a terminal with no thread, the owner's command works.
    delete process.env.BB_THREAD_ID;
    expect(await ok(["plan", "confirm-recap", "EXA-1", "--version", "2"])).toBe("EXA-1 Recap of plan v2 confirmed");
    expect((await plan()).recap!.confirmed).toBe(true);
  });

  it("runs the open-decision refusal first, shows the Recap state in plan show, and leaves a project with strict planning off alone", async () => {
    const { run, ok, strictOn, setPlan, harness, projectId } = await setup();
    await setPlan(NO_RECAP_PLAN);
    // Off: no recap state, and submit as today.
    expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan.recap).toBeNull();
    expect(await ok(["plan", "show", "EXA-1"])).not.toContain("Recap:");
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).exitCode).toBe(0);
    await strictOn();
    expect(await ok(["plan", "show", "EXA-1"])).toContain("Recap: missing (add a ## Recap section)");
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "1", "--summary", "Recap"], AUTHOR);
    expect(await ok(["plan", "show", "EXA-1"])).toContain("Recap: not confirmed");
    expect((await run(["question", "add", "EXA-1", "--prompt", "Which table?", "--option", "A", "--option", "B"], AUTHOR)).exitCode).toBe(0);
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).stderr).toContain("open owner decision");
    await harness.callRpc("updateProject", { projectId, strictPlanning: "off" });
    expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan.recap).toBeNull();
  });
});

describe("approved plan freeze", () => {
  it("has no approved version before the first approval", async () => {
    const { run, strictOn, setPlan, plan } = await setup();
    await strictOn();
    await setPlan();
    expect(await plan()).toMatchObject({ approvedVersion: null, approvedAt: null, firstApprovedVersion: null, scopeChangedAt: null });
    const none = await run(["plan", "show", "EXA-1", "--approved"]);
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toContain("EXA-1 has no approved plan version");
  });

  it("sets approvedVersion on the owner's approval and on the owner's state change from a draft, and a defect fix keeps it", async () => {
    const owner = await setup();
    await owner.ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    await owner.ok(["plan", "submit", "EXA-1", "--reviewer", "owner"], AUTHOR);
    expect(await owner.harness.callRpc("approvePlan", { taskId: owner.taskId, author: OWNER })).toMatchObject({ ok: true });
    expect(await owner.plan()).toMatchObject({ version: 1, approvedVersion: 1, firstApprovedVersion: 1 });
    await owner.strictOn();
    await owner.ok(["plan", "set", "EXA-1", "--body", `${PLAN}\nFixed.\n`, "--base-version", "1", "--summary", "Fix", "--kind", "defect"], AUTHOR);
    expect(await owner.plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, firstApprovedVersion: 1 });

    const draft = await setup();
    await draft.ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    expect(await draft.harness.callRpc("setTaskPlanState", { taskId: draft.taskId, state: "approved", author: OWNER })).toMatchObject({ ok: true });
    expect(await draft.plan()).toMatchObject({ version: 1, state: "approved", approvedVersion: 1, firstApprovedVersion: 1 });
  });

  it("refuses an agent's plain set, edit and restore on an approved plan, and never refuses the owner", async () => {
    const { ok, run, approved, plan, harness, taskId, setPlan, projectId } = await setup();
    await approved();
    expect(await plan()).toMatchObject({ version: 1, state: "approved", approvedVersion: 1, firstApprovedVersion: 1, scopeChangedAt: null });
    const frozen = "EXA-1 plan is frozen since the approval of v1. Declare the change: --kind defect (a fix inside the approved scope; it goes back to review as the diff from v1) or --kind scope (a new or changed part; the owner re-confirms the Recap before the review).";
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
    // The session's thread counts as an agent even when the CLI context carries none.
    vi.stubEnv("BB_THREAD_ID", AUTHOR);
    try {
      const refused = await run(["plan", "set", "EXA-1", "--body", "# Other\n", "--base-version", "1", "--summary", "x", "--json"]);
      expect(JSON.parse(refused.stdout).error.code).toBe("plan_frozen");
    } finally { vi.unstubAllEnvs(); }
    expect((await plan()).version).toBe(1);
    // --kind on a plan that is not frozen is ignored: turn the project off, the same write is accepted.
    await harness.callRpc("updateProject", { projectId, strictPlanning: "off" });
    expect((await setPlan("# Other\n", 1, ["--kind", "scope"])).exitCode).toBe(0);
    expect((await plan()).version).toBe(2);
    await harness.callRpc("updateProject", { projectId, strictPlanning: "on" });
    // A person author is never refused.
    expect(await harness.callRpc("saveTaskPlan", { taskId, op: "replace", baseVersion: 2, summary: "Owner edit", body: "# Owner\n", author: OWNER })).toMatchObject({ ok: true });
    expect(await ok(["plan", "show", "EXA-1", "--approved"])).toContain("Plan v3");
  });

  it("saves a defect fix, returns it to the reviewer as the diff from the approved version and moves approvedVersion on re-approval", async () => {
    const { ok, run, approved, plan, sentTo, comments } = await setup();
    await approved();
    const firstConfirmed = (await plan()).recap!.firstConfirmedAt;
    expect(firstConfirmed).toEqual(expect.any(String));
    const saved = await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA typo fixed.\n", "--base-version", "1", "--summary", "Fix typo", "--kind", "defect"], AUTHOR);
    expect(saved).toContain("EXA-1 plan saved as v2");
    expect(saved).toContain("state draft");
    expect(saved.endsWith("\nSubmit it for review of the diff from v1: bb work-board plan submit EXA-1 [--reviewer <thread>]")).toBe(true);
    expect(comments().some((body) => body.includes("defect fix of approved v1") && body.includes("state approved → draft"))).toBe(true);
    expect(await plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, firstApprovedVersion: 1, scopeChangedAt: null });
    expect((await run(["plan", "set", "EXA-1", "--body", "# X\n", "--base-version", "2", "--summary", "x"], AUTHOR)).stderr).toContain("frozen since the approval of v1");
    const json = JSON.parse(await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA second typo.\n", "--base-version", "2", "--summary", "Fix again", "--kind", "defect", "--json"], AUTHOR));
    expect(json).toMatchObject({ approvedVersion: 1, version: { version: 3 } });
    // A bare submit reuses the reviewer and needs no new confirmation: after the first approval the gate is off for defect fixes.
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain("Defect fix of approved v1: review only the diff from it: bb work-board plan diff EXA-1 --from 1 --to 3");
    await ok(["plan", "approve", "EXA-1", "--version", "3"], REVIEWER);
    expect(await plan()).toMatchObject({ version: 3, state: "approved", approvedVersion: 3, firstApprovedVersion: 1 });
    // The first confirmation time survives the approvals.
    expect((await plan()).recap!.firstConfirmedAt).toBe(firstConfirmed);
    const approvedBody = JSON.parse(await ok(["plan", "show", "EXA-1", "--approved", "--json"]));
    expect(approvedBody.requested.version).toBe(3);
    expect(approvedBody.plan.approvedVersion).toBe(3);
    expect(JSON.parse(await ok(["plan", "log", "EXA-1", "--json"])).plan.approvedVersion).toBe(3);
    const shown = JSON.parse(await ok(["show", "EXA-1", "--json"])).plan;
    expect(shown).toMatchObject({ approvedVersion: 3, firstApprovedVersion: 1, approvedAt: (await plan()).approvedAt, scopeChangedAt: null, recap: { present: true, confirmed: true } });
    await ok(["plan", "set", "EXA-1", "--body", "# Later\n", "--base-version", "3", "--summary", "Later", "--kind", "defect"], AUTHOR);
    expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--approved", "--json"])).requested.version).toBe(3);
  });

  it("changes nothing for a project with strict planning off", async () => {
    const { ok, run, plan } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", NO_RECAP_PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    expect(await plan()).toMatchObject({ approvedVersion: 1, recap: null });
    expect((await run(["plan", "set", "EXA-1", "--body", "# Free\n", "--base-version", "1", "--summary", "Free edit"], AUTHOR)).exitCode).toBe(0);
    const saved = await ok(["plan", "set", "EXA-1", "--body", "# Free again\n", "--base-version", "2", "--summary", "Again", "--kind", "scope"], AUTHOR);
    expect(saved).not.toContain("Scope change");
    expect((await plan()).scopeChangedAt).toBeNull();
  });
});

describe("scope change on an approved plan", () => {
  const scope = (summary = "Add the report", base = "1", text = "A new report.") => ["plan", "edit", "EXA-1", "--section", "Risks", "--body", `## Risks\n${text}\n`, "--base-version", base, "--summary", summary, "--kind", "scope"];

  it("saves it, returns the plan to draft, notes the manager and logs the cause on the card", async () => {
    const { run, approved, plan, comments, db, projectId, sentTo } = await setup();
    await approved();
    db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(projectId, MANAGER);
    const saved = await run(scope(), AUTHOR);
    expect(saved).toMatchObject({ exitCode: 0, stderr: "" });
    expect(saved.stdout).toContain("EXA-1 plan saved as v2");
    expect(saved.stdout).toContain("Scope change of approved v1 saved. Update the Recap section to describe the new part: the owner confirms it in the Plan card before the review, and the review is a full one; then bb work-board plan submit EXA-1 [--reviewer <thread>]. The project manager thr_manager was told.");
    expect(await plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, scopeChangedAt: expect.any(String) });
    const log = comments();
    expect(log.some((body) => body.includes("scope change of approved v1") && body.includes("state approved → draft"))).toBe(true);
    expect(log.at(-1)).toBe(`Scope change saved on approved plan v1 by ${AUTHOR}: Add the report (section, Risks). Manager: ${MANAGER} · told`);
    expect(sentTo(MANAGER)).toHaveLength(1);
    expect(sentTo(MANAGER)[0]).toContain("a scope change of the approved plan v1 was saved");
    // Every scope change moves scopeChangedAt to the latest one, and each sends its own notice.
    const first = (await plan()).scopeChangedAt!;
    await pause();
    await run(scope("Another", "2", "Another new report."), AUTHOR);
    expect((await plan()).scopeChangedAt! > first).toBe(true);
    expect(sentTo(MANAGER)).toHaveLength(2);
  });

  it("reports the notice in --json, and states a failed delivery and a missing manager", async () => {
    const failing = await setup({ send: async ({ threadId }) => { if (threadId === MANAGER) throw Object.assign(new Error("thread is gone"), { code: "thread_not_found" }); return { delivery: "queued", queuedMessage: { id: "q" } }; } });
    await failing.approved();
    failing.db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(failing.projectId, MANAGER);
    const failed = await failing.run(scope(), AUTHOR);
    expect(failed.stdout).toMatch(/Telling the project manager thr_manager failed \(.+\); the change is logged on the card\.$/m);
    expect(failing.comments().at(-1)).toMatch(/^Scope change saved on approved plan v1 by thr_author: Add the report \(section, Risks\)\. Manager: thr_manager · failed: .+$/);

    const lonely = await setup();
    await lonely.approved();
    const json = JSON.parse((await lonely.run([...scope(), "--json"], AUTHOR)).stdout);
    expect(json).toMatchObject({ approvedVersion: 1, version: { version: 2 }, notice: { outcome: "none", recipient: null } });
    expect(lonely.comments().at(-1)).toBe(`Scope change saved on approved plan v1 by ${AUTHOR}: Add the report (section, Risks). Manager: none · none`);
    expect(lonely.sentTo(MANAGER)).toEqual([]);
  });

  it("holds the plan back until the Recap is confirmed after the change, and a confirmation older than the edit does not count", async () => {
    const { run, ok, approved, plan, confirm, sentTo } = await setup();
    await approved();
    // The scope edit leaves the recap text as it was: the old confirmation predates the change.
    await ok(scope(), AUTHOR);
    expect(await plan()).toMatchObject({ recap: { present: true, confirmed: false, confirmedVersion: 1 } });
    const refused = await run(["plan", "submit", "EXA-1", "--json"], AUTHOR);
    expect(JSON.parse(refused.stdout).error.code).toBe("recap_unconfirmed");
    expect(refused.stderr).toContain("EXA-1: the plan has a scope change since the approval of v1; the owner confirms its Recap first. The owner has not confirmed the Recap of plan v2 yet. Work Board asked the owner to confirm it in the Plan card and tells you when it is confirmed; then run bb work-board plan submit EXA-1 --reviewer <thread>.");
    expect(await plan()).toMatchObject({ recap: { requested: true } });
    // The lead updates the Recap to describe the new part; the owner confirms the new text.
    await ok(["plan", "edit", "EXA-1", "--section", "Recap", "--body", "## Recap\nYou get one table and a report. Out of scope: the UI.\n", "--base-version", "2", "--summary", "Recap", "--kind", "scope"], AUTHOR);
    await pause();
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).exitCode).toBe(1);
    expect(await confirm(3)).toMatchObject({ ok: true, threadId: AUTHOR });
    expect(sentTo(AUTHOR).at(-1)).toContain("the owner confirmed the Recap of plan v3");
    expect(await plan()).toMatchObject({ recap: { confirmed: true, confirmedVersion: 3, requested: false } });
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).exitCode).toBe(0);
  });

  it("needs a confirmation after the latest scope edit: a second edit with the recap unchanged closes the gate again", async () => {
    const { run, ok, approved, plan, confirm } = await setup();
    await approved();
    await ok(scope(), AUTHOR);
    await pause();
    // The recap text is untouched, and the owner confirms it after the first scope edit.
    expect(await confirm(2)).toMatchObject({ ok: true });
    expect(await plan()).toMatchObject({ recap: { confirmed: true } });
    await pause();
    await ok(scope("Second part", "2", "A second report."), AUTHOR);
    expect(await plan()).toMatchObject({ version: 3, recap: { confirmed: false, confirmedVersion: 2 } });
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).stderr).toContain("the plan has a scope change since the approval of v1; the owner confirms its Recap first.");
    await pause();
    expect(await confirm(3)).toMatchObject({ ok: true });
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).exitCode).toBe(0);
  });

  it("asks the reviewer for a full review, and the approval clears scopeChangedAt so the next defect fix gets the defect line", async () => {
    const { ok, approved, plan, confirm, sentTo } = await setup();
    await approved();
    await ok(["plan", "edit", "EXA-1", "--section", "Recap", "--body", "## Recap\nYou get two tables.\n", "--base-version", "1", "--summary", "Recap", "--kind", "scope"], AUTHOR);
    await pause();
    await confirm(2);
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain("Scope change of approved v1, the Recap re-confirmed by the owner: review the whole plan; what changed: bb work-board plan diff EXA-1 --from 1 --to 2");
    await ok(["plan", "approve", "EXA-1", "--version", "2"], REVIEWER);
    expect(await plan()).toMatchObject({ version: 2, state: "approved", approvedVersion: 2, scopeChangedAt: null });
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA typo fixed.\n", "--base-version", "2", "--summary", "Fix", "--kind", "defect"], AUTHOR);
    // After the approval the gate is off for a defect fix, and the request is the defect line.
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain("Defect fix of approved v2: review only the diff from it: bb work-board plan diff EXA-1 --from 2 --to 3");
  });
});

describe("legacy pass for stored understanding questions (carry-over of release 0.126.0)", () => {
  const submit = (run: Awaited<ReturnType<typeof setup>>["run"]) => run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);

  it("passes the first submit with a confirmed understanding question and no Recap", async () => {
    const { strictOn, setPlan, legacySpec, run, plan } = await setup();
    await strictOn();
    await setPlan(NO_RECAP_PLAN);
    legacySpec("first");
    expect((await submit(run)).exitCode).toBe(0);
    expect(await plan()).toMatchObject({ state: "in_review", recap: { present: false } });
  });

  it("blocks while the question is open, passes when the owner answers its first option, and falls back to the Recap gate on the second option or a deleted question", async () => {
    const { strictOn, setPlan, legacySpec, run, harness, taskId } = await setup();
    await strictOn();
    await setPlan(NO_RECAP_PLAN);
    const open = legacySpec(null);
    // An open understanding question is an open owner decision: the existing refusal, and the card waits on the owner.
    expect((await submit(run)).stderr).toContain(`EXA-1 has an open owner decision (${open.id}); submit after it is answered.`);
    const counts = (await harness.callRpc("questionCounts", { taskIds: [taskId] })) as { counts: Array<{ waitingOnOwner: boolean }> };
    expect(counts.counts[0]!.waitingOnOwner).toBe(true);
    // The owner answers the second option: back to the Recap gate.
    await harness.callRpc("answerQuestion", { questionId: open.id, revision: open.revision, selectedOptionIds: [open.second], authorName: "Owner" });
    expect((await submit(run)).stderr).toContain("the plan has no Recap section");
    // Answering again with the first option (the owner changes their mind) passes.
    await harness.callRpc("answerQuestion", { questionId: open.id, revision: open.revision + 1, selectedOptionIds: [open.first], authorName: "Owner" });
    expect((await submit(run)).exitCode).toBe(0);
    // A deleted question leaves only the Recap gate.
    const other = await setup();
    await other.strictOn();
    await other.setPlan(NO_RECAP_PLAN);
    const gone = other.legacySpec("first");
    other.db.prepare("DELETE FROM task_questions WHERE id = ?").run(gone.id);
    expect((await submit(other.run)).stderr).toContain("the plan has no Recap section");
  });

  it("reads the latest question, withdrawn ones included: a newer withdrawn or unconfirmed one hides an older confirmation", async () => {
    const { strictOn, setPlan, legacySpec, run } = await setup();
    await strictOn();
    await setPlan(NO_RECAP_PLAN);
    legacySpec("first");
    await pause();
    legacySpec(null, { withdrawn: true });
    expect((await submit(run)).stderr).toContain("the plan has no Recap section");
    await pause();
    legacySpec("first");
    expect((await submit(run)).exitCode).toBe(0);
  });

  it("covers only the first approval: a defect fix resubmits, and a scope change needs a Recap confirmed after it", async () => {
    const { strictOn, setPlan, legacySpec, run, ok, plan, confirm, editSection } = await setup();
    await strictOn();
    await setPlan(NO_RECAP_PLAN);
    legacySpec("first");
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    await pause();
    expect(await plan()).toMatchObject({ approvedVersion: 1, firstApprovedVersion: 1, recap: { present: false } });
    // A defect fix resubmits with nothing more.
    expect((await editSection("Risks", "## Risks\nA typo fixed.\n", 1, "defect")).exitCode).toBe(0);
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).exitCode).toBe(0);
    await ok(["plan", "approve", "EXA-1", "--version", "2"], REVIEWER);
    await pause();
    // A scope change is saved, but its submit needs a Recap: the lead adds one and the owner confirms it.
    expect((await editSection("Risks", "## Risks\nA new part.\n", 2, "scope")).exitCode).toBe(0);
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).stderr).toContain("the plan has no Recap section");
    await ok(["plan", "set", "EXA-1", "--body", `# Plan\n\n${RECAP}\n${STEPS}`, "--base-version", "3", "--summary", "Recap", "--kind", "scope"], AUTHOR);
    await pause();
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).stderr).toContain("the plan has a scope change since the approval of v2; the owner confirms its Recap first.");
    expect(await confirm(4)).toMatchObject({ ok: true });
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).exitCode).toBe(0);
  });

  it("refuses an agent's answer to a stored understanding question, through the context thread and through BB_THREAD_ID, so it cannot unlock the pass", async () => {
    const { strictOn, setPlan, legacySpec, run, db } = await setup();
    await strictOn();
    await setPlan(NO_RECAP_PLAN);
    const open = legacySpec(null);
    const answer = (thread?: string) => run(["question", "answer", "EXA-1", "--question", open.id, "--answer", open.first, "--revision", String(open.revision)], thread);
    expect((await answer(AUTHOR)).stderr).toContain("Only the owner answers an understanding question");
    vi.stubEnv("BB_THREAD_ID", AUTHOR);
    try { expect((await answer()).stderr).toContain("Only the owner answers an understanding question"); } finally { vi.unstubAllEnvs(); }
    expect(db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE id = ?").get(open.id)!.payload).toContain('"answeredBy":null');
    expect((await submit(run)).stderr).toContain("open owner decision");
    // The owner's own CLI call, with no thread, is not refused.
    delete process.env.BB_THREAD_ID;
    expect((await answer()).exitCode).toBe(0);
    expect((await submit(run)).exitCode).toBe(0);
  });
});

