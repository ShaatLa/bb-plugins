import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import type { PreviewResult } from "./preview";
import { INSTRUCTIONS_CAP } from "./rules-core";
import { workBoardBuilderPath } from "./work-board";
import { fakeBoard } from "./work-board-fake-bb";

const PROJECT = "proj_example";
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const card = {
  task: { id: "task_a", key: "EXA-1", title: "Example", status: "in_progress", archivedAt: null, type: "task",
    description: "Scope: plugins/example/", progressNote: "Plan approved.", progressKind: "working", progressUpdatedAt: "2026-01-02T00:00:00.000Z" },
  project: { id: "tracker_example", linkedBbProjectId: PROJECT, statuses: [{ id: "in_progress" }] },
  dependencies: { blockedBy: [] },
  plan: { state: "approved", version: 2, approvedVersion: 2, body: "Example plan", updatedBy: "agent (thr_author)" },
  contextPack: { version: 1, briefText: "Context Pack\nread: plugins/example/a.ts" },
};

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "spawn-preview-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "bin", "bb");
  await mkdir(join(root, "bin"));
  await fakeBoard(cli, join(root, "board"), {
    show: card, dod: { dod: { items: [{ text: "First check", checked: false }] } },
    "plan-show": { requested: { version: 2, author: { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" } } },
    "thread-thr_author": { thread: { providerId: "codex" } },
  });
  vi.stubEnv("BB_CLI", cli);
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
  const commit = async (files: Record<string, string | Buffer>) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
    }
    git("add", "."); git("commit", "--allow-empty", "-m", "Update");
    return git("rev-parse", "HEAD");
  };
  await commit({ "README.md": "Example" });

  const peers = {
    instructions: false, lead: "thr_lead" as string | null, manager: "thr_manager" as string | null, full: false,
    root: { enabled: true, source: { ok: true, rootPath: join(repo, "docs", "ROOT.md"), branch: "main" } as object, preview: "# Project rules\n" as string | null },
    rootFails: false,
  };
  const models = [{ providerId: "codex", model: "codex-model" }, { providerId: "claude-code", model: "claude-model" }];
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"], sdk: {
    projects: { list: async () => [{ id: PROJECT, name: "Example" }], get: async () => ({ gitRemoteUrl: repo, sources: [{ isDefault: true, hostId: "host_example" }] }) },
    threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, providerId: "antigravity", environmentId: "env_example" }) },
  } });
  harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.250.0" },
    ...(peers.instructions ? [{ id: "project-instructions", enabled: true, version: "1.0.0" }] : [])] }));
  harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_example" }));
  harness.sdk.stub("system.providerStates", async () => ({ providers: models.map(({ providerId }) => ({ providerId, status: "ready" })) }));
  harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({
    models: models.filter(model => model.providerId === providerId).map(({ model }) => ({ id: model })),
  }));
  const calls: string[] = [];
  harness.sdk.stub("plugins.callRpc", async ({ pluginId, method, input }: { pluginId: string; method: string; input: any }) => {
    calls.push(method);
    if (pluginId === "project-instructions" && peers.instructions) {
      const head = git("rev-parse", "HEAD");
      if (method === "source.get") return { projectId: PROJECT, configured: true, enabled: true, clonePath: repo, branch: "main", head, originHead: head, state: "fresh", reason: null, fetchedAt: null, synced: null };
      if (method === "status.detail") { if (peers.rootFails) throw new Error("No answer"); return peers.root; }
    }
    if (pluginId !== "work-board") throw new Error("not installed");
    const scope = { taskId: "task_a", workBoardProjectId: "tracker_example", bbProjectId: PROJECT };
    if (method === "listProjects") return { projects: [{ id: "tracker_example", linkedBbProjectId: PROJECT }] };
    if (method === "listTasks") return { tasks: [{ key: "EXA-1", title: "Example" }] };
    if (method === "getTaskByKey") return { task: { id: "task_a" } };
    if (method === "listTaskThreads") return { taskThreads: peers.lead ? [{ taskId: "task_a", threadId: peers.lead, role: "lead", historicalLead: false }] : [] };
    if (method === "projectManager.v1") {
      const tracker = { id: "tracker_example", name: "Example", url: "/example" };
      return peers.manager ? { status: "assigned", tracker, manager: { threadId: peers.manager } }
        : { status: "unavailable", reason: "manager_not_set", tracker };
    }
    if (method === "config.get") return { projectId: "tracker_example", values: { sessionRoles: ["executor", "scout", "planner", "critic"].map(key => ({ key, label: key })) } };
    if (method === "activeCards.inspect.v1") return { ...scope, status: "ok", limit: 6, occupied: peers.full ? 6 : 0, revision: 1, verified: true, admission: peers.full ? "full" : "available" };
    if (method === "activeCards.reserve.v1") return { ...scope, status: "off", attemptId: input.attemptId, revision: 1 };
    if (method === "taskThreadsAttach") return { threadId: input.threadId };
    throw new Error(`unexpected ${method} ${JSON.stringify(input)}`);
  });
  // The own source links skills here, never into the plugin's folder; a fresh link needs no wait in a test.
  await plugin(bb, { linkedDir: join(root, "linked-skills"), graceMs: -1 });
  cleanups.push(() => harness.lifecycle.dispose());
  const rpc = harness.behavior.callRpc.bind(harness.behavior);
  const set = (values: Record<string, unknown>) => rpc("settings.write", { projectId: PROJECT, values });
  await set({ enabled: true, method: "script", script: "builder.py" });

  const preview = (args: string[], parentThreadId?: string) =>
    rpc("preview", { projectId: PROJECT, args, ...(parentThreadId ? { parentThreadId } : {}) }) as Promise<PreviewResult>;
  const dryRun = async (args: string[], parentThreadId: string) =>
    (await rpc("start", { projectId: PROJECT, parentThreadId, args, dryRun: true }) as { build: { brief: string } }).build.brief;
  const report = () => rpc("report", { projectId: PROJECT, events: true });
  const tokens = () => bb.storage.database().prepare("SELECT count(*) AS count FROM tokens").get();

  /** Card mode on a real template and role file in the pinned process clone. */
  const useCards = async (role: string | Buffer = "# Executor\n") => {
    peers.instructions = true;
    const head = await commit({
      "roles/executor.md": role,
      "brief.md": `---\n${JSON.stringify({ version: 1, title: "{role} {card}", roleFile: "roles/{role}.md" })}\n---\nYou are the {role} for {card}.\n\nRead your role file: {roleFile}\n\n{task}\n`,
    });
    await set({ method: "card", templateFile: "brief.md" });
    await rpc("config.set", { projectId: PROJECT, key: "modelTiers.standard", value: "codex/codex-model" });
    return head;
  };
  const cardArgs = ["--card", "EXA-1", "--role", "executor", "--tier", "standard", "--effort", "medium", "--task=Build the export."];
  const builder = (source: string) => commit({ "builder.py": `import json, sys\nc = json.load(sys.stdin)\n${source}\n` });
  const output = (brief: string, extra = "") =>
    `print(json.dumps({"version":1,"brief":${brief},"spawn":{"parentThreadId":c["parentThreadId"],"providerId":"codex"}${extra}}))`;
  const useBundled = async (roles: Record<string, unknown> = { critic: models }) => {
    const config = join(root, "builder-config.json");
    await writeFile(config, JSON.stringify({ roles }));
    vi.stubEnv("BB_SPAWN_GATE_WORK_BOARD_CONFIG", config);
    await commit({ [workBoardBuilderPath]: await readFile(new URL("./examples/work-board/build.py", import.meta.url)) });
    await set({ script: workBoardBuilderPath });
  };
  return { repo, peers, calls, harness, rpc, set, preview, dryRun, report, tokens, useCards, cardArgs, builder, output, useBundled };
}

const text = (part: PreviewResult["brief"]) => "text" in part ? part.text : undefined;
const note = (part: PreviewResult["brief"]) => "note" in part ? part.note : undefined;
const source = (part: PreviewResult["brief"]) => "source" in part ? part.source : undefined;

it("shows the dry run's brief for a Card project, from the lead or an entered parent", async () => {
  const f = await setup();
  const head = await f.useCards();
  const shown = await f.preview(f.cardArgs);
  expect(shown.refusal).toBeNull();
  expect(shown.parent).toBe("current lead of EXA-1, thr_lead");
  expect(text(shown.brief)).toBe(await f.dryRun(f.cardArgs, "thr_lead"));
  expect(source(shown.brief)).toBe(`Template brief.md, main at ${head.slice(0, 7)} · card EXA-1`);
  f.peers.lead = f.peers.manager = null;
  const orphan = await f.preview(f.cardArgs);
  expect(orphan.refusal?.message).toBe("This card has no lead and the project has no manager. Enter a parent session.");
  expect(orphan.parent).toBeNull();
  expect(note(orphan.brief)).toBe("Not built: there is no parent session.");
  expect(note(orphan.roleFile)).toBe("Shown together with the brief.");
  expect(text(orphan.gate)).toContain("Spawn Gate requires an admission");
  const entered = await f.preview(f.cardArgs, "thr_other");
  expect(entered.parent).toBe("thr_other");
  expect(text(entered.brief)).toBe(text(shown.brief));
  expect(text(entered.brief)).toBe(await f.dryRun(f.cardArgs, "thr_other"));
}, 30_000);

it("passes a custom builder's own --brief-file through, as its dry run does", async () => {
  const f = await setup();
  await f.builder(f.output('" ".join(sys.argv[1:])'));
  for (const args of [["--brief-file", "notes.md"], ["--brief-file=notes.md"]]) {
    const shown = await f.preview(args, "thr_lead");
    expect(shown.refusal).toBeNull();
    expect(text(shown.brief)).toBe(args.join(" "));
    expect(text(shown.brief)).toBe(await f.dryRun(args, "thr_lead"));
  }
});

it("refuses --brief-file in Card mode, so a preview does not read that server file", async () => {
  const f = await setup();
  await f.useCards();
  const file = join(f.repo, "..", "private.txt");
  await writeFile(file, "content of a server file");
  // A manager launch names no card, and its parent check runs after the brief is built.
  const args = ["--role", "manager", "--tier", "standard", "--effort", "medium", "--task=Take over."];
  for (const flag of [["--brief-file", file], [`--brief-file=${file}`]]) {
    for (const parent of ["thr_other", "thr_manager"]) {
      const answer = await f.preview([...args, ...flag], parent).then(value => JSON.stringify(value), error => String(error));
      expect(answer).not.toContain("content of a server file");
      expect(answer).toContain("The preview does not read --brief-file");
    }
  }
}, 30_000);

it("includes the provider selection text of a Script dry run and names no plan for a custom script", async () => {
  const f = await setup();
  const head = await f.builder(f.output('"Draft stage."', `,"providerPolicy":{"eligible":[{"providerId":"codex","model":"codex-model"},{"providerId":"claude-code","model":"claude-model"}]}`));
  const args = ["--card", "EXA-1", "--role", "executor"];
  const shown = await f.preview(args);
  expect(shown.refusal).toBeNull();
  expect(text(shown.brief)).toContain("## Provider selection");
  expect(text(shown.brief)).toBe(await f.dryRun(args, "thr_lead"));
  expect(source(shown.brief)).toBe(`Script builder.py, main at ${head.slice(0, 7)} · card EXA-1 (from the arguments)`);
  expect(note(shown.roleFile)).toBe("The project's script does not name a role file. Role rules that the script adds are inside the brief.");
});

it("passes the whole argv to a custom script and shows its refusal as its own text", async () => {
  const f = await setup();
  await f.builder(`if len(sys.argv) < 3:\n  print('{"reasonCode":"plan_needed"}', file=sys.stderr)\n  print("Approve the plan first.", file=sys.stderr)\n  sys.exit(1)\n${f.output('"Stage " + sys.argv[2]')}`);
  const args = ["--stage", "draft"];
  const shown = await f.preview(args, "thr_lead");
  expect(shown.refusal).toBeNull();
  expect(text(shown.brief)).toBe("Stage draft");
  expect(text(shown.brief)).toBe(await f.dryRun(args, "thr_lead"));
  const refused = await f.preview(["--stage"], "thr_lead");
  expect(refused.refusal).toEqual({ message: "Approve the plan first.", reasonCode: "builder:plan_needed" });
  expect(note(refused.brief)).toBe("Not built: the project's script refused.");
});

it("names the card's plan for the bundled builder and sends a lead preview to the manager", async () => {
  const f = await setup();
  await f.useBundled();
  const args = ["--card", "EXA-1", "--role", "critic"];
  const shown = await f.preview(args);
  expect(shown.refusal).toBeNull();
  expect(text(shown.brief)).toBe(await f.dryRun(args, "thr_lead"));
  expect(source(shown.brief)).toContain(" · card EXA-1 · plan v2 (approved)");
  f.peers.lead = null;
  expect((await f.preview(["--card", "EXA-1", "--role", "lead"])).parent).toBe("project manager, thr_manager");
  expect(await f.rpc("preview.options", { projectId: PROJECT })).toEqual({
    cards: [{ key: "EXA-1", title: "Example" }], bundledBuilder: true,
    roles: ["lead", "impl", "docs", "review", "check", "plan-review", "discovery", "planner", "critic"],
  });
}, 30_000);

it.each([100, 30_000])("shows a role file of %i characters in full, with its source", async size => {
  const f = await setup();
  const role = "r".repeat(size);
  const head = await f.useCards(role);
  const shown = await f.preview(f.cardArgs);
  expect(shown.roleFile).toEqual({ text: role, source: `The session reads this file itself · ${join(f.repo, "roles/executor.md")} at ${head.slice(0, 7)}` });
  expect(await f.rpc("preview.options", { projectId: PROJECT })).toMatchObject({ bundledBuilder: false, roles: ["executor", "scout", "planner", "critic"] });
}, 30_000);

it.each([
  { label: "over the process output limit", role: Buffer.alloc(1_100_000, "r"), reason: "the file is larger than 1 MiB" },
  { label: "that is not text", role: Buffer.from("a\u0000b"), reason: "the file is not text" },
  { label: "that is not UTF-8", role: Buffer.from([0x61, 0xff, 0x62]), reason: "the file is not text" },
])("keeps the launch allowed for a role file $label", async ({ role, reason }) => {
  const f = await setup();
  await f.useCards(role);
  const shown = await f.preview(f.cardArgs);
  expect(shown.refusal).toBeNull();
  expect(note(shown.roleFile)).toBe(`The session reads this file itself: ${join(f.repo, "roles/executor.md")}. The preview cannot show it: ${reason}.`);
}, 30_000);

it("shows the root rules as a session gets them, or why it gets none", async () => {
  const f = await setup();
  await f.useCards();
  const { rootPath } = f.peers.root.source as { rootPath: string };
  expect((await f.preview(f.cardArgs)).root).toEqual({
    source: `Project Instructions · ${rootPath} on branch main`,
    text: `Project process root, read from ${rootPath} on branch main. Relative links in it resolve from ${dirname(rootPath)}.\n\n# Project rules\n`,
  });
  f.peers.root = { enabled: true, source: { ok: false, reason: "ROOT.md cannot be read" }, preview: null };
  expect(note((await f.preview(f.cardArgs)).root)).toBe("Project Instructions is on, but it could not add the rules: ROOT.md cannot be read. The session gets this reason instead.");
  f.peers.rootFails = true;
  expect(note((await f.preview(f.cardArgs)).root)).toBe("The preview could not read Project Instructions: No answer");
  f.peers.rootFails = false;
  f.peers.root = { ...f.peers.root, enabled: false };
  expect(note((await f.preview(f.cardArgs)).root)).toBe("Project Instructions is off for this project, so it adds nothing.");
  f.peers.instructions = false;
  await f.set({ method: "script" });
  await f.builder(f.output('"Stage"'));
  expect(note((await f.preview(["--card", "EXA-1", "--role", "executor"])).root)).toBe("Project Instructions is off for this project, so it adds nothing.");
}, 30_000);

it("shows the lines Spawn Gate adds, with a placeholder for the session's ID", async () => {
  const f = await setup();
  await f.builder(f.output('"Stage"'));
  const added = f.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child" });
  expect(text((await f.preview([], "thr_lead")).gate)).toBe(added!.replace("thr_child", "<parent-thread-id>"));
  await f.set({ enabled: false });
  expect(note((await f.preview([], "thr_lead")).gate)).toBe("Spawn Gate is off for this project, so it adds nothing.");
});

it("keeps the brief at the card limit and leaves no session, admission or report entry", async () => {
  const f = await setup();
  await f.useCards();
  const brief = await f.dryRun(f.cardArgs, "thr_lead");
  const before = await f.report();
  expect((await f.preview(f.cardArgs)).refusal).toBeNull();
  f.peers.full = true;
  const full = await f.preview(f.cardArgs);
  expect(full.refusal).toEqual({ message: "Work Board active-card limit: 6 of 6 slots in use.", reasonCode: "project_active_card_limit" });
  expect(text(full.brief)).toBe(brief);
  const refused = await f.preview(["--card", "EXA-1", "--role", "executor"]);
  expect(refused.refusal?.reasonCode).toBe("invalid_arguments");
  expect(note(refused.brief)).toBe("Not built: the launch is refused before the brief exists.");
  await f.set({ method: "instruction", instruction: "Check the task." });
  expect((await f.preview(f.cardArgs)).refusal?.reasonCode).toBe("wrong_mode");
  f.peers.lead = f.peers.manager = null;
  expect(await f.preview(f.cardArgs)).toMatchObject({ parent: null, refusal: { reasonCode: "wrong_mode" },
    brief: { note: "Not built: the launch is refused before the brief exists." } });
  expect(await f.report()).toEqual(before);
  expect(f.tokens()).toEqual({ count: 0 });
  expect(f.harness.sdk.callsTo("threads.spawn")).toEqual([]);
  expect(f.calls).not.toContain("activeCards.reserve.v1");
}, 30_000);

it("shows the own source's rules as a session gets them, and its skills, without asking Project Instructions", async () => {
  const f = await setup();
  const git = (...args: string[]) => execFileSync("git", ["-C", f.repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const origin = join(f.repo, "..", "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  const skill = async (name: string, description: string) => {
    await mkdir(join(f.repo, ".bb/skills", name), { recursive: true });
    await writeFile(join(f.repo, ".bb/skills", name, "SKILL.md"), `---\nname: ${name}\n${description}---\n\nBody.\n`);
  };
  await skill("release-check", "description: Check a release.\n");
  await skill("draft-skill", "");
  await writeFile(join(f.repo, "ROOT.md"), "# Project process\n");
  await f.builder(f.output('"Review the change"'));
  git("remote", "add", "origin", origin); git("push", "-q", "origin", "main");
  for (const [key, value] of [["sourceClonePath", f.repo], ["sourceBranch", "main"], ["sourceRootFile", "ROOT.md"], ["sourceEnabled", true]] as const) {
    await f.rpc("config.set", { projectId: PROJECT, key, value });
  }
  f.peers.instructions = true;

  const shown = await f.preview(["--card", "EXA-1", "--role", "executor"]);
  expect(shown.refusal).toBeNull();
  const session = f.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_example" })!;
  expect(session.startsWith(`${text(shown.root)}\n\nSpawn Gate requires`)).toBe(true);
  expect(source(shown.root)).toBe(`${join(f.repo, "ROOT.md")} on branch main`);
  expect(shown.skills).toEqual({ source: join(f.repo, ".bb/skills"), summary: "1 selected, 1 skipped",
    text: "release-check\n\nSkipped:\ndraft-skill · invalid: description is missing or over 1,024 characters" });
  expect(f.calls).not.toContain("source.get");
  expect(f.calls).not.toContain("status.detail");

  await f.rpc("config.set", { projectId: PROJECT, key: "sourceRootFile", value: "NOPE.md" });
  const broken = await f.preview(["--card", "EXA-1", "--role", "executor"]);
  expect(note(broken.root)).toBe(`The rules could not be added: ${join(f.repo, "NOPE.md")} cannot be read. The session gets this reason instead.`);
  expect(note(broken.skills)).toBe("No project skills: the root rules problem must be fixed first.");
});

it("shows the injected role file at exact-fit and over-limit, refuses unaccepted roles, and falls back when off", async () => {
  const f = await setup();
  const roleDir = join(f.repo, "roles");
  await mkdir(roleDir, { recursive: true });
  const roleFile = join(roleDir, "critic.md");
  await writeFile(roleFile, "# Critic\nCheck everything.\n");
  await f.builder(f.output('"Review the plan."'));
  f.peers.instructions = true;

  await f.rpc("config.set", { projectId: PROJECT, key: "sourceClonePath", value: f.repo });
  await f.rpc("config.set", { projectId: PROJECT, key: "sourceBranch", value: "main" });
  await f.rpc("config.set", { projectId: PROJECT, key: "roleFiles.critic", value: "roles/critic.md" });

  // Roles off: today's part.
  const rolesOff = await f.preview(["--card", "EXA-1", "--role", "critic"]);
  expect(note(rolesOff.roleFile)).toBe("The project's script does not name a role file. Role rules that the script adds are inside the brief.");

  // Roles on, gate off: explicit note.
  await f.rpc("config.set", { projectId: PROJECT, key: "rolesEnabled", value: true });
  await f.set({ enabled: false });
  expect(note((await f.preview(["--card", "EXA-1", "--role", "critic"])).roleFile)).toBe("Not added: Spawn Gate is off for this project.");
  await f.set({ enabled: true });

  // Role refused by Work Board catalog: never shown as added.
  const refused = await f.preview(["--card", "EXA-1", "--role", "unknown"]);
  expect(refused.refusal?.reasonCode).toBe("session_role_not_in_catalog");
  expect(note(refused.roleFile)).toBe("Not added: the role was not accepted because the launch was refused.");

  // Role without configured file: today's part.
  const noFile = await f.preview(["--card", "EXA-1", "--role", "executor"]);
  expect(note(noFile.roleFile)).toBe("The project's script does not name a role file. Role rules that the script adds are inside the brief.");

  // Exact-fit size: preview roleFile text equals the role section the provider gives a started session.
  const header = `Your role is critic. Its file ${roleFile} follows in full; do not open it again. Relative links in it resolve from ${roleDir}.`;
  const gatePlaceholder = text((await f.preview(["--card", "EXA-1", "--role", "critic"])).gate)!;
  const exactRoom = INSTRUCTIONS_CAP - (gatePlaceholder.length + 2) - (header.length + 2);
  await writeFile(roleFile, "a".repeat(exactRoom));

  let spawnedPrompt = "";
  let providerDuringSpawn: string | null = null;
  f.harness.sdk.stub("threads.spawn", async ({ prompt }: { prompt: string }) => {
    spawnedPrompt = prompt;
    const verdict = await f.harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      project: { id: PROJECT }, thread: { id: "thr_child_fit", projectId: PROJECT },
      initiator: "agent", senderThreadId: "thr_lead", parentThreadId: "thr_lead", input: { text: prompt },
    }));
    expect(verdict.action).toBe("proceed");
    providerDuringSpawn = f.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_fit" });
    return makeThreadResponse({ id: "thr_child_fit", projectId: PROJECT });
  });
  await f.rpc("start", { projectId: PROJECT, parentThreadId: "thr_lead", args: ["--card", "EXA-1", "--role", "critic"] });
  expect(spawnedPrompt).toContain("agent-admission v1 token=");

  const exactPreview = await f.preview(["--card", "EXA-1", "--role", "critic"]);
  expect(source(exactPreview.roleFile)).toBe(`Added to the session's instructions at the start · ${roleFile}`);
  const gateActual = f.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_lead" })!
    .replace(/^[\s\S]*?(?=Spawn Gate requires)/, "").replace("thr_lead", "thr_child_fit");
  expect(providerDuringSpawn).toBe(`${text(exactPreview.roleFile)}\n\n${gateActual}`);

  // One character over the room: neither preview nor provider adds the file text; both give the path and reason.
  await writeFile(roleFile, "b".repeat(exactRoom + 1));
  const overPreview = await f.preview(["--card", "EXA-1", "--role", "critic"]);
  expect(note(overPreview.roleFile)).toBe(
    `Not added: ${roleFile} is ${(exactRoom + 1).toLocaleString("en-US")} characters, over the ${exactRoom.toLocaleString("en-US")} limit. The session gets the path and this reason instead.`,
  );
  const overProvider = f.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_fit" })!;
  expect(overProvider).toContain(`Your role is critic. Its file ${roleFile} was not added: ${roleFile} is ${(exactRoom + 1).toLocaleString("en-US")} characters, over the ${exactRoom.toLocaleString("en-US")} limit. Read it yourself before you start.`);
  expect(overProvider).not.toContain("bbbb");

  // Bundled builder maps discovery -> scout before checking roleFiles.
  await f.useBundled({ critic: [{ providerId: "codex", model: "codex-model" }], discovery: [{ providerId: "codex", model: "codex-model" }] });
  await writeFile(join(roleDir, "scout.md"), "# Scout role\n");
  await f.rpc("config.set", { projectId: PROJECT, key: "roleFiles.scout", value: "roles/scout.md" });
  const scoutPreview = await f.preview(["--card", "EXA-1", "--role", "discovery"]);
  expect(scoutPreview.refusal).toBeNull();
  expect(source(scoutPreview.roleFile)).toBe(`Added to the session's instructions at the start · ${join(roleDir, "scout.md")}`);
  expect(text(scoutPreview.roleFile)).toContain("Your role is scout.");
  expect(text(scoutPreview.roleFile)).toContain("# Scout role");
}, 30_000);
