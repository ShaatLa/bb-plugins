import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import type { RoleList } from "./roles";
import { editBranch, type Gh } from "./roles-pr";
import { workBoardBuilderPath } from "./work-board";

const PROJECT = "proj_sample";
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const model = (name: string) => [{ providerId: "codex", model: `${name}-model`, reasoningLevel: "high" }, { providerId: "claude-code", model: `${name}-other` }];
const hook = async (repo: string, name: string, script = "echo refused by hook >&2\nexit 1") => {
  await mkdir(join(repo, "hooks"), { recursive: true });
  await writeFile(join(repo, "hooks", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
};

async function setup({ rolesEnabled = true, roleWrites = true, method = "script", script = workBoardBuilderPath, gh = undefined as Gh | undefined } = {}) {
  const root = await mkdtemp(join(tmpdir(), "spawn-roles-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git"), rules = join(root, "rules");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(remote, "config", "core.hooksPath", join(remote, "hooks"));
  git(root, "clone", "-q", remote, rules);
  const identity = (clone: string) => {
    git(clone, "config", "user.name", "Test");
    git(clone, "config", "user.email", "test@example.test");
    git(clone, "config", "commit.gpgsign", "false");
    git(clone, "config", "core.hooksPath", join(clone, ".git", "hooks"));
  };
  identity(rules);
  await mkdir(join(rules, "roles"));
  await writeFile(join(rules, "roles", "reviewer.md"), "Review v1.\n");
  await writeFile(join(rules, "roles", "critic.md"), "Criticise.\n");
  git(rules, "add", ".");
  git(rules, "commit", "-qm", "Start the rules");
  git(rules, "push", "-q", "origin", "HEAD:main");

  await mkdir(join(root, "config"));
  const configPath = join(root, "config", "builder.json");
  const configText = JSON.stringify({
    environment: "reuse-parent",
    roles: Object.fromEntries(["lead", "impl", "review", "plan-review", "critic", "scout"].map(role => [role, model(role)])),
    roleRules: { impl: "Implement the plan.", scout: "Collect facts." },
  });
  await writeFile(configPath, configText);
  vi.stubEnv("BB_SPAWN_GATE_WORK_BOARD_CONFIG", configPath);

  const board = {
    roles: [["lead", "Lead"], ["impl", "Implementer"], ["review", "Reviewer"], ["critic", "Critic"], ["plan-review", "Plan reviewer"], ["scout", "Scout"], ["qa", "QA"]]
      .map(([key, label]) => ({ key: key!, label: label! })),
    revision: 1,
    writes: 0,
    failWrite: (_attempt: number) => false,
    tasks: [] as { id: string; key: string }[],
    threads: {} as Record<string, { threadId: string; title: string; role: string; historicalLead: boolean }[]>,
    readThreads: async (_taskId: string) => {},
    sessions: {} as Record<string, "live" | "archived" | "gone" | "unreadable">,
  };
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"], sdk: {
    projects: { list: async () => [{ id: PROJECT, name: "Sample" }] },
  } });
  harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.269.0" }] }));
  harness.sdk.stub("plugins.callRpc", async ({ method: name, input }: { method: string; input: any }) => {
    if (name === "listProjects") return { projects: [{ id: "tracker_example", linkedBbProjectId: PROJECT }] };
    if (name === "getSessionRoles") return { roles: board.roles, revision: board.revision, explicit: true };
    if (name === "updateSessionRoles") {
      if (board.failWrite(++board.writes)) throw new Error("catalog down");
      if (input.expectedRevision !== board.revision) throw new Error("revision changed");
      board.roles = input.roles;
      return { roles: board.roles, revision: ++board.revision, explicit: true };
    }
    // Two tasks a page, so that the second page is read too.
    if (name === "listTasks") {
      const from = Number(input.cursor ?? 0);
      return { tasks: board.tasks.slice(from, from + 2), nextCursor: from + 2 < board.tasks.length ? String(from + 2) : null };
    }
    if (name === "listTaskThreads") {
      expect(input.reconcile).toBe(false);
      await board.readThreads(input.taskId);
      return { taskThreads: (board.threads[input.taskId] ?? []).filter(row => row.role === input.role) };
    }
    throw new Error(`Unexpected RPC ${name}`);
  });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    const state = board.sessions[threadId] ?? "live";
    if (state === "gone") throw Object.assign(new Error("gone"), { code: "thread_not_found" });
    if (state === "unreadable") throw new Error("server busy");
    return makeThreadResponse({ id: threadId, projectId: PROJECT, archivedAt: state === "archived" ? 1 : null });
  });
  await plugin(bb, { gh });
  cleanups.push(() => harness.lifecycle.dispose());
  const rpc = <T = unknown>(name: string, input: Record<string, unknown> = {}, context?: Parameters<typeof harness.behavior.callRpc>[2]) =>
    harness.behavior.callRpc(name, { projectId: PROJECT, ...input }, context) as Promise<T>;
  await harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: {
    method: method as "script", script, sourceClonePath: rules, sourceBranch: "main", rolesEnabled, roleWrites,
    roleFiles: { review: "roles/reviewer.md", critic: "roles/critic.md", "plan-review": "roles/critic.md" },
  } });

  const list = () => rpc<RoleList>("roles.list");
  const read = (role: string, commit?: string) => rpc<{ text: string; hash: string; room: number }>("roles.read", { role, ...(commit ? { commit } : {}) });
  const save = async (role: string, text: string) => rpc("roles.save", { role, text, expected: (await read(role)).hash });
  const add = (key = "security", modelsFrom = "impl") => rpc("roles.add", { key, label: "Security", text: "Look for holes.\n", modelsFrom });
  const remove = (role: string) => rpc<{ blockedBy: { card: string; threadId: string; title: string }[] }>("roles.delete", { role });
  const config = async () => JSON.parse(await readFile(configPath, "utf8"));
  const roleFiles = async () => (await rpc<{ roleFiles: Record<string, string> }>("config.get", { key: "roleFiles" })).roleFiles;
  const tip = () => git(remote, "rev-parse", "main");
  const snapshot = async () => ({
    catalog: structuredClone(board.roles),
    config: await readFile(configPath, "utf8"),
    roleFiles: await roleFiles(),
    files: await Promise.all((await readdir(join(rules, "roles"))).sort().map(async name => [name, await readFile(join(rules, "roles", name), "utf8")])),
    head: git(rules, "rev-parse", "HEAD"),
    tip: tip(),
    status: git(rules, "status", "--porcelain"),
  });
  return { root, remote, rules, configPath, configText, board, bb, harness, rpc, list, read, save, add, remove, config, roleFiles, tip, snapshot, identity };
}

it("adds a role to every place and pushes its file", async () => {
  const f = await setup();
  await f.add();
  expect(f.board.roles.at(-1)).toEqual({ key: "security", label: "Security" });
  expect((await f.config()).roles.security).toEqual(model("impl"));
  expect((await f.config()).environment).toBe("reuse-parent");
  expect(await f.roleFiles()).toMatchObject({ security: "roles/security.md" });
  expect(git(f.remote, "show", "main:roles/security.md")).toBe("Look for holes.");
  expect(git(f.remote, "log", "-1", "--format=%s", "main")).toBe("roles: add security");
  expect(git(f.rules, "status", "--porcelain")).toBe("");
  expect((await f.list()).roles.find(role => role.key === "security")).toMatchObject({
    label: "Security", source: "file", file: "roles/security.md", length: 16, problem: null,
    models: ["codex · impl-model · high", "claude-code · impl-other"],
  });
});

const failures = {
  catalog: async (f: Awaited<ReturnType<typeof setup>>) => { f.board.failWrite = attempt => attempt === 1; },
  config: async (f: Awaited<ReturnType<typeof setup>>) => {
    await chmod(join(f.root, "config"), 0o500);
    cleanups.push(() => chmod(join(f.root, "config"), 0o700));
  },
  setting: async (f: Awaited<ReturnType<typeof setup>>) => {
    const set = f.bb.storage.kv.set;
    f.bb.storage.kv.set = async () => { f.bb.storage.kv.set = set; throw new Error("settings down"); };
  },
  commit: async (f: Awaited<ReturnType<typeof setup>>) => hook(join(f.rules, ".git"), "pre-commit"),
  push: async (f: Awaited<ReturnType<typeof setup>>) => hook(f.remote, "pre-receive"),
  // Git has moved HEAD by the time this hook kills it.
  "killed commit": async (f: Awaited<ReturnType<typeof setup>>) => hook(join(f.rules, ".git"), "post-commit", "kill -9 $PPID"),
};

const causes = { catalog: "catalog down", config: "EACCES", setting: "settings down", commit: "Cannot commit", push: "Could not push to origin/main", "killed commit": "Cannot commit" };

it.each(Object.keys(failures) as (keyof typeof failures)[])("leaves every place as it was when the %s write of an add or a delete fails", async place => {
  const f = await setup();
  const before = await f.snapshot();
  await failures[place](f);
  await expect(f.add()).rejects.toThrow(causes[place]);
  expect(await f.snapshot()).toEqual(before);
  // The same failure again, now on a delete.
  f.board.writes = 0;
  if (place === "setting") await failures.setting(f);
  await expect(f.remove("review")).rejects.toThrow(causes[place]);
  expect(await f.snapshot()).toEqual(before);
});

it("names the place left changed when it cannot be put back", async () => {
  const f = await setup();
  await hook(f.remote, "pre-receive");
  f.board.failWrite = attempt => attempt === 2;
  await expect(f.add()).rejects.toThrow(/Could not push to origin\/main.*Left changed: the Work Board role catalog \(catalog down\)/s);
  expect((await f.config()).roles.security).toBeUndefined();
});

it("refuses a clone that is not at the remote tip, and a text that changed since it was read", async () => {
  const f = await setup();
  const { hash } = await f.read("review");
  const other = join(f.root, "other");
  git(f.root, "clone", "-q", f.remote, other);
  f.identity(other);
  await writeFile(join(other, "roles", "reviewer.md"), "Review v2.\n");
  git(other, "commit", "-qam", "Change the reviewer elsewhere");
  git(other, "push", "-q", "origin", "HEAD:main");
  await expect(f.rpc("roles.save", { role: "review", text: "Mine.\n", expected: hash })).rejects.toThrow("changed since you opened it");
  expect((await f.read("review")).text).toBe("Review v2.\n");

  await writeFile(join(f.rules, "roles", "reviewer.md"), "Uncommitted.\n");
  await expect(f.save("review", "Mine.\n")).rejects.toThrow("has uncommitted changes");
  expect(await readFile(join(f.rules, "roles", "reviewer.md"), "utf8")).toBe("Uncommitted.\n");

  git(f.rules, "commit", "-qam", "Not pushed");
  await expect(f.add()).rejects.toThrow("has commits that are not pushed");
  expect(f.board.writes).toBe(0);
  expect((await f.config()).roles.security).toBeUndefined();
});

it("lists the earlier texts of a role and restores one by saving it", async () => {
  const f = await setup();
  await f.save("review", "Review v2.\n");
  const { versions } = await f.rpc<{ versions: { commit: string; subject: string }[] }>("roles.history", { role: "review" });
  expect(versions.map(version => version.subject)).toEqual(["roles: edit review", "Start the rules"]);
  const old = await f.read("review", versions[1]!.commit);
  expect(old.text).toBe("Review v1.\n");
  await f.save("review", old.text);
  expect(git(f.remote, "show", "main:roles/reviewer.md")).toBe("Review v1.");
  await expect(f.read("review", "HEAD~1")).rejects.toThrow();
});

it("moves a role's builder text into its file on the first save, and gives a role without text its first file", async () => {
  const f = await setup();
  expect((await f.read("impl")).text).toBe("Implement the plan.");
  await f.save("impl", "Implement it well.\n");
  expect((await f.config()).roleRules).toEqual({ scout: "Collect facts." });
  expect(await f.roleFiles()).toMatchObject({ impl: "roles/impl.md" });
  expect(git(f.remote, "show", "main:roles/impl.md")).toBe("Implement it well.");

  expect((await f.read("qa")).text).toBe("");
  await f.save("qa", "Test it.\n");
  expect(await f.roleFiles()).toMatchObject({ qa: "roles/qa.md" });
  expect(git(f.remote, "show", "main:roles/qa.md")).toBe("Test it.");

  await writeFile(join(f.rules, "roles", "lead.md"), "Someone else's file.\n");
  const before = await f.snapshot();
  await expect(f.save("lead", "Lead.\n")).rejects.toThrow("roles/lead.md already exists and is not this role's file");
  expect(await f.snapshot()).toEqual(before);
  await expect(f.save("review", "  \n")).rejects.toThrow("Enter the role text");
  await expect(f.save("review", "x".repeat(40_000))).rejects.toThrow("over the");
});

it("deletes a role from every place, but not one a session works with, and keeps a shared file", async () => {
  const f = await setup();
  f.board.tasks = [1, 2, 3].map(n => ({ id: `task_${n}`, key: `EXA-${n}` }));
  const row = (threadId: string, role = "review", historicalLead = false) => ({ threadId, title: `${threadId} title`, role, historicalLead });
  f.board.threads = { task_1: [row("thr_archived"), row("thr_gone")], task_3: [row("thr_live")] };
  f.board.sessions = { thr_archived: "archived", thr_gone: "gone" };
  const before = await f.snapshot();
  expect(await f.remove("review")).toEqual({ blockedBy: [{ card: "EXA-3", threadId: "thr_live", title: "thr_live title" }] });
  expect(await f.snapshot()).toEqual(before);

  f.board.sessions.thr_live = "unreadable";
  await expect(f.remove("review")).rejects.toThrow("Cannot check the session thr_live on EXA-3");
  expect(await f.snapshot()).toEqual(before);

  f.board.sessions.thr_live = "archived";
  expect(await f.remove("review")).toEqual({ blockedBy: [] });
  expect(f.board.roles.map(role => role.key)).not.toContain("review");
  expect((await f.config()).roles.review).toBeUndefined();
  expect(await f.roleFiles()).not.toHaveProperty("review");
  expect(() => git(f.remote, "show", "main:roles/reviewer.md")).toThrow();

  await f.remove("critic");
  expect(git(f.remote, "show", "main:roles/critic.md")).toBe("Criticise.");
  expect(await f.roleFiles()).toEqual({ "plan-review": "roles/critic.md" });
  // A role with no file leaves the clone alone.
  const tip = f.tip();
  await f.remove("qa");
  expect(f.tip()).toBe(tip);
  expect((await f.list()).roles.map(role => role.key)).toEqual(["lead", "impl", "plan-review", "scout"]);
});

it("never edits or removes the root rules or the brief template as a role's text", async () => {
  const f = await setup();
  await writeFile(join(f.rules, "AGENTS.md"), "Root rules.\n");
  await writeFile(join(f.rules, "brief.md"), "Brief template.\n");
  await symlink("AGENTS.md", join(f.rules, "CLAUDE.md"));
  git(f.rules, "add", ".");
  git(f.rules, "commit", "-qm", "Add the project files");
  git(f.rules, "push", "-q", "origin", "HEAD:main");
  // The root rules are set through a link to the file the role names.
  await f.rpc("settings.write", { values: { sourceRootFile: "CLAUDE.md", templateFile: "brief.md", roleFiles: { review: "AGENTS.md", impl: "brief.md" } } });
  const tip = f.tip();
  await expect(f.save("review", "Mine.\n")).rejects.toThrow("AGENTS.md is the project's root rules file");
  await expect(f.save("impl", "Mine.\n")).rejects.toThrow("brief.md is the project's brief template");
  expect(f.tip()).toBe(tip);

  await f.remove("review");
  await f.remove("impl");
  expect(await f.roleFiles()).toEqual({});
  expect((await f.list()).roles.map(role => role.key)).not.toContain("review");
  expect(f.tip()).toBe(tip);
  expect(await readFile(join(f.rules, "AGENTS.md"), "utf8")).toBe("Root rules.\n");
  expect(await readFile(join(f.rules, "brief.md"), "utf8")).toBe("Brief template.\n");
});

it("keeps a file that another role names in another way", async () => {
  const f = await setup();
  await symlink("critic.md", join(f.rules, "roles", "alias.md"));
  // Where the disk ignores case, this is the reviewer's file too.
  const cased = existsSync(join(f.rules, "roles", "Reviewer.md")) ? "roles/Reviewer.md" : "roles/reviewer.md";
  await f.rpc("settings.write", { values: { roleFiles: { critic: "roles/critic.md", "plan-review": "roles/alias.md", review: "roles/reviewer.md", impl: cased } } });
  const tip = f.tip();
  await f.remove("critic");
  await f.remove("review");
  expect(f.tip()).toBe(tip);
  expect(await readFile(join(f.rules, "roles", "alias.md"), "utf8")).toBe("Criticise.\n");
  expect(await readFile(join(f.rules, "roles", "reviewer.md"), "utf8")).toBe("Review v1.\n");
});

it("keeps the builder's text in the history when it first saves a role, and restores it", async () => {
  const f = await setup();
  const versions = async () => (await f.rpc<{ versions: { commit: string; subject: string }[] }>("roles.history", { role: "impl" })).versions;
  const before = await f.snapshot();
  await hook(f.remote, "pre-receive");
  await expect(f.save("impl", "Implement it well.\n")).rejects.toThrow("Could not push");
  expect(await f.snapshot()).toEqual(before);
  await rm(join(f.remote, "hooks", "pre-receive"));
  // The second of the two commits fails: the first goes too.
  await hook(join(f.rules, ".git"), "pre-commit", `git show :roles/impl.md | grep -q well && exit 1\nexit 0`);
  await expect(f.save("impl", "Implement it well.\n")).rejects.toThrow("Cannot commit");
  expect(await f.snapshot()).toEqual(before);
  await rm(join(f.rules, ".git", "hooks", "pre-commit"));

  await f.save("impl", "Implement it well.\n");
  const [edited, original] = await versions();
  expect([edited!.subject, original!.subject]).toEqual(["roles: edit impl", "roles: impl text before the first edit"]);
  const old = await f.read("impl", original!.commit);
  expect(old.text).toBe("Implement the plan.");
  await f.save("impl", old.text);
  expect(git(f.remote, "show", "main:roles/impl.md")).toBe("Implement the plan.");
});

it("touches only the role's own file when its name reads as a Git pattern", async () => {
  const f = await setup();
  await writeFile(join(f.rules, "roles", "[qa].md"), "Test it.\n");
  git(f.rules, "add", ".");
  git(f.rules, "commit", "-qm", "Add the QA role");
  git(f.rules, "push", "-q", "origin", "HEAD:main");
  // As a pattern, `roles/[qa].md` also matches this local file.
  await writeFile(join(f.rules, "roles", "q.md"), "Local notes.\n");
  await f.rpc("settings.write", { values: { roleFiles: { qa: "roles/[qa].md" } } });
  const untouched = async () => {
    expect(await readFile(join(f.rules, "roles", "q.md"), "utf8")).toBe("Local notes.\n");
    expect(git(f.rules, "status", "--porcelain")).toBe("?? roles/q.md");
    expect(git(f.remote, "ls-tree", "--name-only", "main", "roles/")).not.toContain("roles/q.md");
  };
  await hook(f.remote, "pre-receive");
  await expect(f.save("qa", "Test all of it.\n")).rejects.toThrow("Could not push");
  await expect(f.remove("qa")).rejects.toThrow("Could not push");
  await untouched();
  expect(await readFile(join(f.rules, "roles", "[qa].md"), "utf8")).toBe("Test it.\n");
  await rm(join(f.remote, "hooks", "pre-receive"));
  await f.save("qa", "Test all of it.\n");
  await untouched();
  await f.remove("qa");
  await untouched();
});

it("leaves a deletion out of the history of a role added again", async () => {
  const f = await setup();
  await f.add();
  await f.remove("security");
  await f.add();
  const { versions } = await f.rpc<{ versions: { subject: string }[] }>("roles.history", { role: "security" });
  expect(versions.map(version => version.subject)).toEqual(["roles: add security", "roles: add security"]);
});

it("shows an untracked local role file where roles are read-only", async () => {
  const f = await setup({ roleWrites: false });
  await writeFile(join(f.rules, "roles", "local.md"), "Local text.\n");
  await f.rpc("settings.write", { values: { roleFiles: { qa: "roles/local.md" } } });
  expect((await f.read("qa")).text).toBe("Local text.\n");
});

it("refuses to add a reserved, taken or malformed key", async () => {
  const f = await setup();
  await expect(f.add("oracle")).rejects.toThrow("reserved");
  await expect(f.add("scout")).rejects.toThrow("already exists");
  await expect(f.add("Bad Key")).rejects.toThrow("lowercase letters");
});

it.each([
  ["role writes are off", { roleWrites: false }],
  ["role files are off", { rolesEnabled: false }],
  ["only Card mode and the bundled Work Board builder", { method: "instruction" }],
  ["only Card mode and the bundled Work Board builder", { script: "tools/spawn.py" }],
])("is read-only when %s (%o)", async (reason, options) => {
  const f = await setup(options);
  const answer = await f.list();
  expect(answer).toMatchObject({ editable: false, reason: expect.stringContaining(reason) });
  expect(answer.roles.map(role => role.key)).toContain("review");
  const before = await f.snapshot();
  await expect(f.add()).rejects.toThrow(`Read-only: ${reason}`);
  await expect(f.remove("review")).rejects.toThrow(`Read-only: ${reason}`);
  await expect(f.save("review", "Mine.\n")).rejects.toThrow(`Read-only: ${reason}`);
  expect(await f.snapshot()).toEqual(before);
});

it("lets another plugin read the roles but not change them", async () => {
  const f = await setup();
  const peer = { experimental_caller: { kind: "plugin", pluginId: "work-board" } } as const;
  expect(await f.rpc("roles.list", {}, peer)).toMatchObject({ editable: true });
  await expect(f.rpc("roles.save", { role: "review", text: "x", expected: "x" }, peer)).rejects.toThrow("not by a plugin");
  await expect(f.rpc("roles.add", { key: "security", label: "Security", text: "x", modelsFrom: "impl" }, peer)).rejects.toThrow("not by a plugin");
  await expect(f.rpc("roles.delete", { role: "review" }, peer)).rejects.toThrow("not by a plugin");
  expect(f.harness.registrations.experimental_publishedRpcMethods.map(entry => entry.method).filter(name => name.startsWith("roles."))).toEqual(["roles.list.v1", "roles.start.v1"]);
});

it("signs in with the Push account's token and clears other credential helpers", async () => {
  const f = await setup();
  const bin = join(f.root, "bin"), log = join(f.root, "git.log");
  await mkdir(bin);
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await writeFile(join(bin, "gh"), "#!/bin/sh\n[ \"$*\" = 'auth token --user example-user_corp' ] && echo token_example\n", { mode: 0o755 });
  await writeFile(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "TOKEN=$SPAWN_GATE_GH_TOKEN" "$@" END >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
  await f.rpc("config.set", { key: "rolePushAccount", value: "example-user_corp" });
  await f.save("review", "Signed in.\n");

  const calls = (await readFile(log, "utf8")).split("END\n").map(call => call.split("\n").filter(Boolean));
  const push = calls.find(call => call.includes("push"))!;
  expect(push[0]).toBe("TOKEN=token_example");
  expect(calls.find(call => call.includes("fetch"))![0]).toBe("TOKEN=token_example");
  expect(calls.find(call => call.includes("commit"))![0]).toBe("TOKEN=");
  // What git would answer a github.com prompt with, given the options of the push and an inherited helper.
  git(f.rules, "config", "credential.helper", "!echo password=inherited; echo username=inherited");
  const config = push.slice(3, push.indexOf("push"));
  const answer = execFileSync(realGit, ["-C", f.rules, ...config, "credential", "fill"], {
    input: "protocol=https\nhost=github.com\n\n", encoding: "utf8", env: { ...process.env, SPAWN_GATE_GH_TOKEN: "token_example", GIT_TERMINAL_PROMPT: "0" },
  });
  expect(answer).toContain("password=token_example");
  expect(answer).not.toContain("inherited");

  // A GitHub SSH origin is reached over HTTPS by the same calls; the configured URL stays.
  expect(calls.find(call => call.includes("fetch"))!.slice(3, 3 + config.length)).toEqual(config);
  for (const url of ["git@github.com:example/rules.git", "ssh://git@github.com/example/rules.git"]) {
    git(f.rules, "remote", "set-url", "origin", url);
    expect(git(f.rules, ...config, "remote", "get-url", "origin")).toBe("https://github.com/example/rules.git");
    expect(git(f.rules, ...config, "remote", "get-url", "--push", "origin")).toBe("https://github.com/example/rules.git");
    expect(git(f.rules, "config", "remote.origin.url")).toBe(url);
  }
  git(f.rules, "remote", "set-url", "origin", f.remote);

  await f.rpc("config.set", { key: "rolePushAccount", value: "missing" });
  await expect(f.save("review", "Never.\n")).rejects.toThrow("gh has no token for the account missing");
  await expect(f.rpc("config.set", { key: "rolePushAccount", value: "no spaces" })).rejects.toThrow();
});

it("accepts a Push account login with an underscore over RPC and the CLI, and refuses other characters", async () => {
  const f = await setup();
  const login = "example-user_corp";
  const cli = (value: string) => f.harness.behavior.runCli(["config", "set", "rolePushAccount", value, "--project", PROJECT]);
  expect(await f.rpc("config.set", { key: "rolePushAccount", value: login })).toEqual({ rolePushAccount: login });
  expect(JSON.parse((await cli(login)).stdout!)).toEqual({ rolePushAccount: login });
  expect(await f.rpc("settings.write", { values: { rolePushAccount: login } })).toMatchObject({ rolePushAccount: login });
  for (const value of ["no spaces", "example.user", "example@corp", "example/corp", "a".repeat(40)]) {
    await expect(f.rpc("config.set", { key: "rolePushAccount", value })).rejects.toThrow("rpc input validation failed");
    await expect(f.rpc("settings.write", { values: { rolePushAccount: value } })).rejects.toThrow("rpc input validation failed");
    expect((await cli(value)).exitCode).toBe(1);
  }
  expect(await f.rpc("config.get", { key: "rolePushAccount" })).toEqual({ rolePushAccount: login });
  expect(await f.rpc("config.set", { key: "rolePushAccount", value: "" })).toEqual({ rolePushAccount: "" });
});

it("stores the role settings from the CLI with their types", async () => {
  const f = await setup({ roleWrites: false });
  const set = async (key: string, value: string) => JSON.parse((await f.harness.behavior.runCli(["config", "set", key, value, "--project", PROJECT])).stdout!);
  expect(await set("roleWrites", "true")).toEqual({ roleWrites: true });
  expect(await set("rolePushAccount", "example")).toEqual({ rolePushAccount: "example" });
  expect((await f.harness.behavior.runCli(["config", "set", "roleWrites", "yes", "--project", PROJECT])).exitCode).toBe(1);
});

it("reads open cards four at a time, keeps their order, and changes nothing when a read fails or is cancelled", async () => {
  const f = await setup();
  const sessions = (count: number) => {
    f.board.tasks = Array.from({ length: count }, (_, i) => ({ id: `task_${i}`, key: `EXA-${i}` }));
    f.board.threads = Object.fromEntries(f.board.tasks.map((task, i) => [task.id, [{ threadId: `thr_${i}`, title: "Review", role: "review", historicalLead: false }]]));
  };
  sessions(50);
  let pending: (() => void)[] = [], peak = 0, reads = 0, steps = 0, done = false;
  f.board.readThreads = () => new Promise<void>(answer => { reads++; pending.push(answer); peak = Math.max(peak, pending.length); });
  // The first session's details stay unanswered for as long as any list is waiting.
  let release: (() => void) | undefined;
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === "thr_0") await new Promise<void>(answer => { release = answer; });
    return makeThreadResponse({ id: threadId, projectId: PROJECT });
  });
  const removal = f.remove("review").finally(() => { done = true; });
  while (!done) {
    await new Promise(resolve => setImmediate(resolve));
    // A step answers every list asked for so far, the latest first.
    if (pending.length) { steps++; for (const answer of pending.splice(0).reverse()) answer(); }
    else if (release) { release(); release = undefined; }
  }
  expect((await removal).blockedBy.map(row => row.card)).toEqual(f.board.tasks.map(task => task.key));
  expect({ reads, peak, steps }).toEqual({ reads: 50, peak: 4, steps: 13 });

  // Without a blocker a delete would go on, so a failed or cancelled read has to stop it.
  sessions(11);
  f.board.threads = {};
  const before = await f.snapshot();
  reads = 0;
  f.board.readThreads = async id => { reads++; if (id === "task_1") throw new Error("board down"); };
  await expect(f.remove("review")).rejects.toThrow("board down");
  expect(reads).toBeLessThan(11);
  expect(await f.snapshot()).toEqual(before);
  const controller = new AbortController();
  f.board.readThreads = async () => controller.abort();
  await expect(f.rpc("roles.delete", { role: "review" }, { signal: controller.signal })).rejects.toThrow();
  expect(await f.snapshot()).toEqual(before);
});

it("checks the branch once for each list of roles and notices a change at the next request", async () => {
  const f = await setup();
  await writeFile(join(f.rules, "ROOT.md"), "Root.\n");
  git(f.rules, "add", ".");
  git(f.rules, "commit", "-qm", "Add the root file");
  git(f.rules, "push", "-q", "origin", "HEAD:main");
  await f.rpc("settings.write", { values: { sourceRootFile: "ROOT.md", sourceEnabled: true,
    roleFiles: { review: "roles/reviewer.md", critic: "roles/critic.md", scout: "roles/missing.md", qa: "roles" } } });
  const bin = join(f.root, "bin"), log = join(f.root, "git.log");
  await mkdir(bin);
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await writeFile(join(bin, "git"), `#!/bin/sh\ncase "$*" in *--symbolic-full-name*) echo check >> '${log}';; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
  const checks = async () => {
    const lines = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
    await rm(log, { force: true });
    return lines.length;
  };
  /** The page's two requests: why each role file is unavailable, or null. */
  const page = async () => {
    const detail = await f.rpc<{ roles: { files: { role: string; reason: string | null }[] } }>("source.detail");
    expect(await checks()).toBe(1);
    const list = await f.list();
    expect(await checks()).toBe(1);
    const problems = Object.fromEntries(detail.roles.files.map(file => [file.role, file.reason]));
    expect(Object.fromEntries(list.roles.filter(role => role.file).map(role => [role.key, role.problem]))).toEqual(problems);
    return problems;
  };
  const broken = { scout: expect.stringContaining("cannot be read"), qa: expect.stringContaining("not a regular file") };
  const usable = { review: null, critic: null, ...broken };
  const all = (reason: string) => Object.fromEntries(["review", "critic", "scout", "qa"].map(role => [role, expect.stringContaining(reason)]));

  expect(await page()).toEqual(usable);
  git(f.rules, "checkout", "-q", "-b", "other");
  expect(await page()).toEqual(all("is on refs/heads/other, not main"));
  git(f.rules, "checkout", "-q", "--detach", "origin/main");
  expect(await page()).toEqual(usable);
  git(f.rules, "commit", "-q", "--allow-empty", "-m", "Local only");
  expect(await page()).toEqual(all("detached at a commit that is not on origin/main"));
  await writeFile(join(bin, "git"), `#!/bin/sh\ncase "$*" in *--symbolic-full-name*) echo check >> '${log}'; echo broken >&2; exit 128;; esac\nexec '${realGit}' "$@"\n`);
  expect(await page()).toEqual(all("git failed"));
});

type Pull = {
  number: number; head: string; base: string; state: "OPEN" | "CLOSED" | "MERGED"; fork?: boolean; autoMerge: Record<string, unknown> | null;
  mergeable: string; status: string; checks: Record<string, unknown>[]; endedAt: string | null; mergeCommit: string | null; oid: string | null;
};
const GITHUB = "https://github.com/example/rules.git";
const requiredCheck = [{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "rules-check" }] } }];
const passed = (name: string) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", annotations: { nodes: [] } });

/** The parts of GitHub that role editing calls, with real Git objects in the test's bare remote. */
function fakeGithub() {
  const hub = {
    remote: "", rules: requiredCheck as object[], classic: null as object | null, autoMergeAllowed: true, down: "", refuseAutoMerge: "",
    pulls: [] as Pull[], writes: [] as string[], commits: [] as any[],
    /** Fast-forwards main to the PR's head, as a squash merge of one commit does. */
    merge(number: number, at = new Date()) {
      const pull = hub.pulls.find(item => item.number === number)!;
      const oid = bare("rev-parse", `refs/heads/${pull.head}`);
      bare("update-ref", "refs/heads/main", oid);
      Object.assign(pull, { state: "MERGED", endedAt: at.toISOString(), mergeCommit: oid, oid });
    },
  };
  const bare = (...args: string[]) => git(hub.remote, ...args);
  const answer = (value: unknown) => ({ code: 0, out: JSON.stringify(value ?? null), err: "" });
  const refuse = (status: number, message: string) => ({ code: 1, out: JSON.stringify({ message }), err: `gh: ${message} (HTTP ${status})` });
  const exists = (ref: string) => { try { bare("rev-parse", "--verify", "--quiet", ref); return true; } catch { return false; } };
  const headOf = (pull: Pull) => pull.oid ?? bare("rev-parse", `refs/heads/${pull.head}`);
  const node = (pull: Pull) => ({
    number: pull.number, url: `https://github.com/example/rules/pull/${pull.number}`, state: pull.state, isCrossRepository: pull.fork ?? false,
    mergedAt: pull.state === "MERGED" ? pull.endedAt : null, closedAt: pull.endedAt, mergeCommit: pull.mergeCommit && { oid: pull.mergeCommit },
    headRefOid: headOf(pull), mergeable: pull.mergeable, mergeStateStatus: pull.status, autoMergeRequest: pull.autoMerge && { enabledAt: "now" },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: pull.checks } } } }] },
  });
  const graphql = (query: string, variables: any) => {
    if (query.includes("autoMergeAllowed")) return answer({ data: { repository: { autoMergeAllowed: hub.autoMergeAllowed, squashMergeAllowed: true, mergeCommitAllowed: true } } });
    if (query.includes("enablePullRequestAutoMerge")) {
      hub.writes.push("auto-merge");
      if (hub.refuseAutoMerge) return { code: 1, out: JSON.stringify({ errors: [{ message: hub.refuseAutoMerge }] }), err: `gh: ${hub.refuseAutoMerge}` };
      hub.pulls.find(pull => `PR_${pull.number}` === variables.input.pullRequestId)!.autoMerge = variables.input;
      return answer({ data: {} });
    }
    if (query.includes("mergePullRequest")) {
      hub.merge(Number(variables.input.pullRequestId.slice(3)));
      return answer({ data: {} });
    }
    const repository = Object.fromEntries(Object.keys(variables).filter(key => /^h\d+$/.test(key)).map(key => [`f${key.slice(1)}`, {
      nodes: hub.pulls.filter(pull => pull.head === variables[key] && pull.base === variables.base).sort((a, b) => b.number - a.number).map(node),
    }]));
    return answer({ data: { repository } });
  };
  const gh: Gh = async (args, options) => {
    if (args[0] === "auth") return { code: 0, out: "token_example\n", err: "" };
    const [, path = "", , method = "GET"] = args, body = options?.input ? JSON.parse(options.input) : undefined;
    const url = new URL(path, "https://api.example.test/"), route = decodeURIComponent(url.pathname.replace(/^\/(repos\/example\/rules\/)?/, ""));
    if (hub.down && route.startsWith(hub.down)) return refuse(502, "Server Error");
    if (route === "graphql") return graphql(body.query, body.variables);
    if (method !== "GET") hub.writes.push(`${method} ${route}`);
    if (route === "rules/branches/main") return answer(hub.rules);
    if (route === "branches/main/protection") return hub.classic ? answer(hub.classic) : refuse(404, "Branch not protected");
    if (route === "user") return answer({ id: 7, login: "owner" });
    if (route === "git/ref/heads/main") return answer({ object: { sha: bare("rev-parse", "main") } });
    if (route.startsWith("contents/")) {
      const spec = `${url.searchParams.get("ref")}:${route.slice("contents/".length)}`;
      if (!exists(spec)) return refuse(404, "Not Found");
      return answer({ type: "file", encoding: "base64", content: execFileSync("git", ["show", spec], { cwd: hub.remote }).toString("base64") });
    }
    if (route === "git/trees") {
      const env = { ...process.env, GIT_INDEX_FILE: join(hub.remote, "fake-index") };
      const run = (command: string[], input?: string) => execFileSync("git", command, { cwd: hub.remote, env, encoding: "utf8", input }).trim();
      run(["read-tree", body.base_tree]);
      const [entry] = body.tree;
      run(["update-index", "--add", "--cacheinfo", `${entry.mode},${run(["hash-object", "-w", "--stdin"], entry.content)},${entry.path}`]);
      return answer({ sha: run(["write-tree"]) });
    }
    if (route === "git/commits") {
      hub.commits.push(body);
      const env = { ...process.env, GIT_AUTHOR_NAME: body.author.name, GIT_AUTHOR_EMAIL: body.author.email, GIT_COMMITTER_NAME: body.committer.name, GIT_COMMITTER_EMAIL: body.committer.email };
      return answer({ sha: execFileSync("git", ["commit-tree", body.tree, "-p", body.parents[0], "-m", body.message], { cwd: hub.remote, env, encoding: "utf8" }).trim() });
    }
    if (route.startsWith("git/commits/")) return answer({ tree: { sha: bare("rev-parse", `${route.slice("git/commits/".length)}^{tree}`) } });
    if (route === "git/refs") { bare("update-ref", body.ref, body.sha); return answer({}); }
    if (route.startsWith("git/refs/")) {
      const ref = route.slice("git/".length);
      if (!exists(ref)) return refuse(422, "Reference does not exist");
      bare("update-ref", ...(method === "DELETE" ? ["-d", ref] : [ref, body.sha]));
      return answer({});
    }
    if (route === "pulls" && method === "GET") {
      const head = url.searchParams.get("head")!.split(":")[1];
      return answer(hub.pulls.filter(pull => pull.head === head && pull.state === "OPEN" && !pull.fork)
        .map(pull => ({ number: pull.number, node_id: `PR_${pull.number}`, auto_merge: pull.autoMerge })));
    }
    if (route === "pulls") {
      const number = hub.pulls.length + 1;
      hub.pulls.push({ number, head: body.head, base: body.base, state: "OPEN", autoMerge: null, mergeable: "MERGEABLE", status: "BLOCKED", checks: [], endedAt: null, mergeCommit: null, oid: null });
      return answer({ number, node_id: `PR_${number}`, auto_merge: null });
    }
    if (route.startsWith("pulls/")) {
      const pull = hub.pulls.find(item => item.number === Number(route.slice("pulls/".length)))!;
      Object.assign(pull, { state: "CLOSED", endedAt: new Date().toISOString(), oid: headOf(pull) });
      return answer({});
    }
    throw new Error(`Unexpected gh ${method} ${route}`);
  };
  return { hub, gh };
}

/** A project whose rules folder has a GitHub origin and fetches from the local remote. */
async function prSetup(options: { method?: string; sourceAllowSync?: boolean; account?: string } = {}) {
  const { hub, gh } = fakeGithub();
  const f = await setup({ gh, method: options.method ?? "card" });
  hub.remote = f.remote;
  await writeFile(join(f.rules, "ROOT.md"), "Root.\n");
  git(f.rules, "add", ".");
  git(f.rules, "commit", "-qm", "Add the root file");
  git(f.rules, "push", "-q", "origin", "HEAD:main");
  git(f.rules, "config", "remote.origin.url", GITHUB);
  git(f.rules, "config", `url.${f.remote}.insteadOf`, GITHUB);
  await f.rpc("settings.write", { values: { sourceRootFile: "ROOT.md", sourceEnabled: true, sourceAllowSync: options.sourceAllowSync ?? true,
    ...(options.account ? { rolePushAccount: options.account } : {}) } });
  const folder = () => ({ head: git(f.rules, "rev-parse", "HEAD"), status: git(f.rules, "status", "--porcelain"), text: execFileSync("cat", [join(f.rules, "roles", "reviewer.md")], { encoding: "utf8" }) });
  const read = (role = "review") => f.rpc<{ text: string; hash: string; pending?: { number: number; text: string } }>("roles.read", { role });
  const role = async (key = "review") => (await f.list()).roles.find(item => item.key === key)!;
  const branch = editBranch("main", "roles/reviewer.md");
  return { ...f, hub, folder, read, role, branch };
}

it("edits only the text of roles that have a file in Card mode, with a direct push", async () => {
  const f = await setup({ method: "card" });
  expect(await f.list()).toMatchObject({ editable: true, cardMode: true, pullRequests: false });
  await f.save("review", "Review v2.\n");
  expect(git(f.remote, "show", "main:roles/reviewer.md")).toBe("Review v2.");
  const { versions, keepNewest } = await f.rpc<{ versions: { commit: string }[]; keepNewest: boolean }>("roles.history", { role: "review" });
  expect(keepNewest).toBe(false);
  await f.save("review", (await f.read("review", versions[1]!.commit)).text);
  expect(git(f.remote, "show", "main:roles/reviewer.md")).toBe("Review v1.");
  const before = await f.snapshot();
  await expect(f.save("impl", "Implement.\n")).rejects.toThrow("The role impl has no file");
  await expect(f.add()).rejects.toThrow("only with the bundled Work Board builder in Script mode");
  await expect(f.remove("review")).rejects.toThrow("only with the bundled Work Board builder in Script mode");
  expect(await f.snapshot()).toEqual(before);
});

it("saves through a one-file pull request, leaves the folder alone, and brings the merged text into it", { timeout: 30_000 }, async () => {
  const f = await prSetup();
  const folder = f.folder(), main = f.tip();
  expect(await f.list()).toMatchObject({ editable: true, pullRequests: true, branch: "main" });
  await f.save("review", "Review v2.\n");
  expect(f.tip()).toBe(main);
  expect(f.folder()).toEqual(folder);
  expect(git(f.remote, "diff", "--name-only", "main", f.branch)).toBe("roles/reviewer.md");
  expect(git(f.remote, "log", "-1", "--format=%ae %ce %s", f.branch)).toBe("7+owner@users.noreply.github.com 7+owner@users.noreply.github.com roles: edit review");
  expect(f.hub.pulls).toMatchObject([{ head: f.branch, base: "main" }]);
  expect(f.hub.pulls[0]!.autoMerge).toEqual({ pullRequestId: "PR_1", mergeMethod: "SQUASH", expectedHeadOid: git(f.remote, "rev-parse", f.branch) });
  expect((await f.role()).pr).toMatchObject({ number: 1, state: "checking", autoMerge: true });
  expect(await f.read()).toMatchObject({ text: "Review v1.\n", pending: { number: 1, text: "Review v2.\n" } });

  // A second save moves the same branch and PR.
  await f.save("review", "Review v3.\n");
  expect(f.hub.pulls).toHaveLength(1);
  expect((await f.read()).pending!.text).toBe("Review v3.\n");

  f.hub.merge(1);
  expect((await f.role())).toMatchObject({ length: 11, pr: { state: "merged" } });
  expect(f.folder()).toEqual({ head: f.tip(), status: "", text: "Review v3.\n" });
  const after = await f.read();
  expect(after).toMatchObject({ text: "Review v3.\n" });
  expect(after.pending).toBeUndefined();
});

it("shows what holds a pull request, and ignores a fork's and an old one", { timeout: 30_000 }, async () => {
  const f = await prSetup();
  await f.save("review", "Review v2.\n");
  const pull = f.hub.pulls[0]!, pr = async () => (await f.role()).pr;
  const failed = { __typename: "CheckRun", name: "rules-check", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://example.test/run", title: "Check failed", summary: null,
    annotations: { nodes: [
      { path: ".github", message: "Process completed with exit code 1.", annotationLevel: "FAILURE", location: { start: { line: 1 } } },
      { path: "docs/index.md", message: "No such heading.", annotationLevel: "FAILURE", location: { start: { line: 3 } } },
    ] } };
  pull.checks = [failed];
  expect(await pr()).toMatchObject({ state: "failed", check: "rules-check", detail: ["docs/index.md:3 No such heading."], checkUrl: "https://example.test/run" });
  pull.checks = [{ __typename: "StatusContext", context: "rules-check", state: "FAILURE", targetUrl: null, description: "Lint failed" }];
  expect(await pr()).toMatchObject({ state: "failed", detail: ["Lint failed"] });
  // A check that is not required does not stop the merge.
  pull.checks = [passed("rules-check"), { ...failed, name: "optional" }];
  pull.status = "BLOCKED";
  expect(await pr()).toMatchObject({ state: "waiting", autoMerge: true });
  pull.status = "BEHIND";
  expect(await pr()).toMatchObject({ state: "behind" });
  pull.mergeable = "CONFLICTING";
  expect(await pr()).toMatchObject({ state: "conflict" });
  Object.assign(pull, { mergeable: "MERGEABLE", status: "BLOCKED", checks: [], autoMerge: null });
  expect(await pr()).toMatchObject({ state: "waiting", autoMerge: false });

  f.hub.pulls.push({ ...pull, number: 2, fork: true });
  expect(await pr()).toMatchObject({ number: 1 });
  Object.assign(pull, { state: "CLOSED", endedAt: new Date().toISOString(), oid: git(f.remote, "rev-parse", f.branch) });
  expect(await pr()).toMatchObject({ number: 1, state: "closed" });
  expect((await f.read()).pending).toBeUndefined();
  pull.endedAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
  expect(await pr()).toBeNull();
});

it("keeps the branch and the folder as they were when a save is refused, and drops an edit on request", { timeout: 30_000 }, async () => {
  const f = await prSetup();
  const folder = f.folder(), { hash } = await f.read();
  const save = (text: string, expected = hash) => f.rpc("roles.save", { role: "review", text, expected });
  f.hub.autoMergeAllowed = false;
  await expect(save("Mine.\n")).rejects.toThrow(`"Allow auto-merge" is off for example/rules`);
  f.hub.autoMergeAllowed = true;
  await expect(save("  \n")).rejects.toThrow("Enter the role text");
  expect(f.hub.writes).toEqual([]);

  await save("Mine.\n");
  expect(f.hub.pulls).toHaveLength(1);
  // Dropping the edit: the current text again closes the PR and removes its branch.
  await save("Review v1.\n");
  expect(f.hub.pulls[0]!.state).toBe("CLOSED");
  expect(() => git(f.remote, "rev-parse", "--verify", f.branch)).toThrow();
  expect(f.folder()).toEqual(folder);

  // The file changes on the branch while the dialog is open.
  const other = join(f.root, "other");
  git(f.root, "clone", "-q", f.remote, other);
  f.identity(other);
  await writeFile(join(other, "roles", "reviewer.md"), "Theirs.\n");
  git(other, "commit", "-qam", "Change the reviewer elsewhere");
  git(other, "push", "-q", "origin", "HEAD:main");
  await expect(save("Mine.\n")).rejects.toThrow("changed since you opened it");
  expect((await f.read()).text).toBe("Theirs.\n");
  expect(f.folder()).toEqual(folder);
});

it("merges at once when GitHub has nothing to wait for", { timeout: 30_000 }, async () => {
  const f = await prSetup();
  f.hub.refuseAutoMerge = "Pull request Pull request is in clean status";
  await f.save("review", "Review v2.\n");
  expect(git(f.remote, "show", "main:roles/reviewer.md")).toBe("Review v2.");
  f.hub.refuseAutoMerge = "Protected branch rules not configured";
  await f.save("review", "Review v3.\n");
  expect((await f.role()).pr).toMatchObject({ number: 2, state: "waiting", autoMerge: false });
});

it("refuses adding, deleting and a first file where the branch takes only pull requests", { timeout: 30_000 }, async () => {
  const f = await prSetup({ method: "script" });
  expect(await f.list()).toMatchObject({ editable: true, cardMode: false, pullRequests: true });
  const before = await f.snapshot();
  await expect(f.add()).rejects.toThrow("main accepts only pull requests, so roles cannot be added or deleted here");
  await expect(f.remove("review")).rejects.toThrow("roles cannot be added or deleted here");
  await expect(f.save("impl", "Implement.\n")).rejects.toThrow("The role impl has no file");
  expect(await f.snapshot()).toEqual(before);
  expect(f.hub.writes).toEqual([]);
});

it("is read-only where the folder would never get the merged text", { timeout: 30_000 }, async () => {
  const f = await prSetup({ sourceAllowSync: false });
  const reason = "main accepts only pull requests, and Update from the server is off";
  expect(await f.list()).toMatchObject({ editable: false, reason: expect.stringContaining(reason) });
  await expect(f.save("review", "Mine.\n")).rejects.toThrow(`Read-only: ${reason}`);
  expect(f.hub.writes).toEqual([]);
});

it.each([
  ["a ruleset", { rules: requiredCheck, classic: null }, true],
  ["classic protection", { rules: [], classic: { required_status_checks: { contexts: ["rules-check"] } } }, true],
  ["neither", { rules: [{ type: "deletion" }], classic: null }, false],
])("finds a branch that takes only pull requests from %s", async (_name, branch, pullRequests) => {
  const f = await prSetup();
  Object.assign(f.hub, branch);
  expect(await f.list()).toMatchObject({ editable: true, pullRequests });
});

it("counts an unreadable branch as direct push without a Push account, and refuses with one", { timeout: 30_000 }, async () => {
  const f = await prSetup();
  f.hub.down = "rules/";
  expect(await f.list()).toMatchObject({ editable: true, pullRequests: false });
  await f.rpc("config.set", { key: "rolePushAccount", value: "example" });
  expect(await f.list()).toMatchObject({ editable: false, reason: "the rules of the branch main cannot be read: Server Error" });
  await expect(f.save("review", "Mine.\n")).rejects.toThrow("Read-only: the rules of the branch main cannot be read: Server Error");
});
