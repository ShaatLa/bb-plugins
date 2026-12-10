import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildFromCard, missingSections, parseTemplate, renderBrief, type CardContext } from "./card";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const rules = {
  version: 1, title: "{card} {role} · {Tier} {effort}: {task}", roleFile: "docs/roles/{role}.md",
  roles: {
    "*": { aboveTiers: ["high"] }, lead: { aboveTiers: [] },
    reader: { worktree: true, tiers: ["mid:medium", "high:high"], requiredSections: ["**Done when:**"] },
  },
  providers: { "local-models": { roles: ["executor"], permissionMode: "full" } },
  taskRoles: [{ pattern: "\\breview\\b.*\\bPR\\s*#?\\d+", role: "reader" }],
  quotaLimits: { codex: 95 },
};
const body = [
  "marker v2 card={card} role={role} tier={tier} effort={effort} parent={parent}",
  "Read your role: {roleFile}",
  "## Tier\n{tier} is {tierLevel} for a {role}: {reason}",
  "## Dependencies\n{dependencies}",
  "## Boundary\n{boundary}",
  "## Task\n{task}",
  "Process files: {processRoot}/docs. Literal {{braces}}.",
].join("\n\n");
const template = (front: unknown = rules, text = body) => `---\n${JSON.stringify(front, null, 2)}\n---\n${text}\n`;
const card = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  task: { key: "EXA-1", description: "**Done when:** it works" }, project: { linkedBbProjectId: "proj_example" },
  dependencies: { blockedBy: [{ key: "EXA-0", status: "in_progress" }, { key: "EXA-2", status: "done" }] }, ...overrides,
});
const context = (args: string[], overrides: Partial<CardContext> = {}): CardContext => ({
  args, projectId: "proj_example", parentThreadId: "thr_parent", templateFile: ".bb/brief.md", processRoot: "/srv/process",
  tiers: { low: "codex/low-current", mid: "codex/mid-current", high: "claude-code/high-current", local: "local-models/host-example/model:q4" },
  readTemplate: async () => template(), processFileExists: async path => path === "docs/roles/reader.md", showCard: async () => card(),
  ...overrides,
});
const base = ["--card", "EXA-1", "--role", "reader", "--tier", "mid", "--effort", "medium", "--task", "Read the change"];
const refusal = async (promise: Promise<unknown>, reasonCode: string, message: string) =>
  expect(promise).rejects.toMatchObject({ reasonCode, message: expect.stringContaining(message) });

it("renders the template in one pass and drops blocks with empty optional placeholders", async () => {
  const { build, quotaLimit } = await buildFromCard(context([...base, "--boundary", "Only {card} here."]));
  expect(quotaLimit).toBe(95);
  expect(build.brief).toBe([
    "marker v2 card=EXA-1 role=reader tier=mid effort=medium parent=thr_parent",
    "Read your role: /srv/process/docs/roles/reader.md",
    "## Dependencies\n- EXA-0: in_progress (not done: this work waits on it)\n- EXA-2: done",
    "## Boundary\nOnly {card} here.",
    "## Task\nRead the change",
    "Process files: /srv/process/docs. Literal {braces}.",
  ].join("\n\n") + "\n");
  expect(build.spawn).toEqual({
    parentThreadId: "thr_parent", tier: "mid", reasoningLevel: "medium", parentNotifications: "stuck", title: "EXA-1 reader · Mid medium: Read the change",
    environment: { type: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } },
  });
  expect(build.providerPolicy).toEqual({ eligible: [{ providerId: "codex", tier: "mid" }] });
  expect(build.brief).not.toContain("mid-current");
});

it("renders only the chosen role's grants with one expansion of fixed fields", async () => {
  const grant = "Review {card} as {role} under {parent}. Read [the role]({roleFile}) and {processRoot}/guide. Literal {{task}}.";
  const front = { ...rules, roles: { ...rules.roles, reader: { ...rules.roles.reader, grants: grant }, lead: { grants: "Lead-only grant" } } };
  const options = { processRoot: "/srv/{card}", readTemplate: async () => template(front, "{task}\n\n## Grants\n{roleGrants}") };
  const expected = "Read the change\n\n## Grants\nReview EXA-1 as reader under thr_parent. Read [the role](/srv/{card}/docs/roles/reader.md) and /srv/{card}/guide. Literal {task}.\n";
  const reader = await buildFromCard(context(base, options));
  expect(reader.build.brief).toBe(expected);
  expect(reader.missingRoleGrants).toBeUndefined();
  const alternate = await buildFromCard(context(base, { ...options, tiers: { mid: "claude-code/example-model" } }));
  expect(alternate.build.brief).toBe(expected);
  const lead = await buildFromCard(context(["--card", "EXA-1", "--role", "lead", "--tier", "mid", "--effort", "medium", "--task", "Lead it"], options));
  expect(lead.build.brief).toBe("Lead it\n\n## Grants\nLead-only grant\n");
});

it.each(["task", "consumers", "boundary", "reason", "dependencies", "tier", "roleGrants", "cardd"])(
  "refuses an unescaped disallowed grant placeholder %s",
  name => {
    expect(() => parseTemplate(template({ ...rules, roles: { reader: { grants: `Do {${name}}` } } }), "t.md"))
      .toThrow(expect.objectContaining({ reasonCode: "invalid_template", message: expect.stringContaining(`t.md: roles.reader.grants: unknown placeholder {${name}}`) }));
  },
);

it("validates the grant type, length, exact role and body-only placeholder", () => {
  for (const [front, field] of [
    [{ ...rules, roles: { reader: { grants: 42 } } }, "roles.reader.grants"],
    [{ ...rules, roles: { reader: { grants: "x".repeat(2001) } } }, "roles.reader.grants"],
    [{ ...rules, roles: { "*": { grants: "" } } }, "roles.*.grants"],
    [{ ...rules, title: "{roleGrants}" }, "brief body"],
  ] as const) {
    expect(() => parseTemplate(template(front), "t.md"))
      .toThrow(expect.objectContaining({ reasonCode: "invalid_template", message: expect.stringContaining(field) }));
  }
  expect(() => parseTemplate(template({ ...rules, roles: { reader: { grants: "x".repeat(2000) } } }), "t.md")).not.toThrow();
});

it("applies role, provider, environment and task rules", async () => {
  const lead = ["--card", "EXA-1", "--role", "lead", "--effort", "high", "--task", "Lead it"];
  const reasoned = await buildFromCard(context(["--card", "EXA-1", "--role", "scout", "--tier", "high", "--effort", "high", "--task", "Scout\nmore", "--reason", "Hard case"]));
  expect(reasoned.build.brief).toContain("## Tier\nhigh is above for a scout: Hard case");
  expect(reasoned.build.spawn.title).toBe("EXA-1 scout · High high: Scout");
  expect((await buildFromCard(context([...lead, "--tier", "high"]))).build.brief).not.toContain("## Tier");
  const local = await buildFromCard(context(["--card", "EXA-1", "--role", "executor", "--tier", "local", "--effort", "low", "--task", "Run", "--environment", "env_lead"]));
  expect(local.build.spawn).toMatchObject({ permissionMode: "full", environment: { type: "reuse", environmentId: "env_lead" } });
  const branch = await buildFromCard(context([...lead, "--tier", "mid", "--new-environment", "worktree", "--base-branch", "release"]));
  expect(branch.build.spawn).toMatchObject({ environment: { type: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "release" } } } });

  await refusal(buildFromCard(context([...base.slice(0, 4), "--model", "mid-current", ...base.slice(6)])), "invalid_arguments", "Pass --tier <tier> instead of --model");
  await refusal(buildFromCard(context([...base, "--provider", "codex"])), "invalid_arguments", "Omit --provider");
  await refusal(buildFromCard(context(base.slice(2))), "invalid_arguments", "Pass --card KEY");
  await refusal(buildFromCard(context([...base, "--card", "EXA-2"])), "invalid_arguments", "Pass --card KEY");
  await refusal(buildFromCard(context([...base, "--extra", "x"])), "invalid_arguments", "Pass --card KEY");
  await refusal(buildFromCard(context(["--card", "EXA-1", "--role", "Two words", "--tier", "mid", "--effort", "medium", "--task", "x"])), "invalid_arguments", "Pass --card KEY");
  await refusal(buildFromCard(context([...base.slice(0, 4), "--tier", "luna", ...base.slice(6)])), "unknown_tier", 'Unknown model tier "luna"');
  await refusal(buildFromCard(context([...base.slice(0, 6), "--effort", "high", ...base.slice(8)])), "tier_not_allowed", "A reader may start only: mid medium, high high.");
  await refusal(buildFromCard(context(["--card", "EXA-1", "--role", "scout", "--tier", "high", "--effort", "high", "--task", "x"])), "reason_required", "high is above the default tier for a scout.");
  await refusal(buildFromCard(context([...lead, "--tier", "local"])), "provider_not_allowed", "local runs on local-models, which starts only: executor.");
  await refusal(buildFromCard(context(["--card", "EXA-1", "--role", "executor", "--tier", "local", "--effort", "low", "--task", "x", "--permission-mode", "auto"])), "invalid_permission_mode", "local-models runs only in full permission mode.");
  await refusal(buildFromCard(context([...base, "--environment", "env_lead"])), "role_needs_worktree", "A reader needs its own managed worktree.");
  await refusal(buildFromCard(context([...lead, "--tier", "mid", "--environment", "env_lead", "--new-environment", "worktree"])), "invalid_environment", "Pass either");
  await refusal(buildFromCard(context([...lead, "--tier", "mid", "--base-branch", "release"])), "invalid_environment", "--base-branch needs");
  await refusal(buildFromCard(context(["--card", "EXA-1", "--role", "lead", "--tier", "mid", "--effort", "high", "--task", "Please review PR #7"])), "role_required", "This task needs --role reader.");
});

it("ignores Object.prototype names for roles and providers", async () => {
  const odd = await buildFromCard(context(["--card", "EXA-1", "--role", "constructor", "--tier", "odd", "--effort", "low", "--task", "x"], {
    tiers: { odd: "constructor/model-example" },
  }));
  expect(odd.quotaLimit).toBeUndefined();
  expect(odd.build.spawn).not.toHaveProperty("permissionMode");
});

it("reads an absolute brief file of at most 100 KB as UTF-8", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spawn-card-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const file = (name: string, content: string | Buffer) => writeFile(join(directory, name), content).then(() => join(directory, name));
  const brief = await file("brief.md", "Task from a file.");
  expect((await buildFromCard(context([...base, "--brief-file", brief]))).build.brief).toContain("## Task\nTask from a file.");
  await refusal(buildFromCard(context([...base, "--brief-file", "brief.md"])), "invalid_brief_path", "--brief-file must be an absolute path");
  await refusal(buildFromCard(context([...base, "--brief-file", join(directory, "missing.md")])), "unreadable_brief", "ENOENT");
  await refusal(buildFromCard(context([...base, "--brief-file", await file("large.md", "x".repeat(102_401))])), "unreadable_brief", "larger than 100 KB");
  await refusal(buildFromCard(context([...base, "--brief-file", await file("binary.md", Buffer.from([0xff, 0xfe]))])), "unreadable_brief", "not UTF-8");
  await refusal(buildFromCard(context([...base, "--brief-file", directory])), "unreadable_brief", "not a regular file");
});

it("refuses bad templates and cards before minting", async () => {
  const templated = (text: string) => buildFromCard(context(base, { readTemplate: async () => text }));
  await refusal(templated("no front matter"), "invalid_template", ".bb/brief.md: start with a --- line");
  await refusal(templated("---\n{nope\n---\nBody"), "invalid_template", "the front matter is not JSON");
  await refusal(templated(template({ ...rules, extra: true })), "invalid_template", "extra");
  await refusal(templated(template({ ...rules, version: 2 })), "invalid_template", "version");
  await refusal(templated(template({ ...rules, taskRoles: [{ pattern: "(", role: "reader" }] })), "invalid_template", "valid JavaScript regular expression");
  await refusal(templated(template(rules, "Hello {name}")), "invalid_template", "unknown placeholder {name} in the template");
  await refusal(templated(template({ ...rules, title: "{titel}" })), "invalid_template", "unknown placeholder {titel} in the title");
  await refusal(templated(template(rules, "Key {card_id}")), "invalid_template", "unknown placeholder {card_id}");
  await refusal(templated(template(rules, "Tier {tier2}")), "invalid_template", "unknown placeholder {tier2}");
  await refusal(templated(template(rules, "Name {card-key}")), "invalid_template", "unknown placeholder {card-key}");
  await refusal(templated(template(rules, " ")), "invalid_template", "is empty");
  await refusal(buildFromCard(context(base, { readTemplate: async () => { throw new Error("Publish templateFile"); } })), "invalid_template", ".bb/brief.md: Publish templateFile");
  const shown = (stdout: string) => buildFromCard(context(base, { showCard: async () => stdout }));
  await refusal(shown('{"ok":false,"error":{"code":"task_not_found"}}'), "card_not_found", "EXA-1 is not a Work Board card.");
  await refusal(shown('{"ok":false,"error":{"code":"unknown_command"}}'), "board_unavailable", "Work Board did not answer.");
  await expect(shown("")).rejects.toMatchObject({ reasonCode: "board_unavailable", retryable: true });
  await refusal(shown(card({ project: { linkedBbProjectId: "proj_other" } })), "wrong_project", "not linked to this bb project");
  await refusal(shown(card({ task: { key: "EXA-1", description: "**Done when:**" } })), "missing_sections", "EXA-1 lacks sections a reader needs: **Done when:**.");
});

it("matches required sections by exact headings or labels with content", () => {
  const missing = (description: string, headings = ["## Done", "**Done when:**"]) => missingSections(description, headings);
  expect(missing("## Done\nShip it.\n**Done when:** it works")).toEqual([]);
  expect(missing("## Done\n\n  Ship it.\n**Done when:**\nIt works.")).toEqual([]);
  expect(missing("## Done later\nShip it.\n**Done when:**later\n**Done whenever:** now")).toEqual(["## Done", "**Done when:**"]);
  expect(missing("## Done\n## Next\nText\n**Done when:**\n## Section\nx")).toEqual(["## Done", "**Done when:**"]);
  expect(missing("**Done when:**\n**Other:** x", ["**Done when:**"])).toEqual([]);
  expect(missing("## Done\n\n\n**Done when:**  \n\n")).toEqual(["## Done", "**Done when:**"]);
  expect(missing("Text ## Done\nmore **Done when:** x")).toEqual(["## Done", "**Done when:**"]);
  expect(missing("**Done when:**\n**Done when:** filled")).toEqual(["## Done"]);
  expect(missing("Anything", [])).toEqual([]);
});

it("parses front matter and keeps literal braces", async () => {
  expect(parseTemplate(await readFile(join(__dirname, "examples/card/brief.md"), "utf8"), "brief.md").rules.roles?.reviewer?.worktree).toBe(true);
  expect(parseTemplate(template(rules, "A {{b}}"), "t.md").body).toBe("A {{b}}\n");
  expect(renderBrief("One {consumers}\n\nTwo {{x}}\n\n{reason}", { consumers: "", reason: "" })).toBe("Two {x}\n");
  expect(parseTemplate(template(rules, 'JSON { "a": 1 } and {1}'), "t.md").body).toBe('JSON { "a": 1 } and {1}\n');
});

const approvedPlan = { version: 3, approvedVersion: 3, state: "approved" };
const planCard = (id = "task_a", plan: unknown = approvedPlan) =>
  card({ task: { id, key: "EXA-1", description: "**Done when:** it works" }, plan });
const showPlanPart = async (_key: string, version: number, section: string) =>
  JSON.stringify({ requested: { version }, section, body: "Private section text" });

it("pins and quotes the selected plan heading even with the experiment disabled", async () => {
  const part = "Build > Reviewer's checks";
  const { build } = await buildFromCard(context([...base, "--plan-part", part], {
    showCard: async () => planCard(),
    showPlanPart: async (key, version, section) => {
      expect([key, version, section]).toEqual(["EXA-1", 3, part]);
      return showPlanPart(key, version, section);
    },
  }));
  expect(build.brief).toMatch(/^marker v2/);
  expect(build.brief).toContain("bb work-board plan show EXA-1 --version 3 --section 'Build > Reviewer'\\''s checks'");
  expect(build.brief).toContain("## Task\nRead the change");
  expect(build.brief).not.toContain("Private section text");
});

it("refuses unknown, unapproved and unverifiable plan parts with fixed codes", async () => {
  const args = [...base, "--plan-part", "Build"];
  for (const plan of [null, { ...approvedPlan, version: 4, state: "draft" }]) {
    await refusal(buildFromCard(context(args, { showCard: async () => planCard("task_a", plan) })), "plan_not_approved", "current approved plan");
  }
  await refusal(buildFromCard(context(args, {
    showCard: async () => planCard(), showPlanPart: async () => '{"ok":false,"error":{"code":"section_not_found"}}',
  })), "plan_part_not_found", "matching section");
  await refusal(buildFromCard(context(args, {
    showCard: async () => planCard(), showPlanPart: async () => showPlanPart("EXA-1", 4, "Build"),
  })), "plan_unavailable", "could not verify");
  for (const selector of ["two\nlines", "heading\u0000", "h".repeat(501)]) {
    await refusal(buildFromCard(context([...base, "--plan-part", selector])), "invalid_arguments", "one line");
  }
});

it("assigns by canonical task ID and applies B routing only for opted-in plan-part starts", async () => {
  const assignments: unknown[] = [];
  const options = { planPartExperimentRole: "reader", showCard: async () => planCard(), showPlanPart,
    onAssignment: (assignment: unknown) => assignments.push(assignment) };
  const expected = (await buildFromCard(context(base))).build.brief;
  expect((await buildFromCard(context(base, options))).build.brief).toBe(expected);
  const a = await buildFromCard(context([...base, "--plan-part", "Build"], { ...options, showCard: async () => planCard("task_b") }));
  expect(a.build.brief).toBe(expected);
  const b = await buildFromCard(context(
    ["--card", "OLD-1", ...base.slice(2), "--plan-part", "Build", "--brief-file", "unread", "--boundary", "Unused boundary"],
    options,
  ));
  expect(b.build.brief).toContain("bb work-board plan show EXA-1 --version 3 --section 'Build'\n\n## Routing\nRead the change");
  expect(b.build.brief).not.toContain("Unused boundary");
  const grantRules = { ...rules, roles: { ...rules.roles, reader: { ...rules.roles.reader, grants: "Review {card}." } } };
  for (const taskId of ["task_a", "task_b"]) {
    const { build } = await buildFromCard(context([...base, "--plan-part", "Build"], {
      ...options, onAssignment: undefined, showCard: async () => planCard(taskId),
      readTemplate: async () => template(grantRules, "{task}\n\n{roleGrants}"),
    }));
    expect(build.brief).toContain("Review EXA-1.");
  }
  expect(assignments).toEqual([
    { arm: "B", card: "EXA-1", planPartRequested: false },
    { arm: "A", card: "EXA-1", planPartRequested: true },
    { arm: "B", card: "EXA-1", planPartRequested: true },
  ]);
  const fallback = await buildFromCard(context([...base, "--plan-part", "Build"], {
    ...options, planPartExperimentRole: "executor", readTemplate: async () => template(rules, "marker"),
  }));
  expect(fallback.build.brief).toMatch(/^marker\n\n## Approved plan part/);
  expect(assignments).toHaveLength(3);
  await refusal(buildFromCard(context([...base, "--brief-file", "relative"], {
    ...options, showCard: async () => '{"ok":false,"error":{"code":"task_not_found"}}',
  })), "invalid_brief_path", "absolute path");
});

it("assigns a staffed launch by the same rule and keeps its routing in the treatment brief", async () => {
  const assignments: unknown[] = [];
  const inline = "Read /tmp/example/evidence.md";
  const staffedTask = [...base, "--boundary", "Only the reader", "--consumers", "The CLI", "--reason", "Needs depth"];
  const part = [...staffedTask, "--plan-part", "Build"];
  const options = (id: string, extra: Partial<CardContext> = {}): Partial<CardContext> => ({
    planPartExperimentRole: "reader", showCard: async () => planCard(id), showPlanPart,
    staffed: { brief: inline, planVersion: 3 }, onAssignment: assignment => assignments.push(assignment),
    readTemplate: async () => template({ ...rules, roles: { ...rules.roles, reader: { ...rules.roles.reader, aboveTiers: ["mid"] } } },
      body), ...extra,
  });
  // Without an experiment role, the staffed brief is the old one.
  const old = (await buildFromCard(context(part, { ...options("task_a"), planPartExperimentRole: undefined, onAssignment: undefined }))).build.brief;
  const a = (await buildFromCard(context(part, options("task_b")))).build.brief;
  expect(a).toBe(old);
  expect(a).toContain("## Task\nRead /tmp/example/evidence.md");
  expect(a).toContain("bb work-board plan show EXA-1 --version 3 --section 'Build'");
  const b = (await buildFromCard(context(part, options("task_a")))).build.brief;
  expect(b).toContain("## Task\n## Approved plan part\nRead this approved plan section before starting:\n    bb work-board plan show EXA-1 --version 3 --section 'Build'\n\n## Routing\nRead the change");
  expect(b).not.toContain(inline);
  expect(b).toContain("## Boundary\nOnly the reader");
  expect(b).toContain("Needs depth");
  expect(b).toContain("Read your role: /srv/process/docs/roles/reader.md");
  expect(assignments).toEqual([
    { arm: "A", card: "EXA-1", planPartRequested: true }, { arm: "B", card: "EXA-1", planPartRequested: true },
  ]);
  // A staffed launch with no plan part is assigned and keeps the same brief in both groups.
  const plain = (await buildFromCard(context(staffedTask, { ...options("task_a"), planPartExperimentRole: undefined, staffed: { brief: inline } }))).build.brief;
  for (const id of ["task_a", "task_b"]) {
    expect((await buildFromCard(context(staffedTask, { ...options(id), staffed: { brief: inline } }))).build.brief).toBe(plain);
  }
  expect(assignments.slice(2)).toEqual([
    { arm: "B", card: "EXA-1", planPartRequested: false }, { arm: "A", card: "EXA-1", planPartRequested: false },
  ]);
  // A card without an approved plan, or another role, is not assigned.
  await buildFromCard(context(staffedTask, options("task_a", { staffed: { brief: inline }, showCard: async () => planCard("task_a", { state: "draft", version: 1, approvedVersion: null }) })));
  await buildFromCard(context([...staffedTask.slice(0, 3), "executor", ...staffedTask.slice(4)], options("task_a")));
  expect(assignments).toHaveLength(4);
});

it("checks taskRoles against the original staffed text in both groups", async () => {
  const marker = "review PR 12";
  // The task-role rule names reader, so the launching role is lead.
  const argsFor = (task: string) => ["--card", "EXA-1", "--role", "lead", "--tier", "mid", "--effort", "medium", "--task", task, "--plan-part", "Build"];
  const part = argsFor("Read the change");
  const run = (id: string, staffed: CardContext["staffed"], task = "Read the change") => buildFromCard(context(
    argsFor(task), { planPartExperimentRole: "lead", showCard: async () => planCard(id), showPlanPart, staffed }));
  for (const id of ["task_a", "task_b"]) {
    // The marker only in the inline brief, or only in the task, is refused whichever group applies.
    await refusal(run(id, { brief: marker, planVersion: 3 }), "role_required", "--role reader");
    await refusal(run(id, { brief: undefined, planVersion: 3 }, marker), "role_required", "--role reader");
    expect((await run(id, { brief: "Read the change", planVersion: 3 })).build.brief).toContain("Read the change");
  }
  // Plan text is never part of the check: a marker in the plan part does not refuse B.
  const marked = async (key: string, version: number, section: string) => (await showPlanPart(key, version, section)).replace("Private", marker);
  expect((await buildFromCard(context(part, { planPartExperimentRole: "lead", showCard: async () => planCard("task_a"), showPlanPart: marked,
    staffed: { brief: "Read the change", planVersion: 3 } }))).build.brief).toContain("## Routing");
});

const titleFor = async (task: string, role = "lead", front: Record<string, unknown> = rules) => (await buildFromCard(context(
  ["--card", "EXA-1", "--role", role, "--tier", "mid", "--effort", "medium", "--task", task], { readTemplate: async () => template(front) }))).build;
const prefix = "EXA-1 lead · Mid medium: ";

it("drops a repeated card key and role from the start of the title task", async () => {
  for (const [task, rest] of [
    ["Lead EXA-1: Resume the work", "Resume the work"],
    ["EXA-1: Resume the work", "Resume the work"],
    ["EXA-1 lead — Resume the work", "Resume the work"],
    ["exa-1 LEAD: Resume the work", "Resume the work"],
    ["LEAD exa-1 - Resume the work", "Resume the work"],
    ["EXA-1 – Resume the work", "Resume the work"],
    ["Lead EXA-1:Resume the work", "Resume the work"],
    ["  Lead   EXA-1 :   Resume\tthe  work", "Resume the work"],
    ["Resume EXA-1", "Resume EXA-1"],
    ["Successor lead for EXA-1", "Successor lead for EXA-1"],
    ["Resume EXA-1: read the notes", "Resume EXA-1: read the notes"],
    ["Read EXA-1 and lead the rest", "Read EXA-1 and lead the rest"],
    ["Lead EXA-1: Read EXA-1 notes", "Read EXA-1 notes"],
    ["EXA-12: Resume the work", "EXA-12: Resume the work"],
    ["EXA-1 leader: Resume the work", "EXA-1 leader: Resume the work"],
    ["EXA-10 lead: Resume the work", "EXA-10 lead: Resume the work"],
    ["Lead EXA-1.5: Resume the work", "Lead EXA-1.5: Resume the work"],
    ["EXA-1-fix: Resume the work", "EXA-1-fix: Resume the work"],
  ]) expect((await titleFor(task)).spawn.title, task).toBe(prefix + rest);
  expect((await titleFor("EXA-1 reader: Read it", "reader")).spawn.title).toBe("EXA-1 reader · Mid medium: Read it");
  // Only this launch's role is dropped.
  expect((await titleFor("Reader EXA-1: Read it")).spawn.title).toBe(prefix + "Reader EXA-1: Read it");
});

it("shortens the title task at a word boundary within 48 characters", async () => {
  const long = "Resume the interrupted migration work and verify every touched file afterwards";
  const title = (await titleFor("Lead EXA-1: " + long)).spawn.title!;
  expect(title).toBe(prefix + "Resume the interrupted migration work and…");
  expect([...title.slice(prefix.length)].length).toBeLessThanOrEqual(48);
  const exact = "a".repeat(10) + " " + "b".repeat(37);
  expect((await titleFor(exact)).spawn.title).toBe(prefix + exact);
  expect([...exact].length).toBe(48);
  expect((await titleFor(exact + "c")).spawn.title).toBe(prefix + "a".repeat(10) + "…");
  // A word that ends exactly at 47 characters is kept; trailing separators are cut before the ellipsis.
  expect((await titleFor("a".repeat(47) + " b")).spawn.title).toBe(prefix + "a".repeat(47) + "\u2026");
  expect((await titleFor("a".repeat(46) + " " + "b".repeat(5))).spawn.title).toBe(prefix + "a".repeat(46) + "\u2026");
  expect((await titleFor("Resume the interrupted migration work; verification of everything")).spawn.title).toBe(prefix + "Resume the interrupted migration work\u2026");
  expect((await titleFor("Resume the interrupted migration work - verification of everything")).spawn.title).toBe(prefix + "Resume the interrupted migration work\u2026");
  // Punctuation that is all there is before the cut leaves only the ellipsis.
  expect((await titleFor("\u2014 " + "a".repeat(49))).spawn.title).toBe(prefix + "\u2026");
  const hyphens = await buildFromCard(context(
    ["--card", "EXA-1", "--role", "lead", "--tier", "mid", "--effort", "medium", `--task=${"-".repeat(50)}`], { readTemplate: async () => template() }));
  expect(hyphens.build.spawn.title).toBe(prefix + "\u2026");
  expect(hyphens.build.brief).toContain("## Task\n" + "-".repeat(50));
  expect((await titleFor("Short task")).spawn.title).toBe(prefix + "Short task");
  // A first word longer than the limit is cut without splitting a surrogate pair.
  const word = "\u{1F600}".repeat(60);
  const cut = (await titleFor(word)).spawn.title!.slice(prefix.length);
  expect(cut).toBe("\u{1F600}".repeat(47) + "…");
  expect([...cut].length).toBe(48);
  expect((await titleFor("ж".repeat(60))).spawn.title).toBe(prefix + "ж".repeat(47) + "…");
});

it("leaves no trailing colon when the title task is empty, and keeps the full task in the brief", async () => {
  for (const task of ["Lead EXA-1", "Lead EXA-1:", "EXA-1", "EXA-1 lead —"]) {
    const { spawn, brief } = (await titleFor(task));
    expect(spawn.title, task).toBe("EXA-1 lead · Mid medium");
    expect(brief).toContain("## Task\n" + task.trim());
  }
  // A separator that is followed only by trailing whitespace on the first line, with a routing line after it.
  for (const task of ["Lead EXA-1 - \nRoute the work", "Lead EXA-1 - ", "EXA-1 lead \u2014  \n\nRoute the work", "Lead EXA-1:  \nRoute the work"]) {
    const { spawn, brief } = await titleFor(task);
    expect(spawn.title, task).toBe("EXA-1 lead \u00b7 Mid medium");
    expect(brief).toContain("## Task\n" + task.trimEnd());
  }
  // A bare hyphen is not a separator, whichever line ending follows it; a real trailing space before CRLF is.
  for (const task of ["Lead EXA-1 -\nRoute the work", "Lead EXA-1 -\r\nRoute the work"]) {
    const { spawn, brief } = await titleFor(task);
    expect(spawn.title, JSON.stringify(task)).toBe(prefix + "Lead EXA-1 -");
    expect(brief).toContain("## Task\n" + task);
  }
  const crlf = await titleFor("Lead EXA-1 - \r\nRoute the work");
  expect(crlf.spawn.title).toBe("EXA-1 lead \u00b7 Mid medium");
  expect(crlf.brief).toContain("## Task\nLead EXA-1 - \r\nRoute the work");
  // A template whose {task} does not follow a colon keeps its own shape.
  expect((await titleFor("Lead EXA-1:", "lead", { ...rules, title: "{card} {task}" })).spawn.title).toBe("EXA-1");
  expect((await titleFor("Lead EXA-1:", "lead", { ...rules, title: "{card}: {task} ({role})" })).spawn.title).toBe("EXA-1: (lead)");
  expect((await titleFor("Lead EXA-1", "lead", { ...rules, title: "{task}" })).spawn.title).toBeUndefined();
});

it("keeps the whole multi-line task in the brief while only the title is shortened", async () => {
  const task = "Lead EXA-1: Resume the interrupted migration work and verify every touched file afterwards\nSecond line with details.\n\n- bullet";
  const { spawn, brief } = await titleFor(task);
  expect(spawn.title).toBe(prefix + "Resume the interrupted migration work and…");
  expect(brief).toContain("## Task\n" + task);
  expect(brief).not.toContain("…");
  const longer = await titleFor("Lead EXA-1: Read the change\nSecond line");
  expect(longer.spawn.title).toBe(prefix + "Read the change");
  expect(longer.brief).toContain("## Task\nLead EXA-1: Read the change\nSecond line");
});

it("applies the title rule in staffed Card mode without changing the staffed brief", async () => {
  const { build } = await buildFromCard(context(
    ["--card", "EXA-1", "--role", "lead", "--tier", "mid", "--effort", "medium", "--task", "Lead EXA-1: Resume the work"],
    { staffed: { brief: "Staffed brief text", planVersion: undefined } }));
  expect(build.spawn.title).toBe(prefix + "Resume the work");
  expect(build.brief).toContain("## Task\nStaffed brief text");
});
