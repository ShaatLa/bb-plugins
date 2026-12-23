import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { createStore } from "../api";
import { createUlid } from "../db/store";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const STEPS = "## Steps\nAdd the table.\n\n## Risks\nNone known.\n";
const PLAN = `# Plan\n\n${STEPS}`;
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
  const store = createStore(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  // Planning is the owner's setting, so the fixture writes it directly.
  const db = bb.storage.database();
  db.prepare("UPDATE projects SET planning = 'optional'").run();
  await harness.runCli(["create", "--project", "EXA", "--title", "Planned work"]);
  const taskId = store.tasks.getTaskByKey("EXA-1")!.id;
  const projectId = store.tasks.listProjects()[0]!.id;
  const run = (args: string[], threadId?: string) => harness.runCli(args, threadId ? { threadId } : undefined);
  const ok = async (args: string[], threadId?: string) => {
    const result = await run(args, threadId);
    expect(result, `${args.join(" ")}: ${result.stderr}`).toMatchObject({ exitCode: 0, stderr: "" });
    return result.stdout;
  };
  const sentTo = (threadId: string) => (harness.sdk.callsTo("threads.send") as Array<[{ threadId: string; input: Array<{ text: string }> }]>).filter((entry) => entry[0].threadId === threadId).map((entry) => entry[0].input[0]!.text);
  const strictOn = () => ok(["config", "set", "strictPlanning", "on", "--project", "EXA"]);
  type Head = { version: number; state: string; approvedVersion: number | null; approvedAt: string | null; scopeChangedAt: string | null; firstApprovedVersion: number | null };
  const plan = async () => JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan as Head;
  const comments = () => store.tasks.listComments(taskId).map((comment) => comment.body);
  const setPlan = (body = PLAN, base = 0, extra: string[] = []) => run(["plan", "set", "EXA-1", "--body", body, "--base-version", String(base), "--summary", "Plan", ...extra], AUTHOR);
  const editSection = (section: string, text: string, base: number, kind?: string, thread = AUTHOR) =>
    run(["plan", "edit", "EXA-1", "--section", section, "--body", text, "--base-version", String(base), "--summary", `Edit ${section}`, ...(kind ? ["--kind", kind] : [])], thread);
  /** A strict project with a plan approved by a reviewer thread at v1. */
  const approved = async () => {
    await strictOn();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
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
  return { bb, db, harness, taskId, projectId, run, ok, sentTo, strictOn, plan, comments, setPlan, editSection, approved, legacySpec };
}

describe("strictPlanning setting", () => {
  it("lets an agent turn it on, keeps it off by default and leaves turning it off to the project manager or the owner", async () => {
    const { run, ok, harness, projectId } = await setup();
    expect(JSON.parse(await ok(["config", "get", "strictPlanning", "--project", "EXA", "--json"])).values).toEqual({ strictPlanning: "off" });
    expect(await ok(["project", "show", "EXA"])).toContain("Strict planning");
    expect(await ok(["config", "set", "strictPlanning", "on", "--project", "EXA"], AUTHOR)).toBe("strictPlanning=on");
    const refused = await run(["config", "set", "strictPlanning", "off", "--project", "EXA", "--json"], AUTHOR);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("strict planning is turned off by the project manager or the owner");
    expect(JSON.parse(refused.stdout).error.code).toBe("owner_only");
    await harness.callRpc("updateProject", { projectId, strictPlanning: "off" });
    expect(JSON.parse(await ok(["config", "get", "strictPlanning", "--project", "EXA", "--json"])).values).toEqual({ strictPlanning: "off" });
    // The retired settings and flags are gone.
    expect((await run(["config", "get", "specLabels", "--project", "EXA"])).exitCode).toBe(1);
    expect((await run(["question", "add", "EXA-1", "--spec", "--prompt", "Understanding."], AUTHOR)).exitCode).toBe(1);
  });
});

describe("submitting a strict plan", () => {
  it("is accepted before the first approval and after a scope edit, and keeps the open-decision refusal first", async () => {
    const { run, ok, strictOn, setPlan, plan } = await setup();
    await strictOn();
    await setPlan();
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).exitCode).toBe(0);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    await pause();
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA new part.\n", "--base-version", "1", "--summary", "New part", "--kind", "scope"], AUTHOR);
    expect(await plan()).toMatchObject({ state: "draft", scopeChangedAt: expect.any(String) });
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).exitCode).toBe(0);
    // An open owner decision still refuses first.
    const other = await setup();
    await other.strictOn();
    await other.setPlan();
    expect((await other.run(["question", "add", "EXA-1", "--prompt", "Which table?", "--option", "A", "--option", "B"], AUTHOR)).exitCode).toBe(0);
    expect((await other.run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).stderr).toContain("open owner decision");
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
    const frozen = "EXA-1 plan is frozen since the approval of v1. Declare the change: --kind defect (a fix inside the approved scope; it goes back to review as the diff from v1) or --kind scope (a new or changed part; it gets a full review).";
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
    const { ok, run, approved, plan, sentTo, comments, harness, projectId } = await setup();
    await harness.callRpc("updateProject", { projectId, maxPlanIterations: null });
    await approved();
    const saved = await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA typo fixed.\n", "--base-version", "1", "--summary", "Fix typo", "--kind", "defect"], AUTHOR);
    expect(saved).toContain("EXA-1 plan saved as v2");
    expect(saved).toContain("state draft");
    expect(saved.endsWith("\nSubmit it for review of the diff from v1: bb work-board plan submit EXA-1 [--reviewer <thread>]")).toBe(true);
    expect(comments().some((body) => body.includes("defect fix of approved v1") && body.includes("state approved → draft"))).toBe(true);
    expect(await plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, firstApprovedVersion: 1, scopeChangedAt: null });
    expect((await run(["plan", "set", "EXA-1", "--body", "# X\n", "--base-version", "2", "--summary", "x"], AUTHOR)).stderr).toContain("frozen since the approval of v1");
    const json = JSON.parse(await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA second typo.\n", "--base-version", "2", "--summary", "Fix again", "--kind", "defect", "--json"], AUTHOR));
    expect(json).toMatchObject({ approvedVersion: 1, version: { version: 3 } });
    // A bare submit reuses the reviewer.
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain("Defect fix of approved v1: review only the diff from it: bb work-board plan diff EXA-1 --from 1 --to 3");
    await ok(["plan", "approve", "EXA-1", "--version", "3"], REVIEWER);
    expect(await plan()).toMatchObject({ version: 3, state: "approved", approvedVersion: 3, firstApprovedVersion: 1 });
    const approvedBody = JSON.parse(await ok(["plan", "show", "EXA-1", "--approved", "--json"]));
    expect(approvedBody.requested.version).toBe(3);
    expect(approvedBody.plan.approvedVersion).toBe(3);
    expect(JSON.parse(await ok(["plan", "log", "EXA-1", "--json"])).plan.approvedVersion).toBe(3);
    const shown = JSON.parse(await ok(["show", "EXA-1", "--json"])).plan;
    expect(shown).toMatchObject({ approvedVersion: 3, firstApprovedVersion: 1, approvedAt: (await plan()).approvedAt, scopeChangedAt: null });
    await ok(["plan", "set", "EXA-1", "--body", "# Later\n", "--base-version", "3", "--summary", "Later", "--kind", "defect"], AUTHOR);
    expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--approved", "--json"])).requested.version).toBe(3);
  });

  it("changes nothing for a project with strict planning off", async () => {
    const { ok, run, plan } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    expect(await plan()).toMatchObject({ approvedVersion: 1 });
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
    expect(saved.stdout).toContain("Scope change of approved v1 saved. It needs a full review: bb work-board plan submit EXA-1 [--reviewer <thread>]. The project manager thr_manager was told.");
    expect(await plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, scopeChangedAt: expect.any(String) });
    const log = comments();
    expect(log.some((body) => body.includes("scope change of approved v1") && body.includes("state approved → draft"))).toBe(true);
    expect(log.at(-1)).toBe(`Scope change saved on approved plan v1 by ${AUTHOR}: Add the report (section, Risks). Manager: ${MANAGER} · told`);
    expect(sentTo(MANAGER)).toHaveLength(1);
    expect(sentTo(MANAGER)[0]).toContain("a scope change of the approved plan v1 was saved");
    expect(sentTo(MANAGER)[0]).toContain("the review is a full one");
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

  it("tells the manager by default, and with the project switch off logs the change without a lookup or a delivery, until it is turned on again", async () => {
    const { ok, run, approved, plan, comments, db, projectId, sentTo, harness } = await setup();
    await approved();
    await harness.callRpc("updateProject", { projectId, maxPlanIterations: null });
    db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(projectId, MANAGER);
    const setting = async () => JSON.parse(await ok(["config", "get", "notifyManagerOnPlanScopeChange", "--project", "EXA", "--json"])).values.notifyManagerOnPlanScopeChange;
    // Absent configuration reads as on; an explicit on behaves alike.
    expect(await setting()).toBe("on");
    await ok(["config", "set", "notifyManagerOnPlanScopeChange", "on", "--project", "EXA"], AUTHOR);
    await ok(scope(), AUTHOR);
    expect(sentTo(MANAGER)).toHaveLength(1);
    // A defect fix is no scope change: no notice either way.
    await ok(["config", "set", "notifyManagerOnPlanScopeChange", "off", "--project", "EXA"], AUTHOR);
    expect(await setting()).toBe("off");
    expect((await run(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nstale base\n", "--base-version", "1", "--summary", "Stale", "--kind", "scope"], AUTHOR)).exitCode).not.toBe(0);
    expect(comments().some((body) => body.includes("Scope change saved") && body.includes("Stale"))).toBe(false);
    const lookups = () => harness.sdk.callsTo("threads.get").length + harness.sdk.callsTo("threads.send").length;
    const asked = lookups();
    const off = await run(scope("Third", "2", "A third part."), AUTHOR);
    expect(off).toMatchObject({ exitCode: 0, stderr: "" });
    expect(off.stdout).toContain("The manager was not told: the project turned these notices off; the change is logged on the card.");
    expect(await plan()).toMatchObject({ version: 3, state: "draft", scopeChangedAt: expect.any(String) });
    expect(comments().at(-1)).toBe(`Scope change saved on approved plan v1 by ${AUTHOR}: Third (section, Risks). Manager: none · disabled (manager was not told: the project turned these notices off)`);
    expect(sentTo(MANAGER)).toHaveLength(1);
    expect(lookups()).toBe(asked);
    const json = JSON.parse((await run([...scope("Fourth", "3", "A fourth part."), "--json"], AUTHOR)).stdout);
    expect(json.notice).toEqual({ recipient: null, outcome: "disabled" });
    expect(sentTo(MANAGER)).toHaveLength(1);
    await ok(["config", "set", "notifyManagerOnPlanScopeChange", "on", "--project", "EXA"], AUTHOR);
    await ok(scope("Fifth", "4", "A fifth part."), AUTHOR);
    expect(sentTo(MANAGER)).toHaveLength(2);
  });

  it("goes to review as a full review, and the approval clears scopeChangedAt so the next defect fix gets the defect line", async () => {
    const { ok, approved, plan, sentTo } = await setup();
    await approved();
    await ok(scope(), AUTHOR);
    await pause();
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain("Scope change of approved v1: review the whole plan; what changed: bb work-board plan diff EXA-1 --from 1 --to 2");
    await ok(["plan", "approve", "EXA-1", "--version", "2"], REVIEWER);
    expect(await plan()).toMatchObject({ version: 2, state: "approved", approvedVersion: 2, scopeChangedAt: null });
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA typo fixed.\n", "--base-version", "2", "--summary", "Fix", "--kind", "defect"], AUTHOR);
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    expect(sentTo(REVIEWER).at(-1)).toContain("Defect fix of approved v2: review only the diff from it: bb work-board plan diff EXA-1 --from 2 --to 3");
  });

});

describe("batch edit of an approved plan", () => {
  const author = { kind: "agent", threadId: AUTHOR, name: AUTHOR };
  const edits = [
    { op: "section", section: "Risks", body: "## Risks\nA new report.\n" },
    { op: "fragment", find: "Add the table.", replace: "Add the table and the report." },
  ];
  type Saved = { ok: boolean; error?: { code: string; message: string }; version?: { version: number; added: number; removed: number }; defectFixOf?: number | null; scopeChange?: { notice: { outcome: string } } };
  const batch = async (ctx: Awaited<ReturnType<typeof setup>>, extra: Record<string, unknown> = {}, list: unknown[] = edits) =>
    (await ctx.harness.callRpc("saveTaskPlan", { taskId: ctx.taskId, op: "batch", baseVersion: 1, summary: "One round", author, edits: list, ...extra })) as Saved;

  it("refuses a batch without a kind on the frozen plan and leaves it alone", async () => {
    const ctx = await setup();
    await ctx.approved();
    const before = ctx.comments().length;
    const refused = await batch(ctx);
    expect(refused).toMatchObject({ ok: false, error: { code: "plan_frozen" } });
    expect(await ctx.plan()).toMatchObject({ version: 1, state: "approved" });
    expect(ctx.comments()).toHaveLength(before);
  });

  it("saves a defect batch as one version that returns to draft and goes to review as the diff from the approved version", async () => {
    const ctx = await setup();
    await ctx.approved();
    const saved = await batch(ctx, { editKind: "defect" });
    expect(saved).toMatchObject({ ok: true, version: { version: 2, added: 2, removed: 2 }, defectFixOf: 1 });
    expect(await ctx.plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, scopeChangedAt: null });
    expect(JSON.parse(await ctx.ok(["plan", "diff", "EXA-1", "--from", "1", "--to", "2", "--json"]))).toMatchObject({ added: 2, removed: 2 });
    expect(ctx.comments().at(-1)).toBe("Plan v2 by thr_author: One round · batch edit (2 edits) · defect fix of approved v1 · +2 −2 lines · state approved → draft");
    expect(await ctx.ok(["plan", "log", "EXA-1"])).toContain("replace");
  });

  it("saves a scope batch once: one version, one scope time, one notice, and none for a refused batch", async () => {
    const ctx = await setup();
    await ctx.approved();
    ctx.db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(ctx.projectId, MANAGER);
    const refused = await batch(ctx, { editKind: "scope" }, [edits[0], { op: "fragment", find: "not in the plan", replace: "x" }]);
    expect(refused).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await ctx.plan()).toMatchObject({ version: 1, state: "approved", scopeChangedAt: null });
    expect(ctx.sentTo(MANAGER)).toEqual([]);
    const saved = await batch(ctx, { editKind: "scope" });
    expect(saved).toMatchObject({ ok: true, version: { version: 2 }, scopeChange: { notice: { outcome: "told" } } });
    expect(await ctx.plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, scopeChangedAt: expect.any(String) });
    expect(ctx.sentTo(MANAGER)).toHaveLength(1);
    expect(ctx.sentTo(MANAGER)[0]).toContain("One round (batch, 2 edits)");
    expect(ctx.sentTo(MANAGER)[0]).not.toContain("the report");
    expect(ctx.comments().at(-1)).toBe(`Scope change saved on approved plan v1 by ${AUTHOR}: One round (batch, 2 edits). Manager: ${MANAGER} · told`);
    expect(ctx.comments().at(-2)).toContain("batch edit (2 edits) · scope change of approved v1");
  });

  it("logs a scope batch without a delivery when the project turned the notices off", async () => {
    const ctx = await setup();
    await ctx.approved();
    ctx.db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(ctx.projectId, MANAGER);
    await ctx.ok(["config", "set", "notifyManagerOnPlanScopeChange", "off", "--project", "EXA"], AUTHOR);
    expect(await batch(ctx, { editKind: "scope" })).toMatchObject({ ok: true, scopeChange: { notice: { outcome: "disabled" } } });
    expect(ctx.sentTo(MANAGER)).toEqual([]);
  });

  it("supersedes the review of a plan in review", async () => {
    const ctx = await setup();
    await ctx.setPlan();
    await ctx.ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    expect(await batch(ctx)).toMatchObject({ ok: true, version: { version: 2 } });
    expect(await ctx.plan()).toMatchObject({ version: 2, state: "draft" });
    expect(JSON.parse(await ctx.ok(["plan", "reviews", "EXA-1", "--json"])).reviews[0].outcome).toBe("superseded");
  });
});

describe("stored understanding questions of release 0.126.0", () => {
  it("still refuses an agent's answer, through the context thread and through BB_THREAD_ID", async () => {
    const { strictOn, setPlan, legacySpec, run, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    const open = legacySpec(null);
    const answer = (thread?: string) => run(["question", "answer", "EXA-1", "--question", open.id, "--answer", open.first, "--revision", String(open.revision)], thread);
    expect((await answer(AUTHOR)).stderr).toContain("Only the owner answers an understanding question");
    vi.stubEnv("BB_THREAD_ID", AUTHOR);
    try { expect((await answer()).stderr).toContain("requires the manager's session context"); } finally { vi.unstubAllEnvs(); }
    const listed = ((await harness.callRpc("listQuestions", { taskId })) as { questions: Array<{ id: string; answeredBy: unknown }> }).questions;
    expect(listed.find((question) => question.id === open.id)?.answeredBy).toBeNull();
    // The owner's own CLI call, with no thread, is not refused.
    delete process.env.BB_THREAD_ID;
    expect((await answer()).exitCode).toBe(0);
  });
});
