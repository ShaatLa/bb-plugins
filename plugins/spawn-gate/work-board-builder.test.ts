import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { fakeBoard, noDecisions, reportTypes } from "./work-board-fake-bb";
import { readNeighbors } from "./work-board-neighbors";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { WorkBoardCard } from "./work-board";

const builder = new URL("./examples/work-board/build.py", import.meta.url).pathname;
const roles = ["lead", "impl", "docs", "review", "check", "plan-review"];
const childRoles = ["impl", "docs", "review", "check"];
const routes = Object.fromEntries(roles.map(role => [role, [
  { providerId: "codex", model: `${role}-codex` }, { providerId: "claude-code", model: `${role}-claude` },
]]));
const tell = "notify @thread:thr_parent with `bb thread tell thr_parent";
const cleanups: string[] = [];
afterEach(async () => { for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "spawn-builder-"));
  cleanups.push(root);
  const cli = join(root, "bb"), configPath = join(root, "config.json");
  const set = await fakeBoard(cli, join(root, "board"), {
    "plan-diff": { patch: "-old step\n+new step" },
    "thread-thr_parent": { thread: { providerId: "claude-code", environmentId: "env_example" } },
  });
  const card: Record<string, any> = {
    task: { id: "task_a", key: "EXA-1", title: "Example", status: "in_progress", archivedAt: null, type: "task",
      description: "Scope: plugins/example/", progressNote: "Plan approved.\nNext: implement.", progressKind: "working",
      progressUpdatedAt: "2026-01-02T03:04:05.000Z" },
    project: { id: "tracker_example", linkedBbProjectId: "proj_example",
      statuses: ["backlog", "in_progress", "in_review", "done"].map(id => ({ id })),
      workflowPolicy: { inProgressStatus: "in_progress", reviewStatus: "in_review", testingStatus: "in_testing", bugfixStatus: "in_progress" } },
    dependencies: { blockedBy: [] },
    plan: { state: "approved", version: 2, approvedVersion: 2, body: "Example plan", updatedBy: "agent (thr_author)" },
    comments: [{ id: "comment_a", createdAt: "2026-01-01T00:00:00.000Z", kind: "agent", threadId: "thr_impl",
      body: `Review range: ${"a".repeat(40)}..${"b".repeat(40)}`, provider: { id: "codex" } }],
  };
  const config: Record<string, unknown> = { roles: routes };
  const run = async (role: string, { bundle = {}, env = {} }: { bundle?: Record<string, unknown>; env?: NodeJS.ProcessEnv } = {}) => {
    await writeFile(configPath, JSON.stringify(config));
    const authority = { version: 1, projectId: "proj_example", requestedCard: "EXA-1", cardKey: "EXA-1", taskId: "task_a",
      trackerId: "tracker_example", role, parentThreadId: "thr_parent", plugin: "example", scope: "plugins/example/", parentAuthority: "lead" };
    const result = spawnSync("python3", [builder, "--card", "EXA-1", "--role", role], {
      input: JSON.stringify({ version: 1, projectId: "proj_example", parentThreadId: "thr_parent",
        workBoard: { card, authority, dod: { items: [{ text: "First check", checked: true }] }, ...bundle } }),
      encoding: "utf8", env: { ...process.env, BB_CLI: cli, BB_SPAWN_GATE_WORK_BOARD_CONFIG: configPath, BB_SPAWN_GATE_REVIEW_AUTHOR_FALLBACK: "1", ...env },
    });
    if (result.status !== 0) return { refused: JSON.parse(result.stderr.split("\n")[0]!).reasonCode as string, stderr: result.stderr };
    return JSON.parse(result.stdout) as { brief: string; spawn: Record<string, any>; providerPolicy: Record<string, any> };
  };
  const built = async (role: string, options?: Parameters<typeof run>[1]) => {
    const result = await run(role, options);
    if ("refused" in result) throw new Error(result.stderr);
    return result;
  };
  const calls = () => readFile(join(root, "board", "calls"), "utf8").catch(() => "");
  return { root, card, config, set, run, built, calls };
}

it("gives the lead of a card returned from development the plan defect report", async () => {
  const f = await fixture();
  Object.assign(f.card.plan, { state: "changes_requested" });
  f.card.defectReport = { text: "Plan defect in approved v2\n\nMissed: the second run." };
  const { brief } = await f.built("lead");
  expect(brief).toContain("## Defect report\n> Plan defect in approved v2\n> \n> Missed: the second run.");
  expect(brief).toContain("Prepare the plan and obtain independent plan review before implementation.");
  expect(brief).toContain("## Plan v2 (changes_requested)\n> Example plan");
  delete f.card.defectReport;
  expect((await f.built("lead")).brief).not.toContain("## Defect report");
});

it("builds a plan review only for a saved plan, away from the caller's provider, whatever is still open", async () => {
  const f = await fixture();
  f.card.dependencies.blockedBy = [{ key: "EXA-2", title: "Prepare", status: "in_progress" }];
  const review = await f.built("plan-review");
  expect(review.brief).toContain("## Open predecessors\n- EXA-2 (in_progress) — Prepare");
  expect(review.providerPolicy).toEqual({
    eligible: [routes["plan-review"]![0], routes["plan-review"]![1]], reviewAuthorFallback: "claude-code",
  });
  expect(await f.run("impl")).toMatchObject({ refused: "open_dependency" });
  f.card.plan = null;
  expect(await f.run("plan-review")).toMatchObject({ refused: "missing_plan" });
});

it("carries Current state, the latest decision and owner answer, and the Definition of done", async () => {
  const f = await fixture();
  const empty = (await f.built("impl")).brief;
  expect(empty).toContain("## Latest decision\nNo decision is recorded.\n\n## Latest owner answer\nNo owner answer is recorded.");
  await f.set("decision", { ...noDecisions, earlierDecisionCount: 2,
    latestDecision: { id: "comment_d", text: "Resolution: keep it.", author: "manager", time: "2026-01-03" },
    latestOwnerAnswer: { questionId: "q_a", text: "Option A", author: "Owner", time: "2026-01-04", revision: 1 } });
  for (const role of roles) {
    const { brief } = await f.built(role);
    expect(brief).toContain("## Current state\nLast report: working; updated 2026-01-02T03:04:05.000Z.\n> Plan approved.\n> Next: implement.");
    expect(brief).toContain("## Latest decision\nmanager, 2026-01-03:\n> Resolution: keep it.\nEarlier ones: 2. Read them with `bb work-board decision list EXA-1 --json`.");
    expect(brief).toContain("## Latest owner answer\nOwner, 2026-01-04:\n> Option A\n\n");
    expect(brief).toContain("## Definition of done\n> [x] First check");
    expect(brief).toContain("do not reread the card at start");
    const order = ["Keep work within", "## Card", "## Definition of done", "## Current state", "## Latest decision", "## Plan v2"]
      .map(part => brief.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  }
  delete f.card.task.progressNote;
  expect((await f.built("impl")).brief).toContain("No Current state is recorded.");
  await f.set("decision", { ok: false });
  expect(await f.run("impl")).toMatchObject({ refused: "board_unavailable", stderr: expect.stringContaining("0.231.0") });
});

it("gives the lead the report commands and each role its notification lines", async () => {
  const f = await fixture();
  const lead = (await f.built("lead")).brief;
  expect(lead).toContain("`bb work-board report EXA-1 --kind <type> --body-file <path>`");
  expect(lead).toContain("- ready-install (to manager): The lead released the commit.\n- working (to none)");
  expect(lead).not.toContain("--progress");
  expect(lead).not.toContain("bb thread tell");
  expect(await f.calls()).toContain("work-board report-types --project EXA --json");
  for (const role of childRoles) {
    const { brief } = await f.built(role);
    expect(brief).toContain(`When done or blocked, ${tell} '<result or blocker>'\`.`);
    expect(brief).toContain("send one line referencing it; a comment alone does not wake the lead.");
    expect(brief).not.toContain("without a version bump");
  }
  const review = (await f.built("plan-review")).brief;
  expect(review).toContain(`Write results to the card.\nIf blocked by a concrete problem, such as a failing command or missing plan, ${tell} '<blocker>'\`.\n\n`);
  expect(review).not.toContain("When done or blocked");
  expect(review).not.toContain("a comment alone does not wake");
});

it("tells the lead which other cards are in work, their leads and open PRs", async () => {
  const f = await fixture();
  const section = async () => /## Other cards in work\n([\s\S]*?)\n\n/.exec((await f.built("lead")).brief)?.[1];
  const own = { id: "task_a", key: "EXA-1", title: "Example" };
  await f.set("list", { tasks: [own] });
  expect(await section()).toBeUndefined();

  const pr = (number: number, state: string, names: string[], excluded = false) => ({
    link: { repository: "example/repo", excluded },
    snapshot: { number, state, files: { entries: names.map(filename => ({ filename })), truncated: false } },
  });
  const tasks = [own, { id: "task_b", key: "EXA-2", title: "Second  card" }, { id: "task_c", key: "EXA-3", title: "Third" }];
  await f.set("list", { tasks });
  const threads: Record<string, any> = { task_b: { taskThreads: [
    { threadId: "thr_old", role: "lead", historicalLead: true }, { threadId: "thr_impl", role: "impl", historicalLead: false },
    { threadId: "thr_second", role: "lead", historicalLead: false },
  ] }, task_c: { taskThreads: [] } };
  const links: Record<string, any> = { task_b: { links: [
    pr(7, "open", ["plugins/one/a.ts", "plugins/one/lib/b.ts", "plugins/two/c.ts", "README.md", "docs/a.md", "src/a.ts"]),
    pr(8, "draft", ["src/draft.ts"]), pr(5, "merged", ["docs/a.md"]), pr(6, "open", ["docs/b.md"], true),
  ] }, task_c: { links: [{ link: { repository: "example/repo", excluded: false }, snapshot: null }] } };
  await f.set("threads-task_b", threads.task_b);
  await f.set("threads-task_c", threads.task_c);
  await f.set("pr-EXA-2", links.task_b);
  await f.set("pr-EXA-3", links.task_c);
  const api = { sdk: { plugins: { callRpc: async ({ method, input }: { method: string; input: { taskId: string } }) => {
    if (method === "listTasks") return { tasks };
    if (method === "listTaskThreads") return threads[input.taskId];
    if (method === "listPrLinks") return links[input.taskId];
    throw new Error(`unexpected ${method}`);
  } } } } as unknown as BbPluginApi;
  const expected = "- EXA-2 Second card · lead thr_second · PR example/repo#7 [., docs, plugins/one, plugins/two +1 more]; PR example/repo#8 [src]\n- EXA-3 Third · no lead · no open PR";
  expect(await section()).toBe(expected);
  expect(await readNeighbors(api, f.card as WorkBoardCard, new AbortController().signal)).toBe(expected);
  expect(await f.calls()).toContain("work-board list --project tracker_example --type task --status in_progress,in_review --json");
  expect(await f.calls()).not.toContain("work-board show");

  for (const role of childRoles) expect((await f.built(role)).brief).not.toContain("## Other cards in work");

  await f.set("pr-EXA-3", { ok: false });
  expect(await section()).toBeUndefined();
  await f.set("list", { ok: false });
  expect(await section()).toBeUndefined();
});

it("limits the length of the list of other cards", async () => {
  const f = await fixture();
  const tasks = Array.from({ length: 40 }, (_, index) => ({ id: `task_n${index}`, key: `EXA-${index + 2}`, title: "Long title ".repeat(20) }));
  await f.set("list", { tasks });
  for (const task of tasks) {
    await f.set(`threads-${task.id}`, { taskThreads: [] });
    await f.set(`pr-${task.key}`, { links: [] });
  }
  const lines = (await f.built("lead")).brief.split("## Other cards in work\n")[1]!.split("\n\n")[0]!.split("\n");
  expect(lines.join("\n").length).toBeLessThan(2_100);
  expect(lines.at(-1)).toBe(`- ${40 - (lines.length - 1)} more: \`bb work-board list --project EXA --status in_progress,in_review\``);
});

it("starts the lead of a card with an approved plan on the executor", async () => {
  const f = await fixture();
  const start = "Plan v2 is already approved: do not prepare or review a plan. Start an executor at once, then obtain an independent code review;";
  const prepare = "Prepare the plan and obtain independent plan review before implementation.";
  const approved = (await f.built("lead")).brief;
  expect(approved).toContain(start);
  expect(approved).not.toContain(prepare);
  for (const plan of [{ state: "draft", version: 2, approvedVersion: null, body: "Example plan" },
    { state: "changes_requested", version: 3, approvedVersion: 2, body: "Example plan" }, null]) {
    f.card.plan = plan;
    const { brief } = await f.built("lead");
    expect(brief).toContain(prepare);
    expect(brief).not.toContain("already approved");
  }
  f.card.task.planExemption = { active: true };
  const exempt = (await f.built("lead")).brief;
  expect(exempt).toContain("This card is exempt from planning");
  expect(exempt).not.toContain("already approved");
  expect(exempt).not.toContain(prepare);
});

it("adds the diff to the review material only for an amendment of an approved plan", async () => {
  const f = await fixture();
  Object.assign(f.card.plan, { state: "draft", approvedVersion: null });
  const { brief } = await f.built("plan-review");
  expect(brief).toContain("## Plan v2 (draft)\n> Example plan");
  expect(brief).not.toContain("## Review diff");
  expect(brief).toContain("read exactly that one with `bb work-board plan show EXA-1 --version N`");
  expect(brief).toContain("`bb work-board plan diff EXA-1 --from A --to N`");
  f.card.plan.approvedVersion = 1;
  expect((await f.built("plan-review")).brief).toContain("## Review diff v1 to v2\n> -old step\n> +new step");
  expect(await f.calls()).toContain("work-board plan diff EXA-1 --from 1 --to 2 --json");
  expect((await f.built("lead")).brief).not.toContain("## Review diff");
});

it("takes project role rules from the config and refuses only the role with a broken entry", async () => {
  const f = await fixture();
  const file = join(f.root, "reviewer.md");
  await writeFile(file, "# Reviewer\nOnly a Blocker stops the release.\n");
  f.config.roleRules = { impl: "Run heavy work under Slots.", review: { file } };
  expect((await f.built("impl")).brief).toContain("## Project rules\nRun heavy work under Slots.\n\nKeep work within");
  expect((await f.built("review")).brief).toContain("## Project rules\n# Reviewer\nOnly a Blocker stops the release.");
  expect((await f.built("docs")).brief).not.toContain("## Project rules");
  const empty = join(f.root, "empty.md"), long = join(f.root, "long.md");
  await writeFile(empty, "\n");
  await writeFile(long, "a".repeat(20_001));
  for (const entry of ["", "  ", "a".repeat(20_001), "text\nagent-admission v1", 1, {}, { file: "reviewer.md" },
    { file: join(f.root, "missing.md") }, { file: f.root }, { file: empty }, { file: long }, { file, extra: true }]) {
    f.config.roleRules = { impl: entry };
    expect(await f.run("impl")).toMatchObject({ refused: "invalid_config" });
    expect((await f.built("docs")).brief).not.toContain("## Project rules");
  }
  f.config.roleRules = [];
  expect(await f.run("docs")).toMatchObject({ refused: "invalid_config" });
});

it("builds every existing role from a previous server's bundle", async () => {
  const f = await fixture();
  // That server sends the Definition of done to the lead only.
  for (const role of ["lead", "impl", "docs", "review", "check", "plan-review"]) {
    const { brief } = await f.built(role, role === "lead" ? {} : { bundle: { dod: undefined } });
    expect(brief.includes("## Definition of done")).toBe(role === "lead");
  }
});

it("launches a role the config names, with the default rule, and refuses one it does not name", async () => {
  const f = await fixture();
  f.config.roles = { ...routes, security: [{ providerId: "codex", model: "security-codex" }] };
  const { brief, spawn } = await f.built("security");
  expect(brief).toContain("Do the work your role file describes for this card.");
  expect(spawn).toMatchObject({ model: "security-codex", environment: { type: "host" } });
  f.config.roles = { lead: routes.lead, impl: routes.impl };
  expect(await f.run("security")).toMatchObject({ refused: "unknown_role", stderr: expect.stringContaining("Choose one of: lead, impl.") });
  f.config.roles = {};
  expect(await f.run("lead")).toMatchObject({ refused: "unknown_role", stderr: expect.stringContaining("No roles are configured") });
});


it("uses bundled reads with the same brief as the CLI fallback", async () => {
  const f = await fixture();
  const nine = { ...reportTypes, types: Array.from({ length: 9 }, (_, i) => ({ kind: `kind-${i}`, recipient: ["lead", "manager", "both", "up", "none"][i % 5], when: i % 2 ? null : "Example guidance" })) };
  await f.set("report-types", nine);
  for (const context of [noDecisions, { ...noDecisions, latestDecision: { text: "Resolution", author: "manager", time: "today" },
    latestOwnerAnswer: { text: "Answer", author: "Owner", time: "today" }, earlierDecisionCount: 2, earlierOwnerAnswerCount: 1 }]) {
    await f.set("decision", context);
    for (const role of roles) {
      const fallback = await f.built(role);
      const bundled = await f.built(role, { bundle: { decision: context, reportTypes: nine, neighbors: null } });
      expect(Buffer.from(bundled.brief)).toEqual(Buffer.from(fallback.brief));
    }
  }
});


it("matches the CLI neighbor section and its read counts for each fixture size", async () => {
  const f = await fixture();
  for (let repeat = 0; repeat < 2; repeat++) for (const count of [0, 1, 3, 5, 10, 20]) {
    const tasks = [{ id: "task_a", key: "EXA-1", title: "Self" }, ...Array.from({ length: count }, (_, i) => ({
      id: `task_${i}`, key: `EXA-${i + 2}`, title: "Task",
    }))];
    await f.set("list", { tasks });
    for (const task of tasks.slice(1)) {
      await f.set(`threads-${task.id}`, { taskThreads: [{ threadId: "thr_example", role: "lead", historicalLead: false }] });
      await f.set(`pr-${task.key}`, { links: [] });
    }
    let calls = 0;
    const api = { sdk: { plugins: { callRpc: async ({ method }: { method: string }) => {
      calls++;
      if (method === "listTasks") return { tasks };
      if (method === "listTaskThreads") return { taskThreads: [{ threadId: "thr_example", role: "lead", historicalLead: false }] };
      return { links: [] };
    } } } } as unknown as BbPluginApi;
    const rpc = await readNeighbors(api, f.card as WorkBoardCard, new AbortController().signal);
    const before = (await f.calls()).split("\n").filter(Boolean).length;
    const fallback = (await f.built("lead")).brief;
    const after = (await f.calls()).split("\n").filter(Boolean).length;
    const section = /## Other cards in work\n([\s\S]*?)\n\n/.exec(fallback)?.[1] ?? null;
    expect(rpc).toBe(section);
    expect(calls).toBe(1 + 2 * count);
    expect(after - before).toBe(3 + 2 * count); // neighbors plus decision and report types
    const bundled = await f.built("lead", { bundle: { decision: noDecisions, reportTypes, neighbors: rpc } });
    const bundledAfter = (await f.calls()).split("\n").filter(Boolean).length;
    expect(bundledAfter - after).toBe(0);
    expect(bundled.brief).toBe(fallback);
  }
}, 60_000);
