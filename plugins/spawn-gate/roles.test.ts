import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import type { RoleList } from "./roles";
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

async function setup({ rolesEnabled = true, roleWrites = true, method = "script", script = workBoardBuilderPath } = {}) {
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
  await plugin(bb);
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
  ["only projects that launch with the bundled Work Board builder", { method: "card" }],
  ["only projects that launch with the bundled Work Board builder", { script: "tools/spawn.py" }],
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
  await writeFile(join(bin, "gh"), "#!/bin/sh\n[ \"$*\" = 'auth token --user example' ] && echo token_example\n", { mode: 0o755 });
  await writeFile(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "TOKEN=$SPAWN_GATE_GH_TOKEN" "$@" END >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
  await f.rpc("config.set", { key: "rolePushAccount", value: "example" });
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
