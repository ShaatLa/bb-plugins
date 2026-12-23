import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { createStore } from "../api";
import { createUlid } from "../db/store";
import * as rewriteAnalysis from "../plans/recap-rewrite-warning";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const RECAP = "You get one table. Out of scope: the UI. Assumption: the data is small.";
const RECAP_LINE = "Write the Overview for the owner now: bb work-board plan recap EXA-1 --file recap.md (what the owner gets and sees; out of scope; assumptions). If the project requires the owner's Approve, wait for that approval before starting executor, designer or QA work.";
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
  type Head = { version: number; state: string; approvedVersion: number | null; approvedAt: string | null; scopeChangedAt: string | null; firstApprovedVersion: number | null; recap: { body: string | null; revision: number; updatedAt: string | null; updatedBy: string | null; acknowledged: boolean; acknowledgedAt: string | null; acknowledgedBy: string | null; firstAcknowledgedAt: string | null; waiting: boolean } | null };
  const plan = async () => JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan as Head;
  const comments = () => store.tasks.listComments(taskId).map((comment) => comment.body);
  const acknowledge = (revision: number, author: unknown = OWNER) => harness.callRpc("acknowledgePlanRecap", { taskId, revision, author }) as Promise<{ ok: boolean; error?: { code: string; message: string } }>;
  const setRecap = (body = RECAP, thread: string | undefined = AUTHOR) => run(["plan", "recap", "EXA-1", "--body", body], thread);
  const counts = async () => ((await harness.callRpc("questionCounts", { taskIds: [taskId] })) as { counts: Array<{ waitingOnOwner: boolean; unanswered: number; recapWaiting: boolean }> }).counts[0]!;
  const setPlan = (body = PLAN, base = 0, extra: string[] = []) => run(["plan", "set", "EXA-1", "--body", body, "--base-version", String(base), "--summary", "Plan", ...extra], AUTHOR);
  const editSection = (section: string, text: string, base: number, kind?: string, thread = AUTHOR) =>
    run(["plan", "edit", "EXA-1", "--section", section, "--body", text, "--base-version", String(base), "--summary", `Edit ${section}`, ...(kind ? ["--kind", kind] : [])], thread);
  /** A strict project with a plan approved by a reviewer thread at v1; the lead has not written the Recap yet. */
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
  return { bb, db, harness, taskId, projectId, run, ok, sentTo, strictOn, plan, comments, acknowledge, setRecap, counts, setPlan, editSection, approved, legacySpec };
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

describe("Overview field", () => {
  it("saves the revision when advisory analysis fails", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId, plan } = await setup();
    await strictOn();
    await setPlan();
    await setRecap("The team sends a clear useful report to every reader each Monday.");
    expect((await acknowledge(1)).ok).toBe(true);
    const spy = vi.spyOn(rewriteAnalysis, "recapRewriteWarning").mockImplementation(() => { throw new Error("analysis failed"); });
    try {
      const body = "Every Monday the team sends a clear useful report to each reader.";
      const result = await harness.callRpc("setPlanRecap", { taskId, body, author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true }) as Record<string, unknown>;
      expect(result).toMatchObject({ ok: true, revision: 2 });
      expect(result).not.toHaveProperty("rewriteWarning");
      expect(await plan()).toMatchObject({ recap: { body, revision: 2 } });
      expect(spy).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
  });

  it("skips warnings after an objection before the first acknowledgement", async () => {
    const { strictOn, setPlan, setRecap, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    await setRecap("The team sends a clear useful report to every reader each Monday.");
    expect(await harness.callRpc("requestPlanRecapChanges", { taskId, revision: 1, baselineRevision: null, comment: "Please adjust it.", author: OWNER })).toMatchObject({ ok: true });
    const result = await harness.callRpc("setPlanRecap", { taskId, body: "Every Monday the team sends a clear useful report to each reader.", author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true }) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, revision: 2 });
    expect(result).not.toHaveProperty("rewriteWarning");
  });

  it("skips warnings when an acknowledged revision has no held body", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId, db } = await setup();
    await strictOn();
    await setPlan();
    await setRecap("The team sends a clear useful report to every reader each Monday.");
    expect((await acknowledge(1)).ok).toBe(true);
    db.prepare("UPDATE task_plans SET recap_ack_body = NULL WHERE task_id = ?").run(taskId);
    const result = await harness.callRpc("setPlanRecap", { taskId, body: "Every Monday the team sends a clear useful report to each reader.", author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true }) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, revision: 2 });
    expect(result).not.toHaveProperty("rewriteWarning");
  });

  it("advises on rewording against the held baseline and preserves the legacy RPC shape", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId, run } = await setup();
    await strictOn();
    await setPlan();
    const before = Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1} gives readers a clear useful summary of the planned changes.`).join("\n\n");
    const after = Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1} gives a clear useful summary of the planned changes to readers.`).join("\n\n");
    expect((await setRecap(before)).exitCode).toBe(0);
    expect((await acknowledge(1)).ok).toBe(true);
    const author = { kind: "agent", threadId: AUTHOR, name: "Agent" };
    const legacy = await harness.callRpc("setPlanRecap", { taskId, body: after, author }) as Record<string, unknown>;
    expect(legacy.ok).toBe(true);
    expect(legacy).not.toHaveProperty("rewriteWarning");
    const optIn = await harness.callRpc("setPlanRecap", { taskId, body: after, author, includeRewriteWarning: true }) as { ok: boolean; rewriteWarning: unknown };
    expect(optIn.ok).toBe(true);
    expect(optIn.rewriteWarning).toMatchObject({ baselineRevision: 1, revision: 3, changedWordPercent: 100, paragraphs: [1, 2, 3, 4, 5], additionalParagraphCount: 1 });
    const human = await run(["plan", "recap", "EXA-1", "--body", after], AUTHOR);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("EXA-1 Overview saved as r4\n");
    expect(human.stdout).toContain("A paragraph whose content really changed may be rewritten.");
    expect(human.stdout).toContain("bb work-board plan recap EXA-1 --file PATH");
    const json = await run(["plan", "recap", "EXA-1", "--body", after, "--json"], AUTHOR);
    expect(JSON.parse(json.stdout).rewriteWarning).toMatchObject({ baselineRevision: 1, revision: 5, paragraphs: [1, 2, 3, 4, 5], additionalParagraphCount: 1 });
  });

  it("skips warnings without a held baseline and for a small genuine edit", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    const before = "You get one table.";
    await setRecap(before);
    const author = { kind: "agent", threadId: AUTHOR, name: "Agent" };
    const save = (body: string) => harness.callRpc("setPlanRecap", { taskId, body, author, includeRewriteWarning: true }) as Promise<Record<string, unknown>>;
    expect(await save("You get two tables.")).not.toHaveProperty("rewriteWarning");
    expect((await acknowledge(2)).ok).toBe(true);
    expect(await save("You get three tables.")).not.toHaveProperty("rewriteWarning");
  });

  it("keeps the acknowledged baseline after an objection and bounds a short warning", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    const before = "The team sends a clear useful report to every reader each Monday.";
    const after = "Every Monday the team sends a clear useful report to each reader.";
    await setRecap(before);
    expect((await acknowledge(1)).ok).toBe(true);
    await setRecap(after);
    expect(await harness.callRpc("requestPlanRecapChanges", { taskId, revision: 2, baselineRevision: 1, comment: "Please adjust it.", author: OWNER })).toMatchObject({ ok: true });
    const result = await harness.callRpc("setPlanRecap", { taskId, body: after, author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true });
    expect(result).toMatchObject({ ok: true, rewriteWarning: { baselineRevision: 1, revision: 3, paragraphs: [1], additionalParagraphCount: 0 } });
  });

  it("saves repeats, whitespace-only changes, clears and deliberate rewrites", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    const before = "The team sends a clear useful report to every reader each Monday.";
    await setRecap(before);
    expect((await acknowledge(1)).ok).toBe(true);
    const author = { kind: "agent", threadId: AUTHOR, name: "Agent" };
    const save = (body: string | null) => harness.callRpc("setPlanRecap", { taskId, body, author, includeRewriteWarning: true }) as Promise<Record<string, unknown>>;
    for (const body of [before, before.replace("clear useful", "clear  useful"), null]) {
      const result = await save(body);
      expect(result.ok).toBe(true);
      expect(result).not.toHaveProperty("rewriteWarning");
    }
    const rewritten = await save("Every Monday the team sends a clear useful report to each reader.");
    expect(rewritten.ok).toBe(true);
    expect(rewritten).toHaveProperty("rewriteWarning");
  });

  it("saves without an advisory when a later changed stretch exceeds the analysis budget", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    const before = ["The team sends a clear useful report to every reader each Monday.", "A stable separator.", ...Array.from({ length: 257 }, (_, i) => `old${i}`)].join("\n\n");
    const after = ["Every Monday the team sends a clear useful report to each reader.", "A stable separator.", ...Array.from({ length: 257 }, (_, i) => `new${i}`)].join("\n\n");
    expect((await setRecap(before)).exitCode).toBe(0);
    expect((await acknowledge(1)).ok).toBe(true);
    const result = await harness.callRpc("setPlanRecap", { taskId, body: after, author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true }) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty("rewriteWarning");
  });

  it("skips isolated word edits but warns on a broader rewrite that also changes a number", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    const before = "The team sends a clear useful report to every reader each Monday after 10 days.";
    await setRecap(before);
    expect((await acknowledge(1)).ok).toBe(true);
    const save = (body: string) => harness.callRpc("setPlanRecap", { taskId, body, author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true }) as Promise<Record<string, unknown>>;
    for (const body of [
      "The team sends a clear useful report to every reader each Monday after 20 days.",
      "The team sends a clear useful report to every reader each Tuesday after 10 days.",
      "The team sends a clear useful report to every reader each Monday after 10 business days.",
      "The team sends a useful report to every reader each Monday after 10 days.",
    ]) expect(await save(body)).not.toHaveProperty("rewriteWarning");
    const changed = await save("After 20 days every reader receives each Monday a clear useful report the team sends.");
    expect(changed.ok).toBe(true);
    expect(changed).toHaveProperty("rewriteWarning");
  });

  it("requires six shared occurrences for a rewording hint", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    const save = (body: string) => harness.callRpc("setPlanRecap", { taskId, body, author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true }) as Promise<Record<string, unknown>>;
    await setRecap("Alpha beta gamma delta epsilon.");
    expect((await acknowledge(1)).ok).toBe(true);
    expect(await save("Epsilon delta gamma beta alpha.")).not.toHaveProperty("rewriteWarning");
    await save("Alpha beta gamma delta epsilon zeta.");
    expect((await acknowledge(3)).ok).toBe(true);
    expect(await save("Zeta epsilon delta gamma beta alpha.")).toMatchObject({ ok: true, rewriteWarning: { baselineRevision: 3, revision: 4, paragraphs: [1], additionalParagraphCount: 0 } });
  });

  it("counts only original block text as verbatim when whitespace differs", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    await setRecap("Stable text.\n\nThese  words remain in the paragraph.\n\nThe team sends a clear useful report to every reader each Monday.");
    expect((await acknowledge(1)).ok).toBe(true);
    const result = await harness.callRpc("setPlanRecap", { taskId, body: "Stable text.\n\nThese words remain in the paragraph.\n\nEvery Monday the team sends a clear useful report to each reader.", author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true });
    expect(result).toMatchObject({ ok: true, rewriteWarning: { baselineRevision: 1, revision: 2, changedWordPercent: 90, paragraphs: [3], additionalParagraphCount: 0 } });
  });

  it("counts whole retained blocks and does not warn for deleting a block", async () => {
    const { strictOn, setPlan, setRecap, acknowledge, harness, taskId } = await setup();
    await strictOn();
    await setPlan();
    const retained = "One two three four five six.";
    const old = "The team sends a clear useful report to every reader each Monday.";
    const rewritten = "Every Monday the team sends a clear useful report to each reader.";
    await setRecap(`${retained}\n\n${old}`);
    expect((await acknowledge(1)).ok).toBe(true);
    const save = (body: string) => harness.callRpc("setPlanRecap", { taskId, body, author: { kind: "agent", threadId: AUTHOR, name: "Agent" }, includeRewriteWarning: true }) as Promise<Record<string, unknown>>;
    expect(await save(`${retained}\n\n${rewritten}`)).toMatchObject({ ok: true, rewriteWarning: { baselineRevision: 1, revision: 2, changedWordPercent: 67, paragraphs: [2], additionalParagraphCount: 0 } });
    const deletion = await save(retained);
    expect(deletion.ok).toBe(true);
    expect(deletion).not.toHaveProperty("rewriteWarning");
  });

  it("sets, prints and clears it with a new revision each time, no plan version and a card comment", async () => {
    const { run, ok, strictOn, setPlan, setRecap, plan, comments } = await setup();
    await strictOn();
    await setPlan();
    expect(await plan()).toMatchObject({ version: 1, recap: { body: null, revision: 0, acknowledged: false, waiting: false } });
    expect(await ok(["plan", "recap", "EXA-1"])).toBe("EXA-1 has no Overview");
    expect((await setRecap()).stdout).toBe("EXA-1 Overview saved as r1");
    expect(comments().at(-1)).toBe("Overview r1 by agent (thr_author)");
    // The field is not the body: no new plan version, and the body is not parsed for a Recap.
    expect(await plan()).toMatchObject({ version: 1, recap: { body: RECAP, revision: 1, updatedBy: "agent (thr_author)" } });
    expect(JSON.parse(await ok(["plan", "log", "EXA-1", "--json"])).versions).toHaveLength(1);
    expect(await ok(["plan", "recap", "EXA-1"])).toMatch(new RegExp(`^Overview r1 by agent \\(thr_author\\) · .+ · not read by the owner yet\\n\\n${RECAP}$`));
    expect(JSON.parse(await ok(["plan", "recap", "EXA-1", "--json"])).recap).toMatchObject({ body: RECAP, revision: 1 });
    // A set from a file or inline replaces it; the revision only grows.
    expect((await setRecap("You get two tables.")).stdout).toBe("EXA-1 Overview saved as r2");
    expect((await plan()).recap).toMatchObject({ body: "You get two tables.", revision: 2 });
    expect((await ok(["plan", "recap", "EXA-1", "--clear"], AUTHOR))).toBe("EXA-1 Overview cleared as r3");
    expect(comments().at(-1)).toBe("Overview r3 cleared by agent (thr_author)");
    expect((await plan()).recap).toMatchObject({ body: null, revision: 3, acknowledged: false, waiting: false });
    expect((await run(["plan", "recap", "EXA-1", "--clear"], AUTHOR)).stderr).toContain("EXA-1 has no Overview to clear");
    expect((await setRecap()).stdout).toBe("EXA-1 Overview saved as r4");
    // Nothing of the body is parsed for a Recap, whatever its headings say.
    await setPlan(`# Plan\n\n## Recap\nIgnored text.\n\n${STEPS}`, 1);
    expect((await plan()).recap).toMatchObject({ body: RECAP, revision: 4 });
  });

  it("limits it to 4 KB, refuses an empty one and a secret, and needs a plan", async () => {
    const { run, strictOn, setPlan, setRecap, plan } = await setup();
    await strictOn();
    expect((await setRecap()).stderr).toContain("EXA-1 has no plan yet");
    await setPlan();
    expect((await setRecap("x".repeat(4096))).exitCode).toBe(0);
    const big = await run(["plan", "recap", "EXA-1", "--body", "é".repeat(2049), "--json"], AUTHOR);
    expect(big.exitCode).toBe(1);
    expect(JSON.parse(big.stdout).error).toMatchObject({ code: "plan_invalid", message: expect.stringContaining("4098 bytes; at most 4 KB") });
    expect((await setRecap("   \n")).stderr).toContain("the Overview is empty; clear it with --clear");
    const secret = await run(["plan", "recap", "EXA-1", "--body", `Token ${"ghp_" + "a".repeat(36)}`, "--json"], AUTHOR);
    expect(JSON.parse(secret.stdout).error.code).toBe("secret_detected");
    expect((await plan()).recap).toMatchObject({ revision: 1 });
  });

  it("is allowed in any plan state, a frozen one included, and never needs a base version or a kind", async () => {
    const { ok, run, strictOn, setPlan, setRecap, plan } = await setup();
    await strictOn();
    await setPlan();
    expect((await setRecap()).exitCode).toBe(0);
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    expect((await setRecap("In review.")).exitCode).toBe(0);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    expect(await plan()).toMatchObject({ version: 1, state: "approved", recap: { revision: 2 } });
    // Approved and frozen: a plain body edit is refused, the Recap is not.
    expect((await run(["plan", "set", "EXA-1", "--body", "# Other\n", "--base-version", "1", "--summary", "x"], AUTHOR)).stderr).toContain("frozen");
    expect((await setRecap("Approved.")).exitCode).toBe(0);
    expect(await plan()).toMatchObject({ version: 1, state: "approved", recap: { body: "Approved.", revision: 3 } });

  });
});

describe("approval message and the missing-Overview advisory", () => {
  it("ends the approval message with the Overview line in a strict project, and not otherwise", async () => {
    const strict = await setup();
    await strict.approved();
    const sent = strict.sentTo(AUTHOR).at(-1)!;
    expect(sent).toContain("EXA-1 · plan v1 approved by");
    expect(sent.endsWith(RECAP_LINE)).toBe(true);
    // The owner's own approval says the same.
    const owner = await setup();
    await owner.strictOn();
    await owner.setPlan();
    await owner.ok(["plan", "submit", "EXA-1", "--reviewer", "owner"], AUTHOR);
    expect(await owner.harness.callRpc("approvePlan", { taskId: owner.taskId, author: OWNER })).toMatchObject({ ok: true });
    expect(owner.sentTo(AUTHOR).at(-1)!.endsWith(RECAP_LINE)).toBe(true);
    const off = await setup();
    await off.setPlan();
    await off.ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await off.ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    expect(off.sentTo(AUTHOR).at(-1)).not.toContain("Overview");
  });

  it("shows the advisory in show and plan show while an approved plan has no Overview, and never refuses anything", async () => {
    const { ok, run, strictOn, setPlan, setRecap, plan, harness, projectId } = await setup();
    await strictOn();
    await setPlan();
    // Not approved yet: nothing is missing.
    expect(await ok(["plan", "show", "EXA-1"])).not.toContain("Overview missing");
    expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).recapWarning).toBeNull();
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    const advisory = "Overview missing: write it with bb work-board plan recap EXA-1";
    expect(await ok(["plan", "show", "EXA-1"])).toContain(advisory);
    expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).recapWarning).toBe(advisory);
    expect(await ok(["show", "EXA-1"])).toContain(`Overview warning\n${advisory}`);
    expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).recapWarning).toBe(advisory);
    expect(await ok(["plan", "recap", "EXA-1"])).toBe(advisory);
    // An advisory only: a defect fix, a submit and everything else go through.
    expect((await run(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nFixed.\n", "--base-version", "1", "--summary", "Fix", "--kind", "defect"], AUTHOR)).exitCode).toBe(0);
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).exitCode).toBe(0);
    expect((await setRecap()).exitCode).toBe(0);
    expect(await ok(["plan", "show", "EXA-1"])).not.toContain("Overview missing");
    expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).recapWarning).toBeNull();
    // With strict planning off there is no Recap state, so no advisory.
    await harness.callRpc("updateProject", { projectId, strictPlanning: "off" });
    expect((await plan()).recap).toBeNull();

  });
});

describe("Waiting on me for the Overview", () => {
  it("holds only for an approved plan with an unread Overview, and carries the reason and the link everywhere", async () => {
    const { ok, strictOn, setPlan, setRecap, plan, counts, acknowledge, harness, taskId, projectId } = await setup();
    await strictOn();
    await setPlan();
    // A Recap before the approval does not make the card wait: there is nothing to read yet.
    await setRecap();
    expect(await plan()).toMatchObject({ approvedVersion: null, recap: { waiting: false } });
    expect(await counts()).toMatchObject({ waitingOnOwner: false, unanswered: 0, recapWaiting: false });
    await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    expect(await plan()).toMatchObject({ recap: { waiting: true, acknowledged: false } });
    expect(await counts()).toMatchObject({ waitingOnOwner: true, unanswered: 1, recapWaiting: true });
    const waiting = (await harness.callRpc("listTasks", { waitingOnOwner: true })) as { tasks: Array<{ id: string }> };
    expect(waiting.tasks.map((task) => task.id)).toEqual([taskId]);
    const link = "/plugins/work-board/work-board/task/EXA-1/plan";
    const listed = JSON.parse(await ok(["list", "--project", "EXA", "--waiting-on-owner", "--json"])).tasks as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ key: "EXA-1", waitingOnOwner: true, recapWaiting: true, waitingReason: "Read the Overview", waitingLink: link });
    const table = await ok(["list", "--project", "EXA", "--waiting-on-owner"]);
    expect(table).toContain("WAITING ON ME");
    expect(table).toContain(`Read the Overview: ${link}`);
    expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).task).toMatchObject({ waitingOnOwner: true, waitingReason: "Read the Overview", waitingLink: link });
    expect(await ok(["show", "EXA-1"])).toContain(`Waiting on you: Read the Overview: ${link}`);
    // Reading it clears the card; a new Recap brings it back.
    expect(await acknowledge(1)).toMatchObject({ ok: true });
    expect(await counts()).toMatchObject({ waitingOnOwner: false, unanswered: 0, recapWaiting: false });
    expect(JSON.parse(await ok(["list", "--project", "EXA", "--waiting-on-owner", "--json"])).tasks).toHaveLength(0);
    expect(JSON.parse(await ok(["list", "--project", "EXA", "--json"])).tasks[0]).toMatchObject({ waitingOnOwner: false, recapWaiting: false });
    expect((await setRecap("You get two tables.")).exitCode).toBe(0);
    expect(await counts()).toMatchObject({ waitingOnOwner: true, unanswered: 1, recapWaiting: true });
    // Plan edits alone do not bring it back.
    await acknowledge(2);
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA typo fixed.\n", "--base-version", "1", "--summary", "Fix", "--kind", "defect"], AUTHOR);
    expect(await counts()).toMatchObject({ waitingOnOwner: false, recapWaiting: false });
    // A cleared Recap leaves nothing to read; strict planning off hides the whole state.
    await ok(["plan", "recap", "EXA-1", "--clear"], AUTHOR);
    expect(await counts()).toMatchObject({ waitingOnOwner: false });
    await setRecap("Again.");
    expect(await counts()).toMatchObject({ recapWaiting: true });
    await harness.callRpc("updateProject", { projectId, strictPlanning: "off" });
    expect(await counts()).toMatchObject({ waitingOnOwner: false, recapWaiting: false });
    expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).task.waitingReason).toBeUndefined();

  });
});

describe("acknowledging the Overview", () => {
  it("is the owner's: it marks the revision read, writes the comment, messages nobody and is durable", async () => {
    const { ok, approved, setRecap, plan, acknowledge, comments, sentTo } = await setup();
    await approved();
    await setRecap();
    expect((await plan()).recap).toMatchObject({ revision: 1, acknowledged: false, acknowledgedAt: null, firstAcknowledgedAt: null });
    const sends = sentTo(AUTHOR).length;
    expect(await acknowledge(1)).toMatchObject({ ok: true });
    expect(comments().at(-1)).toBe("Overview r1 read by Owner");
    expect(sentTo(AUTHOR)).toHaveLength(sends);
    const head = (await plan()).recap!;
    expect(head).toMatchObject({ acknowledged: true, acknowledgedBy: "Owner", acknowledgedAt: expect.any(String), firstAcknowledgedAt: head.acknowledgedAt, waiting: false });
    // A repeat changes nothing and writes no second comment.
    const count = comments().length;
    expect(await acknowledge(1)).toMatchObject({ ok: true });
    expect(comments()).toHaveLength(count);
    // A new revision: changed since he read it; the first acknowledgement time stays.
    await pause();
    await setRecap("You get two tables.");
    expect((await plan()).recap).toMatchObject({ acknowledged: false, acknowledgedAt: head.acknowledgedAt, firstAcknowledgedAt: head.firstAcknowledgedAt, waiting: true });
    await pause();
    await acknowledge(2);
    expect((await plan()).recap).toMatchObject({ acknowledged: true, firstAcknowledgedAt: head.firstAcknowledgedAt });
    await ok(["plan", "recap", "EXA-1", "--clear"], AUTHOR);
    expect((await plan()).recap).toMatchObject({ body: null, acknowledged: false, firstAcknowledgedAt: head.firstAcknowledgedAt });
  });

  it("is refused for an agent through the RPC, the CLI and BB_THREAD_ID, and for a stale revision", async () => {
    const { run, ok, approved, setRecap, plan, acknowledge } = await setup();
    await approved();
    await setRecap();
    const agent = { kind: "agent", threadId: AUTHOR, name: "agent (thr_author)" };
    expect(await acknowledge(1, agent)).toMatchObject({ ok: false, error: { message: expect.stringContaining("only the owner acknowledges the Overview, in the Plan card") } });
    const refused = await run(["plan", "acknowledge-recap", "EXA-1", "--revision", "1", "--json"], AUTHOR);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout).error).toMatchObject({ code: "owner_only", message: "Only the owner can approve the Overview, in the Plan card" });
    // The thread of the session is an agent's even when the CLI context carries none.
    vi.stubEnv("BB_THREAD_ID", AUTHOR);
    try { expect((await run(["plan", "acknowledge-recap", "EXA-1", "--revision", "1"])).exitCode).toBe(1); } finally { vi.unstubAllEnvs(); }
    expect((await plan()).recap!.acknowledged).toBe(false);
    expect(await acknowledge(2)).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    // From a terminal with no thread, the owner's command works.
    delete process.env.BB_THREAD_ID;
    expect(await ok(["plan", "acknowledge-recap", "EXA-1", "--revision", "1"])).toBe("EXA-1 Overview r1 read");
    expect((await plan()).recap!.acknowledged).toBe(true);
  });

  it("follows set r1 → acknowledge → clear r2 → set r3: waiting again, r1 and r2 are stale, r3 can be acknowledged", async () => {
    const { ok, approved, setRecap, plan, acknowledge, counts } = await setup();
    await approved();
    await setRecap();
    expect(await acknowledge(1)).toMatchObject({ ok: true });
    await ok(["plan", "recap", "EXA-1", "--clear"], AUTHOR);
    expect((await plan()).recap).toMatchObject({ body: null, revision: 2, waiting: false });
    // A cleared revision cannot be acknowledged, and neither can an old one.
    expect(await acknowledge(2)).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    await setRecap("You get one table again.");
    expect((await plan()).recap).toMatchObject({ revision: 3, acknowledged: false, waiting: true });
    expect(await counts()).toMatchObject({ waitingOnOwner: true });
    for (const stale of [1, 2]) expect(await acknowledge(stale)).toMatchObject({ ok: false, error: { code: "stale_recap" } });
    expect(await acknowledge(3)).toMatchObject({ ok: true });
    expect((await plan()).recap).toMatchObject({ acknowledged: true, waiting: false });
  });
});

describe("no Overview gate", () => {
  it("submits with no Overview in a strict project, before the first approval and after a scope edit, and keeps the open-decision refusal first", async () => {
    const { run, ok, strictOn, setPlan, plan } = await setup();
    await strictOn();
    await setPlan();
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).exitCode).toBe(0);
    await ok(["plan", "approve", "EXA-1", "--version", "1"], REVIEWER);
    await pause();
    await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nA new part.\n", "--base-version", "1", "--summary", "New part", "--kind", "scope"], AUTHOR);
    expect(await plan()).toMatchObject({ state: "draft", scopeChangedAt: expect.any(String), recap: { body: null } });
    expect((await run(["plan", "submit", "EXA-1"], AUTHOR)).exitCode).toBe(0);
    // An open owner decision still refuses first.
    const other = await setup();
    await other.strictOn();
    await other.setPlan();
    expect((await other.run(["question", "add", "EXA-1", "--prompt", "Which table?", "--option", "A", "--option", "B"], AUTHOR)).exitCode).toBe(0);
    expect((await other.run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).stderr).toContain("open owner decision");

  });

  it("keeps a project with strict planning off as it was", async () => {
    const { run, ok, setPlan, plan } = await setup();
    await setPlan();
    expect(await ok(["plan", "show", "EXA-1"])).not.toContain("Overview");
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], AUTHOR)).exitCode).toBe(0);
    expect((await plan()).recap).toBeNull();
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
    const frozen = "EXA-1 plan is frozen since the approval of v1. Declare the change: --kind defect (a fix inside the approved scope; it goes back to review as the diff from v1) or --kind scope (a new or changed part; it gets a full review and an updated Overview).";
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
    expect(shown).toMatchObject({ approvedVersion: 3, firstApprovedVersion: 1, approvedAt: (await plan()).approvedAt, scopeChangedAt: null, recap: { body: null, waiting: false } });
    await ok(["plan", "set", "EXA-1", "--body", "# Later\n", "--base-version", "3", "--summary", "Later", "--kind", "defect"], AUTHOR);
    expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--approved", "--json"])).requested.version).toBe(3);
  });

  it("changes nothing for a project with strict planning off", async () => {
    const { ok, run, plan } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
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
    expect(saved.stdout).toContain("Scope change of approved v1 saved. It needs a full review: bb work-board plan submit EXA-1 [--reviewer <thread>]; after the approval, update the Overview for the owner. The project manager thr_manager was told.");
    expect(await plan()).toMatchObject({ version: 2, state: "draft", approvedVersion: 1, scopeChangedAt: expect.any(String) });
    const log = comments();
    expect(log.some((body) => body.includes("scope change of approved v1") && body.includes("state approved → draft"))).toBe(true);
    expect(log.at(-1)).toBe(`Scope change saved on approved plan v1 by ${AUTHOR}: Add the report (section, Risks). Manager: ${MANAGER} · told`);
    expect(sentTo(MANAGER)).toHaveLength(1);
    expect(sentTo(MANAGER)[0]).toContain("a scope change of the approved plan v1 was saved");
    expect(sentTo(MANAGER)[0]).toContain("the review is a full one, and the Overview is updated after the approval");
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

  it("goes to review as a full review without any Overview, and the approval clears scopeChangedAt so the next defect fix gets the defect line", async () => {
    const { ok, approved, plan, setRecap, sentTo } = await setup();
    await approved();
    await setRecap();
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

  it("asks the lead after the re-approval to update the Overview for the new part, and a changed Overview is waiting on the owner again", async () => {
    const { ok, approved, setRecap, acknowledge, counts, sentTo } = await setup();
    await approved();
    await setRecap();
    await acknowledge(1);
    await ok(scope(), AUTHOR);
    // The old Recap stays read until the lead sets a new one.
    expect(await counts()).toMatchObject({ waitingOnOwner: false });
    await ok(["plan", "submit", "EXA-1"], AUTHOR);
    await ok(["plan", "approve", "EXA-1", "--version", "2"], REVIEWER);
    const asked = sentTo(AUTHOR).at(-1)!;
    expect(asked).toContain("The scope changed since the last approval: update the Overview for the new part.");
    expect(asked.endsWith(RECAP_LINE)).toBe(true);
    await setRecap("You get one table and a report.");
    expect(await counts()).toMatchObject({ waitingOnOwner: true, recapWaiting: true });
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
