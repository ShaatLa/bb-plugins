import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import matter from "gray-matter";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { GRACE_MS, OWN_SKILL, ROOT_CAP, githubHttps, httpsOrigin, httpsReadArgs, httpsReadEnv, makeReadDir, neutralHttps, newSyncState, prepEnv, realProbes, runGit, scanSkill, sourceGet, usableReadBase, type GitResult, type Limits, type Probes } from "./rules-core";

/** The paths the plugin read and listed, so a case can count them. */
const fsSeen = vi.hoisted(() => ({ files: [] as string[], dirs: [] as string[] }));
vi.mock("node:fs", async original => {
  const fs = await original() as typeof import("node:fs");
  const noting = <T extends (...args: any[]) => any>(into: string[], call: T) => ((...args: any[]) => { into.push(String(args[0])); return call(...args); }) as T;
  return { ...fs, readFileSync: noting(fsSeen.files, fs.readFileSync), readdirSync: noting(fsSeen.dirs, fs.readdirSync) };
});

const dirs: string[] = [], cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const tmp = () => { const d = mkdtempSync(join(tmpdir(), "rules-test-")); dirs.push(d); return d; };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const SETTLE = 50; // real gap so that a later change has a measurably later ctime
const fm = (name: string, description: string | null = "A test skill.") => `---\nname: ${name}\n${description === null ? "" : `description: ${description}\n`}---\n\nBody.\n`;
const skillDir = (clone: string, name: string) => join(clone, ".bb/skills", name);
function writeSkill(clone: string, name: string, content = fm(name)) { mkdirSync(skillDir(clone, name), { recursive: true }); writeFileSync(join(skillDir(clone, name), "SKILL.md"), content); }
/** A git clone on `main` with a root file, `origin/main` at the same commit, and the given skills. */
function makeClone(root = "Root marker A. See [more](docs/more.md).\n", skills: string[] = []) {
  const clone = tmp();
  git(clone, "init", "-q", "-b", "main");
  writeFileSync(join(clone, "ROOT.md"), root);
  for (const s of skills) writeSkill(clone, s);
  git(clone, "add", "-A"); git(clone, "commit", "-q", "-m", "init");
  git(clone, "update-ref", "refs/remotes/origin/main", "HEAD");
  return clone;
}

const sourceKeys: Record<string, string> = { clonePath: "sourceClonePath", branch: "sourceBranch", rootFile: "sourceRootFile", skillsDir: "sourceSkillsDir", enabled: "sourceEnabled", allowSync: "sourceAllowSync" };

/** Spawn Gate with its own source, driven through short field names. */
async function setup(probes?: Probes, limits?: Partial<Limits>, graceMs?: number) {
  const linkedDir = join(tmp(), "linked-skills");
  let clock = Date.now();
  const projects = new Set<string>();
  const host = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"], sdk: { projects: { list: async () => [...projects].map(id => ({ id, name: id })) } } });
  host.harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  await plugin(host.bb, { now: () => clock, linkedDir, probes, limits, graceMs });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const reg = host.harness.registrations;
  const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input) as Promise<any>;
  const rpc = async (method: string, input: any): Promise<any> => {
    projects.add(input.projectId);
    if (method === "config.get") {
      const key = input.key && sourceKeys[input.key];
      const values = await call(method, { projectId: input.projectId, ...(key ? { key } : {}) });
      return key ? values[key] : Object.fromEntries(Object.entries(sourceKeys).map(([name, key]) => [name, values[key]]));
    }
    if (method === "check") return JSON.parse((await host.harness.behavior.runCli(["check", "--project", input.projectId, "--json"])).stdout!);
    if (method === "status.detail") return (await call("source.detail", input)).detail;
    return call(method, input);
  };
  const set = async (projectId: string, key: string, value: unknown) => {
    projects.add(projectId);
    return (await call("config.set", { projectId, key: sourceKeys[key], value }))[sourceKeys[key]!];
  };
  const configure = async (projectId: string, c: { clonePath: string; enabled?: boolean; rootFile?: string }) => {
    await set(projectId, "clonePath", c.clonePath); await set(projectId, "branch", "main"); await set(projectId, "rootFile", c.rootFile ?? "ROOT.md");
    if (c.enabled !== false) await set(projectId, "enabled", true);
  };
  return {
    host, linkedDir, projects, rpc, set, configure,
    setClock: (ms: number) => { clock = ms; },
    old: () => { clock = Date.now() + 60_000; },
    /** The clock where `ctime` has aged GRACE - 1 ms: anything changed at or after it is still inside the grace period. */
    justInside: (ctimeMs: number) => { clock = ctimeMs + GRACE_MS - 1; },
    advance: (ms: number) => { clock += ms; },
    instructions: (projectId: string) => reg.instructionProvider!({ threadId: "thr_example", projectId }),
    skills: (projectId: string) => reg.agentConfigurationProvider!({ project: { id: projectId } } as never).skills,
  };
}

it("gives a folder with every skip reason its root text, skills and reasons", async () => {
  const h = await setup(undefined, undefined, 1000);
  const clone = makeClone("Project rules fixture.\n", ["good", "recent"]), other = makeClone("r");
  writeSkill(clone, "broken", fm("broken", null));
  await h.configure("proj_example", { clonePath: clone });
  await h.configure("proj_other", { clonePath: other });
  writeSkill(clone, "shared"); writeSkill(other, "shared");
  await h.set("proj_example", "skillsDir", ".bb/skills"); // links what is valid now
  await sleep(1100);
  writeFileSync(join(skillDir(clone, "recent"), "SKILL.md"), fm("recent", "Rewritten."));
  h.setClock(Math.ceil(lstatSync(join(skillDir(clone, "recent"), "SKILL.md")).ctimeMs) + 400);
  writeSkill(clone, "unlinked");

  const rootPath = join(clone, "ROOT.md");
  expect(h.instructions("proj_example")).toBe(`Project process root, read from ${rootPath} on branch main. Relative links in it resolve from ${clone}.\n\nProject rules fixture.\n`);
  const report = await h.rpc("check", { projectId: "proj_example" });
  expect(report.source).toEqual({ ok: true, rootPath, rootLength: 23, cap: ROOT_CAP, branch: "main" });
  expect(report.skills).toEqual({ selectable: ["good"], moreSkipped: 0, skipped: [
    { name: "broken", reason: "invalid: description is missing or over 1,024 characters" },
    { name: "recent", reason: "changed 0 s ago, waits 1 s" },
    { name: "shared", reason: "also a skill of another enabled project (proj_other)" },
    { name: "unlinked", reason: "not linked yet" },
  ] });
  expect(h.skills("proj_example")).toEqual([OWN_SKILL, "good"]);
});

it("reserves the name of the bundled skill, which stays selected", async () => {
  const h = await setup(), clone = makeClone("r", ["alpha", OWN_SKILL]);
  await h.configure("proj_example", { clonePath: clone });
  h.old();
  expect(h.skills("proj_example")).toEqual([OWN_SKILL, "alpha"]);
  expect(readdirSync(h.linkedDir)).toEqual(["alpha"]);
  expect((await h.rpc("check", { projectId: "proj_example" })).skills.skipped).toEqual([{ name: OWN_SKILL, reason: "reserved for the plugin's own skill" }]);
});

it("injects the header and the root for an enabled project only", async () => {
  const h = await setup(), clone = makeClone();
  await h.configure("proj_example", { clonePath: clone });
  await h.configure("proj_disabled", { clonePath: clone, enabled: false });
  const text = h.instructions("proj_example")!;
  expect(text).toBe(`Project process root, read from ${join(clone, "ROOT.md")} on branch main. Relative links in it resolve from ${clone}.\n\nRoot marker A. See [more](docs/more.md).\n`);
  expect(h.instructions("proj_other")).toBeNull();
  expect(h.instructions("proj_disabled")).toBeNull();
});

it("injects a root of exactly 4,096 characters and refuses one of 4,097 without cutting it", async () => {
  const h = await setup(), exact = makeClone("x".repeat(ROOT_CAP)), over = makeClone("y".repeat(ROOT_CAP + 1)), missing = makeClone();
  await h.configure("proj_exact", { clonePath: exact });
  await h.configure("proj_over", { clonePath: over });
  await h.configure("proj_missing", { clonePath: missing, rootFile: "NOPE.md" });
  expect(h.instructions("proj_exact")).toContain("x".repeat(ROOT_CAP));
  const notice = h.instructions("proj_over")!;
  expect(notice).toBe(`The project process root was not injected: ${join(over, "ROOT.md")} is 4,097 characters, over the 4,096 limit.`);
  expect(notice).not.toContain("yyy");
  expect(h.instructions("proj_missing")).toMatch(/^The project process root was not injected: .*NOPE\.md cannot be read\.$/);
});

it("checks the branch identity against real git repositories", async () => {
  const h = await setup(), base = makeClone();
  const state = async (clone: string, id: string) => { await h.configure(id, { clonePath: clone }); return h.instructions(id)!.startsWith("Project process root"); };
  expect(await state(base, "p_attached")).toBe(true);

  const other = makeClone(); git(other, "checkout", "-q", "-b", "other"); // same commit, an ancestor of main
  expect(await state(other, "p_other")).toBe(false);
  expect(h.instructions("p_other")).toContain("refs/heads/other, not main");

  const atOrigin = makeClone(); git(atOrigin, "checkout", "-q", "--detach", "origin/main");
  expect(await state(atOrigin, "p_detached")).toBe(true);

  const behind = makeClone(); git(behind, "checkout", "-q", "--detach", "HEAD");
  writeFileSync(join(behind, "more.txt"), "more"); git(behind, "add", "-A"); git(behind, "commit", "-q", "-m", "two");
  git(behind, "update-ref", "refs/remotes/origin/main", "HEAD"); git(behind, "checkout", "-q", "--detach", "HEAD~1");
  expect(await state(behind, "p_behind")).toBe(true);

  const unrelated = makeClone(); git(unrelated, "checkout", "-q", "--orphan", "lone"); writeFileSync(join(unrelated, "ROOT.md"), "lone");
  git(unrelated, "add", "-A"); git(unrelated, "commit", "-q", "-m", "lone"); git(unrelated, "checkout", "-q", "--detach", "HEAD");
  expect(await state(unrelated, "p_unrelated")).toBe(false);
  expect(h.instructions("p_unrelated")).toContain("not on origin/main");

  const linked = join(tmp(), "wt"); git(base, "worktree", "add", "-q", "--detach", linked, "origin/main");
  expect(await state(linked, "p_linked")).toBe(true);
});

it("selects only the plugin's own skill when the source status fails", async () => {
  const h = await setup();
  const wrong = makeClone("r", ["alpha"]); git(wrong, "checkout", "-q", "-b", "other");
  const over = makeClone("z".repeat(ROOT_CAP + 1), ["beta"]), missing = makeClone("r", ["gamma"]);
  await h.configure("p_wrong", { clonePath: wrong }); await h.configure("p_over", { clonePath: over }); await h.configure("p_missing", { clonePath: missing, rootFile: "NOPE.md" });
  h.old();
  for (const id of ["p_wrong", "p_over", "p_missing", "p_unconfigured"]) expect(h.skills(id)).toEqual([OWN_SKILL]);
  expect((await h.rpc("check", { projectId: "p_over" })).skills.selectable).toEqual([]);
});

it("selects a valid skill of the configured project after the grace period, never for another project", async () => {
  const h = await setup(), clone = makeClone("r", ["alpha"]);
  await h.configure("proj_example", { clonePath: clone });
  expect(h.skills("proj_example")).toEqual([OWN_SKILL]); // linked just now
  expect(lstatSync(join(h.linkedDir, "alpha")).isSymbolicLink()).toBe(true);
  h.old();
  expect(h.skills("proj_example")).toEqual([OWN_SKILL, "alpha"]);
  expect(h.skills("proj_other")).toEqual([OWN_SKILL]);
});

it("keeps a skill restored with backdated mtimes waiting until its ctime is older than the grace period", async () => {
  const h = await setup(), clone = makeClone("r", ["alpha"]);
  await h.configure("proj_example", { clonePath: clone });
  h.old(); expect(h.skills("proj_example")).toContain("alpha");
  writeSkill(clone, "beta"); const hour = new Date(Date.now() - 3_600_000);
  utimesSync(join(skillDir(clone, "beta"), "SKILL.md"), hour, hour); utimesSync(skillDir(clone, "beta"), hour, hour);
  h.skills("proj_example"); // links beta
  h.setClock(Date.now());
  expect(h.skills("proj_example")).toEqual([OWN_SKILL]); // alpha's tree and link are also fresh now only because the clock was reset
  h.old();
  expect(h.skills("proj_example")).toEqual([OWN_SKILL, "alpha", "beta"]);
});

it("links and selects no invalid skill", async () => {
  const h = await setup(), clone = makeClone("r", ["good"]);
  writeSkill(clone, "mismatch", fm("other-name"));
  writeSkill(clone, "nodesc", fm("nodesc", null));
  writeSkill(clone, "badyaml", "---\nname: badyaml\ndescription: ok\nextra: [unclosed\n---\n");
  writeSkill(clone, "inner"); symlinkSync("SKILL.md", join(skillDir(clone, "inner"), "alias.md"));
  writeSkill(clone, "Bad_Name", fm("Bad_Name"));
  await h.configure("proj_example", { clonePath: clone });
  h.old(); h.skills("proj_example"); h.old();
  expect(h.skills("proj_example")).toEqual([OWN_SKILL, "good"]);
  expect(readdirSync(h.linkedDir)).toEqual(["good"]);
  const check = await h.rpc("check", { projectId: "proj_example" });
  expect(check.skills.skipped.map((s: { name: string }) => s.name).sort()).toEqual(["Bad_Name", "badyaml", "inner", "mismatch", "nodesc"]);
});

it("drops a stale skill without hiding the others, and skips one rewritten inside the grace period", async () => {
  const h = await setup(), clone = makeClone("r", ["a", "b", "c"]);
  await h.configure("proj_example", { clonePath: clone });
  h.old(); expect(h.skills("proj_example")).toEqual([OWN_SKILL, "a", "b", "c"]);
  rmSync(skillDir(clone, "b"), { recursive: true });
  expect(h.skills("proj_example")).toEqual([OWN_SKILL, "a", "c"]);
  writeFileSync(join(skillDir(clone, "c"), "SKILL.md"), fm("c", "")); // now invalid
  expect(h.skills("proj_example")).toEqual([OWN_SKILL, "a"]);
  writeFileSync(join(skillDir(clone, "c"), "SKILL.md"), fm("c"));
  await sleep(SETTLE);
  const t0 = Date.now(); writeFileSync(join(skillDir(clone, "a"), "SKILL.md"), fm("a", "Rewritten."));
  h.setClock(t0 + GRACE_MS - 11);
  expect(h.skills("proj_example")).toEqual([OWN_SKILL]); // a rewritten just now, c rewritten before it but still inside too
  h.old();
  expect(h.skills("proj_example")).toEqual([OWN_SKILL, "a", "c"]);
});

it("never selects a name the server could not have listed when the resolution began", async () => {
  const h = await setup(), clone = makeClone("r", ["keep", "gone"]);
  writeSkill(clone, "bad", fm("bad", null));
  await h.configure("proj_example", { clonePath: clone });
  h.old(); h.skills("proj_example");
  await sleep(SETTLE);
  const t0 = Date.now();
  // What the server lists for resolution B: linked skills whose SKILL.md names itself.
  const listing = new Set(readdirSync(h.linkedDir).filter(n => { try { return matter(readFileSync(join(h.linkedDir, n, "SKILL.md"), "utf8")).data.name === n; } catch { return false; } }));
  expect([...listing]).toEqual(["gone", "keep"]);
  // Resolution A runs between B's listing and B's configure.
  writeSkill(clone, "fresh");                                     // (a) a new link is created ...
  rmSync(skillDir(clone, "gone"), { recursive: true });           //     ... and a stale one removed
  writeSkill(clone, "bad", fm("bad"));                            // (b) an invalid skill becomes valid
  writeSkill(clone, "restored"); const hour = new Date(t0 - 3_600_000);
  utimesSync(join(skillDir(clone, "restored"), "SKILL.md"), hour, hour); // (c) restored with old mtimes
  h.setClock(t0 + GRACE_MS - 11); h.skills("proj_example");        // A
  h.setClock(t0 + GRACE_MS - 11);
  const selected = h.skills("proj_example").filter(n => n !== OWN_SKILL);                     // B
  expect(selected).toEqual(["keep"]);
  for (const n of selected) expect(listing.has(n)).toBe(true);
});

it("selects a clashing name for neither project, whatever the order, and refuses to enable into a clash", async () => {
  for (const order of [["proj_one", "proj_two"], ["proj_two", "proj_one"]]) {
    const h = await setup(), clones: Record<string, string> = { proj_one: makeClone("r", ["only-one"]), proj_two: makeClone("r", ["only-two"]) };
    for (const id of order) await h.configure(id, { clonePath: clones[id]! });
    writeSkill(clones.proj_one!, "review", fm("review", "First.")); writeSkill(clones.proj_two!, "review", fm("review", "Second."));
    await h.set("proj_one", "skillsDir", ".bb/skills"); // any config set re-syncs the links
    h.old(); h.skills("proj_one"); h.skills("proj_two"); h.old();
    expect(h.skills("proj_one")).toEqual([OWN_SKILL, "only-one"]);
    expect(h.skills("proj_two")).toEqual([OWN_SKILL, "only-two"]);
    expect(existsSync(join(h.linkedDir, "review"))).toBe(false);
    for (const id of order) expect((await h.rpc("check", { projectId: id })).skills.skipped).toEqual([{ name: "review", reason: expect.stringContaining("another enabled project") }]);
    const third = makeClone("r", ["review"]);
    await h.set("proj_three", "clonePath", third); await h.set("proj_three", "branch", "main"); await h.set("proj_three", "rootFile", "ROOT.md");
    await expect(h.set("proj_three", "enabled", true)).rejects.toThrow(/review/);
  }
});

it("validates one config field at a time", async () => {
  const h = await setup();
  h.projects.add("proj_example");
  const refused = async (key: string, value: string) => (await h.host.harness.behavior.runCli(["config", "set", key, value, "--project", "proj_example"])).stderr;
  expect(await refused("sourceClonePath", "relative/clone")).toContain("must be an absolute path");
  expect(await refused("sourceRootFile", "../ROOT.md")).toContain("must be a relative path without ..");
  expect(await refused("sourceSkillsDir", "/abs")).toContain("must be a relative path without ..");
  expect(await refused("sourceBranch", "two words")).toContain("must be a plain branch name");
  await expect(h.set("proj_example", "enabled", true)).rejects.toThrow(/before turning sourceEnabled on/);
  await h.set("proj_example", "branch", "main");
  expect(await h.rpc("config.get", { projectId: "proj_example", key: "branch" })).toBe("main");
  expect(await h.rpc("config.get", { projectId: "proj_example", key: "skillsDir" })).toBe(".bb/skills");
  expect(await h.rpc("config.get", { projectId: "proj_example", key: "enabled" })).toBe(false);
  const cli = await h.host.harness.behavior.runCli(["config", "set", "sourceEnabled", "false", "--project", "proj_example"]);
  expect(cli.exitCode).toBe(0);
});

it("keeps the configuration across a reload and reports it from the CLI", async () => {
  const h = await setup(), clone = makeClone("r", ["alpha"]);
  await h.configure("proj_example", { clonePath: clone });
  const next = await h.host.harness.lifecycle.reload(bb => plugin(bb, { linkedDir: h.linkedDir }));
  next.harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  const out = await next.harness.behavior.runCli(["check", "--project", "proj_example"]);
  expect(out.stdout).toContain("Project proj_example: enabled");
  expect(out.stdout).toContain(`Root: ${join(clone, "ROOT.md")}`);
});

it("ships a bundled skill that passes the same checks as the process skills", () => {
  expect(scanSkill(join(import.meta.dirname, "skills"), OWN_SKILL).error).toBeUndefined();
});

/** A bare origin with one commit on main, a work repo that pushes to it, and a clone of the origin detached at origin/main. */
function makeOrigin() {
  const base = tmp(), origin = join(base, "origin.git"), work = join(base, "work"), clone = join(base, "clone");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "1\n"); git(work, "add", "-A"); git(work, "commit", "-q", "-m", "1"); git(work, "push", "-q", origin, "main");
  git(base, "clone", "-q", origin, clone); git(clone, "checkout", "-q", "--detach", "origin/main");
  const push = (text: string) => { writeFileSync(join(work, "a.txt"), text); git(work, "commit", "-qam", text); git(work, "push", "-q", origin, "main"); };
  return { origin, work, clone, push };
}
const source = (h: Awaited<ReturnType<typeof setup>>, projectId = "proj_example") => h.rpc("source.get", { projectId });
const probedLines = (h: Awaited<ReturnType<typeof setup>>) => h.host.harness.logEntries.filter(e => e.message.includes("probed"));

it("answers not_configured and disabled without any filesystem or git probe", async () => {
  let calls = 0;
  const count = <T,>(f: T) => ((...a: unknown[]) => { calls++; return (f as (...x: unknown[]) => unknown)(...a); }) as T;
  const probes = { realpath: count(realProbes.realpath), run: count(realProbes.run), mtime: count(realProbes.mtime), now: count(realProbes.now) };
  const { clone } = makeOrigin();
  expect(await sourceGet("proj_none", {}, probes)).toMatchObject({ state: "not_configured", configured: false, enabled: false, clonePath: null, branch: null, head: null });
  expect(await sourceGet("proj_half", { clonePath: clone }, probes)).toMatchObject({ state: "not_configured", configured: false, clonePath: clone, branch: null });
  expect(await sourceGet("proj_off", { clonePath: clone, branch: "main" }, probes)).toMatchObject({ state: "disabled", configured: true, enabled: false, head: null });
  expect(calls).toBe(0);
});

it("reports a missing clone and a directory that is not a repository", async () => {
  const h = await setup(), plain = tmp();
  // TMPDIR may be inside the checkout: prevent Git from discovering the enclosing repository.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = tmpdir();
  try {
    await h.configure("proj_gone", { clonePath: join(plain, "nope") });
    await h.configure("proj_plain", { clonePath: plain });
    expect(await source(h, "proj_gone")).toMatchObject({ state: "missing", clonePath: join(plain, "nope"), head: null });
    expect(await source(h, "proj_plain")).toMatchObject({ state: "missing", head: null, reason: expect.stringContaining("not a git work tree") });
  } finally {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  }
});

it("is fresh only at the live origin tip, detached or attached, with no root file", async () => {
  const h = await setup(), o = makeOrigin();
  await h.configure("proj_example", { clonePath: o.clone });
  const tip = git(o.origin, "rev-parse", "main");
  expect(await source(h)).toMatchObject({ state: "fresh", reason: null, head: tip, originHead: tip, clonePath: realpathSync(o.clone), branch: "main" });
  git(o.clone, "checkout", "-q", "-B", "main", "origin/main");
  expect(await source(h)).toMatchObject({ state: "fresh", head: tip });
  expect(probedLines(h).map(e => e.message)).toEqual(["source.get proj_example: probed, state fresh", "source.get proj_example: probed, state fresh"]);
});

it("reports wrong_branch and dirty, but ignores untracked files", async () => {
  const h = await setup(), o = makeOrigin();
  await h.configure("proj_example", { clonePath: o.clone });
  writeFileSync(join(o.clone, "untracked.txt"), "x");
  expect((await source(h)).state).toBe("fresh");
  writeFileSync(join(o.clone, "a.txt"), "changed\n");
  expect(await source(h)).toMatchObject({ state: "dirty", reason: expect.stringContaining("1 tracked file changed") });
  git(o.clone, "checkout", "-q", "--", "a.txt");
  git(o.clone, "checkout", "-q", "-b", "other");
  expect(await source(h)).toMatchObject({ state: "wrong_branch", reason: expect.stringContaining("refs/heads/other") });
});

it("reports an unreachable origin and a branch missing on origin", async () => {
  const h = await setup(), o = makeOrigin(), gone = makeOrigin();
  await h.configure("proj_example", { clonePath: o.clone });
  await h.configure("proj_deleted", { clonePath: gone.clone });
  git(o.clone, "remote", "set-url", "origin", join(tmp(), "no-such-origin.git"));
  expect(await source(h)).toMatchObject({ state: "unreachable", originHead: null, reason: expect.stringContaining("ls-remote origin failed") });
  git(gone.origin, "update-ref", "-d", "refs/heads/main");
  expect(await source(h, "proj_deleted")).toMatchObject({ state: "unreachable", reason: "branch main does not exist on origin" });
});

it("is stale after a push until the clone is at the new tip, and says why", async () => {
  const h = await setup(), o = makeOrigin();
  await h.configure("proj_example", { clonePath: o.clone });
  o.push("2\n");
  const tip = git(o.origin, "rev-parse", "main");
  expect(await source(h)).toMatchObject({ state: "stale", originHead: tip, reason: `the origin tip ${tip.slice(0, 12)} of main is not fetched yet` });
  git(o.clone, "fetch", "-q");
  expect(await source(h)).toMatchObject({ state: "stale", reason: expect.stringContaining("behind"), fetchedAt: expect.any(Number) });
  git(o.clone, "checkout", "-q", "--detach", "origin/main");
  expect((await source(h)).state).toBe("fresh");
  git(o.clone, "checkout", "-q", "-B", "main", "origin/main");
  writeFileSync(join(o.clone, "a.txt"), "local\n"); git(o.clone, "commit", "-qam", "local");
  expect(await source(h)).toMatchObject({ state: "stale", reason: expect.stringContaining("ahead") });
});

it("turns an unexpected probe failure into an error result", async () => {
  const h = await setup({ ...realProbes, run: () => { throw new Error("probe exploded\nsecond line"); } });
  const { clone } = makeOrigin();
  await h.configure("proj_example", { clonePath: clone });
  expect(await source(h)).toEqual({ projectId: "proj_example", configured: true, enabled: true, clonePath: clone, branch: "main", head: null, originHead: null, state: "error", reason: "probe exploded", fetchedAt: null, synced: null });
});

it("reports a failing stale probe as an error, not as a stale diagnosis", async () => {
  for (const [failing, fetch] of [["rev-parse", false], ["merge-base", true]] as const) {
    const h = await setup({ ...realProbes, run: (clone, args, t, c) => (failing === "rev-parse" ? args.includes("--verify") : args[0] === "merge-base" && args[3] !== "refs/remotes/origin/main")
      ? Promise.resolve({ code: 128, out: "", err: "fatal: broken" }) : realProbes.run(clone, args, t, c) });
    const o = makeOrigin();
    await h.configure("proj_example", { clonePath: o.clone });
    o.push("2\n");
    if (fetch) git(o.clone, "fetch", "-q");
    expect(await source(h)).toMatchObject({ state: "error", reason: expect.stringContaining(`git ${failing} failed`), head: null, originHead: null });
  }
});

it("logs every config change", async () => {
  const h = await setup();
  await h.set("proj_example", "branch", "main");
  expect(h.host.harness.logEntries.map(e => e.message)).toContain('Project proj_example: sourceBranch set to "main"');
});

// ---- sync (opt-in fast-forward) ----

/** Probes that record every git call and can run a hook after a matching one. */
function recording(hook?: { when: (args: string[]) => boolean; run: () => void | Promise<void> }, base: Probes = realProbes) {
  const calls: { args: string[]; timeoutMs: number; at: number }[] = [];
  let hooked = false;
  const probes: Probes = { ...base, run: async (clone, args, timeoutMs, cleanupMs) => {
    calls.push({ args, timeoutMs, at: base.now() });
    const res = await base.run(clone, args, timeoutMs, cleanupMs);
    if (hook && !hooked && hook.when(args)) { hooked = true; await hook.run(); }
    return res;
  } };
  return { probes, calls, fetches: () => calls.filter(c => c.args[0] === "fetch").length };
}
async function syncSetup(probes?: Probes, limits?: Partial<Limits>, allowSync = true) {
  const h = await setup(probes, limits), o = makeOrigin();
  await h.configure("proj_example", { clonePath: o.clone });
  if (allowSync) await h.set("proj_example", "allowSync", true);
  const sync = () => h.rpc("source.get", { projectId: "proj_example", sync: true });
  return { h, o, sync, head: () => git(o.clone, "rev-parse", "HEAD"), form: () => git(o.clone, "rev-parse", "--symbolic-full-name", "HEAD"), tip: () => git(o.origin, "rev-parse", "main") };
}
const syncLines = (h: Awaited<ReturnType<typeof setup>>) => h.host.harness.logEntries.map(e => e.message).filter(m => m.includes(": sync") || m.includes(": synced"));
const isTipStep = (args: string[]) => args[0] === "merge-base" && args[3] !== undefined && args[3] !== "refs/remotes/origin/main";

it("sync fast-forwards a detached clone that is behind, keeps it detached and logs both commits", async () => {
  const rec = recording(), s = await syncSetup(rec.probes), old = s.head();
  s.o.push("2\n");
  const r = await s.sync();
  expect(r).toMatchObject({ state: "fresh", reason: null, head: s.tip(), originHead: s.tip(), synced: { from: old, to: s.tip() } });
  expect(s.form()).toBe("HEAD");
  expect(rec.fetches()).toBe(1);
  expect(syncLines(s.h)).toEqual([`source.get proj_example: synced ${old} -> ${s.tip()}`]);
});

it("sync fast-forwards an attached clone and keeps it on its branch", async () => {
  const s = await syncSetup();
  git(s.o.clone, "checkout", "-q", "-B", "main", "origin/main");
  s.o.push("2\n");
  expect(await s.sync()).toMatchObject({ state: "fresh", head: s.tip() });
  expect(s.form()).toBe("refs/heads/main");
});

it("keeps the live verification after a successful sync for an offline launch", async () => {
  const o = makeOrigin(), state = newSyncState();
  let offline = false;
  const probes: Probes = { ...realProbes, ghPath: () => null,
    run: (clone, args, limit, cleanup, signal) => offline && args[0] === "ls-remote"
      ? Promise.resolve({ code: -1, out: "", err: "git timed out" })
      : realProbes.run(clone, args, limit, cleanup, signal) };
  const config = { clonePath: o.clone, branch: "main", enabled: true, allowSync: true };
  o.push("new\n");
  const synced = await sourceGet("proj_example", config, probes, { state, sync: true });
  expect(synced).toMatchObject({ state: "fresh", synced: { to: git(o.origin, "rev-parse", "main") } });
  offline = true;
  expect(await sourceGet("proj_example", config, probes, { state, allowRecent: true })).toMatchObject({ state: "fresh", head: synced.head, originHead: synced.head });
});

it("sync never touches a dirty clone or another branch, and never runs without sync or allowSync", async () => {
  const rec = recording(), s = await syncSetup(rec.probes), old = s.head(), trackingRef = () => git(s.o.clone, "rev-parse", "refs/remotes/origin/main");
  s.o.push("2\n");
  const tracking = trackingRef();
  writeFileSync(join(s.o.clone, "a.txt"), "dirty\n");
  expect((await s.sync()).state).toBe("dirty");
  git(s.o.clone, "checkout", "-q", "--", "a.txt");
  git(s.o.clone, "checkout", "-q", "-b", "other");
  expect((await s.sync()).state).toBe("wrong_branch");
  git(s.o.clone, "checkout", "-q", "--detach", old);
  expect(await source(s.h)).toMatchObject({ state: "stale", synced: null });
  await s.h.set("proj_example", "allowSync", false);
  expect(await s.sync()).toMatchObject({ state: "stale", reason: expect.stringContaining("sync not allowed for this project (allowSync is false)"), synced: null });
  expect(rec.fetches()).toBe(0);
  expect(s.head()).toBe(old);
  expect(trackingRef()).toBe(tracking);
  expect(syncLines(s.h)).toEqual([]);
});

it("sync fetches a diverged clone but never moves it", async () => {
  const rec = recording(), s = await syncSetup(rec.probes);
  git(s.o.clone, "checkout", "-q", "-B", "main", "origin/main");
  writeFileSync(join(s.o.clone, "a.txt"), "local\n"); git(s.o.clone, "commit", "-qam", "local");
  const local = s.head();
  s.o.push("2\n");
  expect(await s.sync()).toMatchObject({ state: "stale", reason: expect.stringContaining("diverged"), synced: null });
  expect(rec.fetches()).toBe(1);
  expect(s.head()).toBe(local);
});

it("sync fetches at most once per interval per clone", async () => {
  let clock = Date.now();
  const rec = recording(undefined, { ...realProbes, now: () => clock }), s = await syncSetup(rec.probes);
  s.o.push("2\n");
  expect((await s.sync()).state).toBe("fresh");
  s.o.push("3\n");
  clock += 5000;
  expect(await s.sync()).toMatchObject({ state: "stale", reason: "sync skipped: last fetch 5 s ago" });
  clock += 6000;
  expect(await s.sync()).toMatchObject({ state: "fresh", head: s.tip() });
  expect(rec.fetches()).toBe(2);
});

it("runs one sync at a time per clone, and a call queued past its deadline touches nothing", async () => {
  const rec = recording(), s = await syncSetup(rec.probes);
  s.o.push("2\n");
  const both = await Promise.all([s.sync(), s.sync()]);
  expect(both.map(r => r.state)).toEqual(["fresh", "fresh"]);
  expect(rec.fetches()).toBe(1);

  let unblock!: () => void;
  const hang: Probes = { ...realProbes, run: (clone, args, t, c) => args[0] === "fetch" ? new Promise(r => { unblock = () => r({ code: -1, out: "", err: "git timed out" }); }) : realProbes.run(clone, args, t, c) };
  const rec2 = recording(undefined, hang), q = await syncSetup(rec2.probes, { deadline: 3000 });
  q.o.push("2\n");
  const first = q.sync();
  await vi.waitFor(() => expect(rec2.fetches()).toBe(1));
  const before = rec2.calls.length;
  expect(await q.sync()).toMatchObject({ state: "stale", reason: "sync skipped: deadline reached while another sync was running" });
  expect(rec2.calls.length).toBe(before);
  unblock();
  expect(await first).toMatchObject({ state: "stale", reason: "sync failed: git timed out" });
}, 15_000); // its own 3 s deadline plus real git setup takes 4.1-4.7 s, close to the default 5 s timeout, also on the base

it("gives every git call at most the time left of the call's deadline", async () => {
  const rec = recording(), s = await syncSetup(rec.probes), start = Date.now();
  s.o.push("2\n");
  expect((await s.sync()).state).toBe("fresh");
  for (const c of rec.calls.filter(c => c.at >= start)) {
    expect(c.timeoutMs).toBeGreaterThan(0);
    expect(c.timeoutMs).toBeLessThanOrEqual(50_000 - 1000 - (c.at - start) + 50);
    expect(c.timeoutMs).toBeLessThanOrEqual(c.args[0] === "fetch" || c.args[0] === "checkout" || c.args[0] === "merge" ? 20_000 : c.args[0] === "ls-remote" ? 10_000 : 2000);
  }
});

it("reports a failed fetch or a refused move as sync failed and leaves HEAD alone", async () => {
  const timeout: Probes = { ...realProbes, run: (clone, args, t, c) => args[0] === "fetch" ? Promise.resolve({ code: -1, out: "", err: "git timed out" }) : realProbes.run(clone, args, t, c) };
  const a = await syncSetup(timeout), oldA = a.head();
  a.o.push("2\n");
  expect(await a.sync()).toMatchObject({ state: "stale", reason: "sync failed: git timed out" });
  expect(a.head()).toBe(oldA);
  const b = await syncSetup(), oldB = b.head();
  writeFileSync(join(b.o.work, "b.txt"), "tracked\n"); git(b.o.work, "add", "b.txt"); git(b.o.work, "commit", "-qm", "b"); git(b.o.work, "push", "-q", b.o.origin, "main");
  writeFileSync(join(b.o.clone, "b.txt"), "untracked in the way\n");
  expect(await b.sync()).toMatchObject({ state: "stale", reason: expect.stringMatching(/^sync failed: /), synced: null });
  expect(b.head()).toBe(oldB);
  expect(syncLines(b.h)).toEqual([expect.stringMatching(/^source.get proj_example: sync failed: /)]);
});

it("fails closed when origin moves or is force-pushed between ls-remote and fetch", async () => {
  for (const force of [false, true]) {
    let clock = Date.now(), o!: ReturnType<typeof makeOrigin>;
    const rec = recording({ when: args => args[0] === "ls-remote", run: () => {
      if (!force) return o.push("3\n");
      git(o.work, "reset", "-q", "--hard", "HEAD~1"); writeFileSync(join(o.work, "a.txt"), "rewritten\n"); git(o.work, "commit", "-qam", "rewritten"); git(o.work, "push", "-q", "-f", o.origin, "main");
    } }, { ...realProbes, now: () => clock });
    const s = await syncSetup(rec.probes); o = s.o;
    const old = s.head();
    s.o.push("2\n");
    expect(await s.sync()).toMatchObject({ state: "stale", reason: expect.stringContaining("origin moved during sync"), synced: null });
    expect(s.head()).toBe(old);
    clock += 11_000;
    expect(await s.sync()).toMatchObject({ state: "fresh", head: s.tip() });
  }
});

it("aborts without moving backward when HEAD or a tracked file changes before the move", async () => {
  let s!: Awaited<ReturnType<typeof syncSetup>>, ahead = "";
  const advance = recording({ when: isTipStep, run: () => { s.o.push("3\n"); git(s.o.clone, "fetch", "-q"); git(s.o.clone, "checkout", "-q", "--detach", "origin/main"); ahead = git(s.o.clone, "rev-parse", "HEAD"); } });
  s = await syncSetup(advance.probes);
  s.o.push("2\n");
  expect(await s.sync()).toMatchObject({ state: "stale", reason: "sync aborted: HEAD moved", synced: null });
  expect(s.head()).toBe(ahead);
  let t!: Awaited<ReturnType<typeof syncSetup>>;
  const edit = recording({ when: isTipStep, run: () => writeFileSync(join(t.o.clone, "a.txt"), "edited\n") });
  t = await syncSetup(edit.probes);
  const old = t.head();
  t.o.push("2\n");
  expect(await t.sync()).toMatchObject({ state: "stale", reason: "sync aborted: tracked files changed" });
  expect(t.head()).toBe(old);
});

it("kills git's whole process group on timeout, including a helper that holds its pipes", async () => {
  const base = tmp(), repo = join(base, "repo"), alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  git(base, "init", "-q", repo);
  git(repo, "config", "protocol.ext.allow", "always");
  // "hangs": the helper keeps a sleep on git's pipes and hangs; "exits": it leaves a sleep holding git's stderr (our pipe) and exits, so git exits too.
  for (const [name, script] of [["hangs", "sleep 300 & echo $! > PIDFILE; sleep 300"], ["exits", "(sleep 300 >/dev/null </dev/null & echo $! > PIDFILE); exit 1"]] as const) {
    const pidFile = join(base, name + ".pid");
    const url = "ext::sh -c " + script.replace("PIDFILE", pidFile).replaceAll("%", "%%").replaceAll(" ", "% ");
    git(repo, "config", "remote.origin.url", url);
    const started = Date.now(), r = await runGit(repo, ["ls-remote", "origin"], name === "hangs" ? 500 : 5000, 300);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.code).not.toBe(0);
    if (name === "hangs") expect(r.err).toBe("git timed out");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 1000 });
  }
}, 20_000);

it("sync fetches into the tracking ref even when remote.origin.fetch leaves the branch out", async () => {
  const s = await syncSetup();
  git(s.o.clone, "config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other");
  s.o.push("2\n");
  expect(await s.sync()).toMatchObject({ state: "fresh", head: s.tip() });
});

it("keeps time to read and log the move, and logs a move whose result cannot be read", async () => {
  let clock = Date.now();
  // The clock jumps when the re-validation starts, so less than the local slot is left for the move.
  // 3.5 s left: enough for the re-validation (2 s + 1 s cleanup), not for the move plus its reserved read slot.
  const late = recording({ when: isTipStep, run: () => { clock += 46_500; } }, { ...realProbes, now: () => clock });
  const a = await syncSetup(late.probes), oldA = a.head();
  a.o.push("2\n");
  expect(await a.sync()).toMatchObject({ state: "stale", reason: "sync skipped: not enough time left to move" });
  expect(a.head()).toBe(oldA);

  let moved = false;
  const blind: Probes = { ...realProbes, run: (clone, args, t, c) => {
    if (args[0] === "checkout") moved = true;
    else if (moved && args[0] === "rev-parse" && args[1] === "HEAD") return Promise.resolve({ code: -1, out: "", err: "git timed out" });
    return realProbes.run(clone, args, t, c);
  } };
  const b = await syncSetup(blind), oldB = b.head();
  b.o.push("2\n");
  expect(await b.sync()).toMatchObject({ state: "error", reason: "the move ran but HEAD could not be read: git timed out", head: null });
  expect(b.head()).toBe(b.tip());
  expect(syncLines(b.h)).toEqual([`source.get proj_example: sync failed: the move ran but HEAD could not be read: git timed out (from ${oldB}, target ${b.tip()})`]);
});

it("keeps the whole sync inside its deadline when the move and the read both use their full cleanup", async () => {
  const sleep = (ms: number) => new Promise(r => setTimeout(r, Math.max(0, ms)));
  // Worst case for the move and the read: each runs to its timeout and then spends its whole cleanup.
  const worst: Probes = { ...realProbes, run: async (clone, args, t, c) => {
    if (args[0] !== "checkout" && !(args[0] === "rev-parse" && args[1] === "HEAD")) return realProbes.run(clone, args, t, c);
    if (t <= 0) return { code: -1, out: "", err: "git timed out" };
    const res = await realProbes.run(clone, args, t, c);
    await sleep(t + c);
    return res;
  } };
  const limits = { deadline: 3000, move: 1000, local: 400, cleanup: 300 };
  const s = await syncSetup(worst, limits);
  s.o.push("2\n");
  const started = Date.now(), r = await s.sync();
  expect(Date.now() - started).toBeLessThanOrEqual(limits.deadline + 100);
  expect(r.state).toBe("fresh");
});

it("kills a hook's leftover process after a real move and still answers inside the deadline", async () => {
  const s = await syncSetup(undefined, { deadline: 6000 }), pidFile = join(tmp(), "hook.pid");
  // A post-checkout hook leaves a sleep holding git's stderr after git exits.
  writeFileSync(join(s.o.clone, ".git/hooks/post-checkout"), `#!/bin/sh\n(sleep 300 >/dev/null </dev/null & echo $! > ${pidFile})\nexit 0\n`, { mode: 0o755 });
  s.o.push("2\n");
  const started = Date.now(), r = await s.sync();
  expect(Date.now() - started).toBeLessThanOrEqual(6000);
  expect(r).toMatchObject({ state: "fresh", head: s.tip() });
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 1000 });
}, 20_000);

it("updates the tracking ref when the tip is already local, so the synced clone stays valid", async () => {
  const rec = recording(), s = await syncSetup(rec.probes);
  s.o.push("2\n");
  git(s.o.clone, "fetch", "-q", s.o.origin, "main:refs/other/main"); // by URL: the tip object arrives through another ref, the tracking ref stays
  expect(git(s.o.clone, "rev-parse", "refs/remotes/origin/main")).not.toBe(s.tip());
  expect(await s.sync()).toMatchObject({ state: "fresh", head: s.tip() });
  expect(rec.fetches()).toBe(1);
  expect(git(s.o.clone, "rev-parse", "refs/remotes/origin/main")).toBe(s.tip());
  expect(await source(s.h)).toMatchObject({ state: "fresh", head: s.tip() });
});

it("keeps concurrent writes to separate fields and continues after a rejected edit", async () => {
  const h = await setup();
  const projectId = "proj_example";
  const clonePath = makeClone();
  const results = await Promise.allSettled([
    h.set(projectId, "clonePath", clonePath),
    h.set(projectId, "enabled", true),
    h.set(projectId, "branch", "main"),
  ]);
  expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect(await h.rpc("config.get", { projectId })).toMatchObject({ clonePath, branch: "main", enabled: false });
  expect(await h.host.bb.storage.kv.get("project-settings-v1")).toMatchObject({ [`sourceClonePath_${projectId}`]: clonePath, [`sourceBranch_${projectId}`]: "main" });
});

it("reports the root preview and skills of the CLI check in source.detail", async () => {
  const rec = recording(), h = await setup(rec.probes);
  const clone = makeClone("<b>Instructions</b>", ["example-check"]);
  writeSkill(clone, "example-invalid", fm("example-invalid", null));
  const projectId = "proj_example";
  await h.configure(projectId, { clonePath: clone });
  h.old();
  const report = await h.rpc("check", { projectId });
  const detail = await h.rpc("status.detail", { projectId });
  expect(detail).toMatchObject({ source: report.source, skills: report.skills, preview: "<b>Instructions</b>", clonePath: clone, branch: "main", rootFile: "ROOT.md", sync: null });
  expect(detail.skills.selectable).toEqual(["example-check"]);
  expect(detail.skills.skipped).toEqual([expect.objectContaining({ name: "example-invalid" })]);
  await h.configure("proj_over", { clonePath: makeClone("x".repeat(ROOT_CAP + 1)) });
  expect(await h.rpc("status.detail", { projectId: "proj_over" })).toMatchObject({ preview: null, source: { ok: false, rootLength: ROOT_CAP + 1, cap: ROOT_CAP } });
  expect(rec.calls).toEqual([]);
});

it("persists the latest sync result and the last fast-forward separately", async () => {
  const s = await syncSetup();
  const projectId = "proj_example", detail = () => s.h.rpc("status.detail", { projectId });
  const before = s.head();
  s.o.push("2\n");
  const updated = await s.sync();
  const after = s.tip();
  expect(updated).toMatchObject({ state: "fresh", synced: { from: before, to: after } });
  const historyAfterUpdate = (await detail()).sync;
  expect(historyAfterUpdate).toMatchObject({
    lastAttempt: { outcome: "updated", reason: null },
    lastUpdate: { from: before, to: after },
  });

  s.h.advance(1_000);
  expect(await source(s.h)).toMatchObject({ state: "fresh", synced: null });
  expect((await detail()).sync).toEqual(historyAfterUpdate);
  expect(await s.sync()).toMatchObject({ state: "fresh", synced: null });
  expect((await detail()).sync).toMatchObject({
    lastAttempt: { outcome: "up_to_date", at: historyAfterUpdate.lastAttempt.at + 1_000 },
    lastUpdate: historyAfterUpdate.lastUpdate,
  });

  s.h.advance(1_000);
  git(s.o.clone, "remote", "set-url", "origin", join(tmp(), "missing.git"));
  const failed = await s.sync();
  expect(failed).toMatchObject({ state: "unreachable", synced: null });
  const history = (await detail()).sync;
  expect(history).toMatchObject({
    lastAttempt: { outcome: "failed", reason: failed.reason },
    lastUpdate: historyAfterUpdate.lastUpdate,
  });

  const next = await s.h.host.harness.lifecycle.reload(bb => plugin(bb, { linkedDir: s.h.linkedDir }));
  next.harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  expect(await next.harness.behavior.callRpc("source.detail", { projectId })).toMatchObject({ detail: { sync: history } });
  await next.harness.behavior.callRpc("config.set", { projectId, key: "sourceClonePath", value: makeClone() });
  expect(await next.harness.behavior.callRpc("source.detail", { projectId })).toMatchObject({ detail: { sync: null } });
});

it("ignores a completed sync for a source changed while the call was in flight", async () => {
  let pause!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { pause = resolve; });
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const rec = recording({ when: args => args[0] === "ls-remote", run: () => { pause(); return waiting; } });
  const s = await syncSetup(rec.probes);
  const sync = s.sync();
  await started;
  try {
    await s.h.set("proj_example", "branch", "example/other");
    await s.h.set("proj_example", "branch", "main");
  } finally {
    resume();
  }
  expect(await sync).toMatchObject({ state: "fresh" });
  expect(await s.h.rpc("status.detail", { projectId: "proj_example" })).toMatchObject({ sync: null });
});

// ---- hedged ls-remote ----

const HEAD = "a".repeat(40), OTHER = "b".repeat(40);
const lsTip = (sha = HEAD): GitResult => ({ code: 0, out: `${sha}\trefs/heads/main\n`, err: "" });
type LsStep = { after: number; res: GitResult };
/** Probes whose local checks pass for a clean clone at HEAD; the n-th ls-remote does what steps[n] says, ending early with `git aborted` when its signal fires. */
function hedgeProbes(steps: LsStep[], local: { dirty?: boolean; branch?: string } = {}) {
  const lsCalls: { limit: number; signal: AbortSignal | undefined; at: number }[] = [], started = Date.now();
  const probes: Probes = {
    realpath: p => p, mtime: () => null, now: () => Date.now(),
    run: (_clone, args, limit, _cleanup, signal) => {
      const ok = (out = ""): Promise<GitResult> => Promise.resolve({ code: 0, out, err: "" });
      if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") return ok("true\n");
      if (args[0] === "rev-parse" && args[1] === "--symbolic-full-name") return ok(`refs/heads/${local.branch ?? "main"}\n`);
      if (args[0] === "rev-parse" && args[1] === "HEAD") return ok(HEAD + "\n");
      if (args[0] === "rev-parse" && args.includes("--verify")) return Promise.resolve({ code: 1, out: "", err: "" });
      if (args[0] === "rev-parse") return ok(".git\n");
      if (args[0] === "status") return ok(local.dirty ? " M a.txt\n" : "");
      if (args[0] !== "ls-remote") throw new Error("unexpected git call " + args.join(" "));
      const step = steps[lsCalls.length]!;
      lsCalls.push({ limit, signal, at: Date.now() - started });
      return new Promise(resolve => {
        const end = (res: GitResult) => { clearTimeout(timer); clearTimeout(done); resolve(res); };
        const timer = setTimeout(() => end({ code: -1, out: "", err: "git timed out" }), limit);
        const done = setTimeout(() => end(step.res), step.after);
        signal?.addEventListener("abort", () => end({ code: -1, out: "", err: "git aborted" }), { once: true });
      });
    },
  };
  return { probes, lsCalls };
}
const HL = { lsRemote: 600, lsRemoteHedge: 100, cleanup: 100 };
const cfg = { clonePath: "/clone", branch: "main", enabled: true };

it("uses only a recent live verification of the same clean clone for launches", async () => {
  const o = makeOrigin(), state = newSyncState();
  let now = 1_000_000, offline = false;
  const probes: Probes = { ...realProbes, now: () => now, ghPath: () => null,
    run: (clone, args, limit, cleanup, signal) => offline && args[0] === "ls-remote"
      ? Promise.resolve({ code: -1, out: "", err: "git timed out" })
      : realProbes.run(clone, args, limit, cleanup, signal) };
  const config = { clonePath: o.clone, branch: "main", enabled: true };
  const get = (allowRecent = true) => sourceGet("proj_example", config, probes, { state, allowRecent });
  expect((await get()).state).toBe("fresh");
  offline = true; now += 600_000;
  expect((await get()).state).toBe("fresh");
  expect((await get(false)).state).toBe("unreachable");
  now++;
  expect((await get()).state).toBe("unreachable");
  offline = false; expect((await get()).state).toBe("fresh"); offline = true;
  writeFileSync(join(o.clone, "a.txt"), "changed\n");
  expect((await get()).state).toBe("dirty");
  git(o.clone, "checkout", "--", "a.txt");
  expect((await get()).state).toBe("unreachable");
  offline = false; expect((await get()).state).toBe("fresh"); offline = true;
  git(o.clone, "checkout", "-q", "-B", "main");
  expect((await get()).state).toBe("unreachable");
});

it("never falls back after origin reports a newer tip", async () => {
  const o = makeOrigin(), state = newSyncState();
  let offline = false;
  const probes: Probes = { ...realProbes, ghPath: () => null,
    run: (clone, args, limit, cleanup, signal) => offline && args[0] === "ls-remote"
      ? Promise.resolve({ code: -1, out: "", err: "git timed out" })
      : realProbes.run(clone, args, limit, cleanup, signal) };
  const get = () => sourceGet("proj_example", { clonePath: o.clone, branch: "main", enabled: true }, probes, { state, allowRecent: true });
  expect((await get()).state).toBe("fresh");
  o.push("new\n");
  expect((await get()).state).toBe("stale");
  offline = true; expect((await get()).state).toBe("unreachable");
});
const hedgeRun = (steps: LsStep[], local?: { dirty?: boolean; branch?: string }, limits: Partial<Limits> = HL) => {
  const h = hedgeProbes(steps, local), logs: string[] = [], started = Date.now();
  return sourceGet("proj_example", cfg, h.probes, { limits, log: l => logs.push(l) }).then(r => ({ r, logs, ms: Date.now() - started, lsCalls: h.lsCalls }));
};
const never = 60_000;

it("hedges: a first read that hangs past the stagger loses to a second that answers", async () => {
  const x = await hedgeRun([{ after: never, res: lsTip() }, { after: 50, res: lsTip() }]);
  expect(x.r).toMatchObject({ state: "fresh", reason: null, originHead: HEAD });
  expect(x.lsCalls).toHaveLength(2);
  expect(x.lsCalls[0]!.signal!.aborted).toBe(true);
  expect(x.lsCalls[1]!.limit).toBeLessThanOrEqual(HL.lsRemote - HL.lsRemoteHedge + 20);
  expect(x.ms).toBeLessThan(HL.lsRemote);
  expect(x.logs).toEqual([expect.stringMatching(/^source\.get proj_example: ls-remote hedged, A \d+ms aborted, B \d+ms tip, winner B, outcome fresh$/)]);
});

it("hedges: a first read slower than the whole window still loses to a second that answers inside it", async () => {
  const x = await hedgeRun([{ after: HL.lsRemote + 400, res: lsTip() }, { after: 300, res: lsTip() }]);
  expect(x.r.state).toBe("fresh");
  expect(x.lsCalls[0]!.signal!.aborted).toBe(true);
});

it("hedges: two slow reads end unreachable with git timed out inside the window plus cleanup", async () => {
  const x = await hedgeRun([{ after: never, res: lsTip() }, { after: never, res: lsTip() }]);
  expect(x.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: git timed out", originHead: null });
  expect(x.ms).toBeLessThan(HL.lsRemote + HL.cleanup + 100);
  expect(x.logs[0]).toMatch(/A \d+ms timeout, B \d+ms timeout, winner none, outcome unreachable$/);
});

it("does not hedge when the first read fails fast: the error is final and no second read starts", async () => {
  const x = await hedgeRun([{ after: 10, res: { code: 128, out: "", err: "fatal: no route" } }, { after: 10, res: lsTip() }]);
  expect(x.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: fatal: no route" });
  expect(x.lsCalls).toHaveLength(1);
  expect(x.logs).toEqual([]);
});

it("hedges: the first definitive answer wins in either order and the other read is aborted", async () => {
  // B says the branch is missing while A runs.
  const a = await hedgeRun([{ after: never, res: lsTip() }, { after: 30, res: { code: 2, out: "", err: "" } }]);
  expect(a.r).toMatchObject({ state: "unreachable", reason: "branch main does not exist on origin" });
  expect(a.lsCalls[0]!.signal!.aborted).toBe(true);
  // A says missing after B started, while B still runs.
  const b = await hedgeRun([{ after: 200, res: { code: 2, out: "", err: "" } }, { after: never, res: lsTip() }]);
  expect(b.r).toMatchObject({ state: "unreachable", reason: "branch main does not exist on origin" });
  expect(b.lsCalls[1]!.signal!.aborted).toBe(true);
  // B returns the tip first; A's later "missing" is dropped.
  const c = await hedgeRun([{ after: 400, res: { code: 2, out: "", err: "" } }, { after: 30, res: lsTip() }]);
  expect(c.r.state).toBe("fresh");
  expect(c.logs[0]).toContain("winner B");
});

it("hedges: errors after the second read started wait for the other read and report the real cause", async () => {
  // B fails late with an SSH error while A runs out its window: the error text, not the timeout.
  const a = await hedgeRun([{ after: never, res: lsTip() }, { after: 50, res: { code: 128, out: "", err: "ssh: connection reset" } }]);
  expect(a.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: ssh: connection reset" });
  // A fails after B started, B times out: A's error text.
  const b = await hedgeRun([{ after: 200, res: { code: 128, out: "", err: "fatal: auth" } }, { after: never, res: lsTip() }]);
  expect(b.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: fatal: auth" });
  // A fails after B started, then B answers: fresh.
  const c = await hedgeRun([{ after: 200, res: { code: 128, out: "", err: "fatal: auth" } }, { after: 300, res: lsTip() }]);
  expect(c.r.state).toBe("fresh");
});

it("hedges: a fresh tip that differs from HEAD stays stale, and the log shows that outcome", async () => {
  const x = await hedgeRun([{ after: never, res: lsTip() }, { after: 30, res: lsTip(OTHER) }]);
  expect(x.r).toMatchObject({ state: "stale", originHead: OTHER });
  expect(x.logs[0]).toMatch(/outcome stale$/);
});

it("a fast first read starts exactly one ls-remote and leaves no timer behind", async () => {
  vi.useFakeTimers();
  try {
    const h = hedgeProbes([{ after: 0, res: lsTip() }]);
    const pending = sourceGet("proj_example", cfg, h.probes, { limits: HL, log: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toMatchObject({ state: "fresh" });
    expect(h.lsCalls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("never starts the second read when a small deadline leaves less than the stagger", async () => {
  // The deadline leaves 250 ms for ls-remote (350 - cleanup 100), less than the stagger of 400 ms.
  const a = await hedgeRun([{ after: never, res: lsTip() }, { after: 10, res: lsTip() }], undefined, { ...HL, lsRemoteHedge: 400, deadline: 350 });
  expect(a.lsCalls).toHaveLength(1);
  expect(a.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: git timed out" });
  expect(a.ms).toBeLessThan(350 + 100);
});

it("a wall clock that steps back before the stagger does not extend the window of the second read", async () => {
  // The clock the call reads (probes.now) jumps back 3 s while the first read runs: the window is fixed on the monotonic clock.
  const h = hedgeProbes([{ after: never, res: lsTip() }, { after: never, res: lsTip() }]);
  let back = 0;
  const timer = setTimeout(() => { back = 3000; }, 30);
  const started = Date.now();
  const r = await sourceGet("proj_example", cfg, { ...h.probes, now: () => Date.now() - back }, { limits: HL, log: () => {} });
  clearTimeout(timer);
  expect(h.lsCalls).toHaveLength(2);
  expect(h.lsCalls[1]!.limit).toBeLessThanOrEqual(HL.lsRemote - HL.lsRemoteHedge + 20);
  expect(r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: git timed out" });
  expect(Date.now() - started).toBeLessThan(HL.lsRemote + HL.cleanup + 100);
});

it("hedges: the call returns only after the aborted read has settled, however late it answers the abort", async () => {
  const h = hedgeProbes([{ after: never, res: lsTip() }, { after: 50, res: lsTip() }]), inner = h.probes.run;
  let lsCalls = 0, settledA = false;
  const probes: Probes = { ...h.probes, run: (c, args, limit, cleanup, signal) => {
    const first = args[0] === "ls-remote" && lsCalls++ === 0, r = inner(c, args, limit, cleanup, signal);
    // The first read answers the abort 250 ms late, as a git that needs time to be killed.
    return first ? r.then(async res => { if (res.err === "git aborted") await new Promise(x => setTimeout(x, 250)); settledA = true; return res; }) : r;
  } };
  const r = await sourceGet("proj_example", cfg, probes, { limits: HL, log: () => {} });
  expect(r.state).toBe("fresh");
  expect(settledA).toBe(true);
});

it("a dirty clone, another branch or a missing clone refuse before any ls-remote", async () => {
  const dirty = await hedgeRun([{ after: 10, res: lsTip() }], { dirty: true });
  expect(dirty.r.state).toBe("dirty");
  const wrong = await hedgeRun([{ after: 10, res: lsTip() }], { branch: "other" });
  expect(wrong.r.state).toBe("wrong_branch");
  const missing = await sourceGet("proj_example", cfg, { ...hedgeProbes([]).probes, realpath: () => { throw new Error("ENOENT"); } }, { limits: HL });
  expect(missing.state).toBe("missing");
  expect(dirty.lsCalls.length + wrong.lsCalls.length).toBe(0);
});

/**
 * True while the process is RUNNING: an exited process that is only waiting to be reaped (a zombie, state Z) does
 * not count, and on macOS `kill(pid, 0)` still succeeds for one. `ps` exiting 1 means there is no such process;
 * any other failure of `ps` is rethrown, so a sandbox without `ps` fails loudly instead of passing vacuously.
 */
function running(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try { const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim(); return stat !== "" && !stat.startsWith("Z"); }
  catch (e) { if ((e as { status?: number }).status === 1) return false; throw e; }
}

it("runGit answers git aborted for an aborted signal, before and after the spawn, and kills the group", async () => {
  const repo = tmp(); git(repo, "init", "-q");
  const pre = new AbortController(); pre.abort();
  expect(await runGit(repo, ["status"], 5000, 300, pre.signal)).toEqual({ code: -1, out: "", err: "git aborted" });
  const base = tmp(), pidFile = join(base, "pid");
  git(repo, "config", "protocol.ext.allow", "always");
  git(repo, "config", "remote.origin.url", "ext::sh -c " + `sleep 300 & echo $! > ${pidFile}; sleep 300`.replaceAll("%", "%%").replaceAll(" ", "% "));
  const ac = new AbortController(), started = Date.now(), run = runGit(repo, ["ls-remote", "origin"], 20_000, 300, ac.signal);
  await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
  ac.abort();
  expect(await run).toEqual({ code: -1, out: "", err: "git aborted" });
  expect(Date.now() - started).toBeLessThan(3000);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(running(pid)).toBe(false);
}, 20_000);

/**
 * A clone whose origin is a local bare repository, read through a wrapper around git-upload-pack. The delay
 * belongs to the ATTEMPT, not to the order in which the gits reach upload-pack: the probes below pass the wrapper
 * to each ls-remote as `-c remote.origin.uploadpack=<wrapper> A|B`, the first ls-remote call being attempt A and the
 * second attempt B. An attempt with a delay records its own and its child's pid and sleeps `delays[attempt]` seconds
 * (0 means answer at once), then runs the real git-upload-pack, so a read that is not aborted would still answer;
 * a test can prove that an aborted read's whole process group is dead. Read A publishes the marker `ready.A` once
 * both of its pids are recorded; an attempt other than A that would answer at once first waits for that marker
 * (bounded, 10 s), so a quick answer of B can never cancel A before A's pids exist.
 */
function slowOrigin(delays: { A: number; B: number }) {
  const o = makeOrigin(), dir = tmp(), wrapper = join(dir, "upload-pack.sh");
  for (const att of ["A", "B"] as const) writeFileSync(join(dir, `delay.${att}`), `${delays[att]}\n`);
  writeFileSync(wrapper, `#!/bin/sh
D=${dir}
att=$1; shift
mkdir "$D/slot.$att"
d=$(cat "$D/delay.$att")
if [ "$d" = 0 ]; then
  if [ "$att" != A ] && [ "$(cat "$D/delay.A")" != 0 ]; then
    n=0
    while [ ! -e "$D/ready.A" ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n + 1)); done
  fi
  exec git-upload-pack "$@"
fi
echo $$ > "$D/wrapper.$att"
sleep $d &
echo $! > "$D/sleep.$att"
if [ "$att" = A ]; then : > "$D/ready.A"; fi
wait
exec git-upload-pack "$@"
`);
  chmodSync(wrapper, 0o755);
  let lsCalls = 0;
  const probes: Probes = { ...realProbes, ghPath: () => null, run: (clone, args, timeoutMs, cleanupMs, signal) => {
    if (args[0] !== "ls-remote") return realProbes.run(clone, args, timeoutMs, cleanupMs, signal);
    const att = ["A", "B"][lsCalls++];
    if (!att) throw new Error("a third ls-remote was started");
    return realProbes.run(clone, ["-c", `remote.origin.uploadpack=${wrapper} ${att}`, ...args], timeoutMs, cleanupMs, signal);
  } };
  const pids = (att: "A" | "B") => ["wrapper", "sleep"].map(k => Number(readFileSync(join(dir, `${k}.${att}`), "utf8").trim()));
  return { ...o, probes, pids, reads: () => readdirSync(dir).filter(f => f.startsWith("slot.")).sort() };
}
// Roomy on purpose: the machine may be loaded, and a git that is slow to start must not turn these into timing tests.
const realLimits = { lsRemote: 3000, lsRemoteHedge: 500, cleanup: 500 };
const realRun = (clone: string, probes: Probes) => { const logs: string[] = [], started = Date.now(); return sourceGet("proj_example", { clonePath: clone, branch: "main", enabled: true }, probes, { limits: realLimits, log: l => logs.push(l) }).then(r => ({ r, logs, ms: Date.now() - started })); };
const HEDGE = (a: string, b: string, winner: string, outcome: string) => new RegExp(`ls-remote hedged, A \\d+ms ${a}, B \\d+ms ${b}, winner ${winner}, outcome ${outcome}$`);

it("real git: a read slower than the whole window loses to a second read, and its processes are dead", async () => {
  const s = slowOrigin({ A: 8, B: 0 });
  const x = await realRun(s.clone, s.probes);
  expect(x.r).toMatchObject({ state: "fresh", originHead: git(s.origin, "rev-parse", "main") });
  expect(x.ms).toBeLessThan(realLimits.lsRemote);
  expect(s.reads()).toEqual(["slot.A", "slot.B"]);
  expect(x.logs[0]).toMatch(HEDGE("aborted", "tip", "B", "fresh"));
  // At return, with no waiting: the aborted read's wrapper and its child are not running (a zombie that the OS has
  // not reaped yet does not count as running, and nothing here waits for the OS to reap it).
  for (const pid of s.pids("A")) expect(running(pid)).toBe(false);
}, 20_000);

it("real git: a read that could still have won is aborted when the second read answers sooner", async () => {
  const s = slowOrigin({ A: 2, B: 0 });
  const x = await realRun(s.clone, s.probes);
  expect(x.r.state).toBe("fresh");
  expect(x.ms).toBeLessThan(1800);
  expect(s.reads()).toEqual(["slot.A", "slot.B"]);
  expect(x.logs[0]).toMatch(HEDGE("aborted", "tip", "B", "fresh"));
  for (const pid of s.pids("A")) expect(running(pid)).toBe(false);
}, 20_000);

it("real git: two slow reads end unreachable inside the window plus cleanup with every process dead", async () => {
  const s = slowOrigin({ A: 8, B: 8 });
  const x = await realRun(s.clone, s.probes);
  expect(x.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: git timed out" });
  expect(x.ms).toBeLessThan(realLimits.lsRemote + realLimits.cleanup + 300);
  expect(x.logs[0]).toMatch(HEDGE("timeout", "timeout", "none", "unreachable"));
  for (const att of ["A", "B"] as const) for (const pid of s.pids(att)) expect(running(pid)).toBe(false);
}, 20_000);

// ---- HTTPS freshness read ----

const GH = "/opt/it's a path/gh";
const PREP_URL = "git@github.com:example/repo.git", HTTPS_URL = "https://github.com/example/repo";
type Call = { kind: "S" | "H" | "cfg" | "eff"; clone: string; args: string[]; limit: number; signal: AbortSignal | undefined; at: number; env: NodeJS.ProcessEnv | undefined };
type HttpsOpts = {
  s: LsStep[]; h?: LsStep; gh?: string | null; dirty?: boolean; branch?: string;
  /**
   * The effective-URL read answers after `after` ms; `urls` is the output of `config --get-all -z`. `lateAbort`: answers the abort that late.
   * `ignoreLimit`: does not time out at its own limit (a probe that is still pending at the deadline).
   * `spinTo`: blocks the event loop from `after` until that many ms after the start, then answers: the answer arrives after the
   * preparation deadline but before the timer callbacks that are due have run.
   */
  prep?: { after: number; eff?: string; urls?: string; vcs?: string; lateAbort?: number; ignoreLimit?: boolean; spinTo?: number };
};
function httpsProbes(o: HttpsOpts) {
  const calls: Call[] = [], started = Date.now(), counts = { S: 0 };
  let prepSettled = false;
  const later = (call: Call, after: number, res: GitResult, abortDelay = 0, opts: { ignoreLimit?: boolean; spinTo?: number } = {}) => new Promise<GitResult>(resolve => {
    const end = (r: GitResult) => { clearTimeout(timer); clearTimeout(done); resolve(r); };
    const timer = opts.ignoreLimit ? undefined : setTimeout(() => end({ code: -1, out: "", err: "git timed out" }), call.limit);
    const done = setTimeout(() => { while (opts.spinTo && Date.now() - started < opts.spinTo); end(res); }, after);
    call.signal?.addEventListener("abort", () => { clearTimeout(done); setTimeout(() => end({ code: -1, out: "", err: "git aborted" }), abortDelay); }, { once: true });
  });
  const probes: Probes = {
    realpath: p => p, mtime: () => null, now: () => Date.now(), ghPath: () => o.gh === undefined ? GH : o.gh,
    run: (clone, args, limit, _cleanup, signal, env) => {
      const ok = (out = ""): Promise<GitResult> => Promise.resolve({ code: 0, out, err: "" });
      if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") return ok("true\n");
      if (args[0] === "rev-parse" && args[1] === "--symbolic-full-name") return ok(`refs/heads/${o.branch ?? "main"}\n`);
      if (args[0] === "rev-parse" && args[1] === "HEAD") return ok(HEAD + "\n");
      if (args[0] === "rev-parse" && args.includes("--verify")) return Promise.resolve({ code: 1, out: "", err: "" });
      if (args[0] === "rev-parse") return ok(".git\n");
      if (args[0] === "status") return ok(o.dirty ? " M a.txt\n" : "");
      const base = { clone, args, limit, signal, at: Date.now() - started, env };
      if (args[0] === "config" && args.includes("remote.origin.vcs")) { calls.push({ kind: "cfg", ...base }); return o.prep?.vcs !== undefined ? ok(o.prep.vcs + "\0") : Promise.resolve({ code: 1, out: "", err: "" }); }
      if (args[0] === "config") { calls.push({ kind: "cfg", ...base }); return ok(o.prep?.urls ?? PREP_URL + "\0"); }
      if (args[0] === "ls-remote" && args[1] === "--get-url") {
        const call: Call = { kind: "eff", ...base };
        calls.push(call);
        return later(call, o.prep?.after ?? 0, { code: 0, out: (o.prep?.eff ?? PREP_URL) + "\n", err: "" }, o.prep?.lateAbort, o.prep).finally(() => { prepSettled = true; });
      }
      if (args[0] === "ls-remote") {
        const call: Call = { kind: "S", ...base };
        calls.push(call);
        return later(call, o.s[counts.S]!.after, o.s[counts.S++]!.res);
      }
      if (args[0] === "-c") { const call: Call = { kind: "H", ...base }; calls.push(call); return later(call, o.h!.after, o.h!.res); }
      throw new Error("unexpected git call " + args.join(" "));
    },
  };
  return { probes, calls, prepSettled: () => prepSettled };
}
const HX = { lsRemote: 800, lsRemoteHedge: 300, cleanup: 100, local: 200 };
const httpsRun = (o: HttpsOpts, limits: Partial<Limits> = HX) => {
  const h = httpsProbes(o), logs: string[] = [], started = Date.now();
  return sourceGet("proj_example", cfg, h.probes, { limits, log: l => logs.push(l) }).then(r => ({ r, logs, ms: Date.now() - started, calls: h.calls, prepSettled: h.prepSettled }));
};
const kinds = (calls: Call[], k: Call["kind"]) => calls.filter(c => c.kind === k);
const lsErr = (err: string): GitResult => ({ code: 128, out: "", err });
const lsMissing: GitResult = { code: 2, out: "", err: "" };
// A is the HTTPS read, B the SSH read.
const HLOG = (a: string, b: string, winner: "A" | "B" | "none", outcome: string) => new RegExp(`^source\\.get proj_example: ls-remote hedged, A https \\d+ms ${a}, B ssh \\d+ms ${b}, winner ${winner}, outcome ${outcome}$`);

it("https: the check starts one SSH read and one HTTPS read, the HTTPS answer wins, and nothing is left behind", async () => {
  vi.useFakeTimers();
  try {
    const h = httpsProbes({ s: [{ after: never, res: lsTip() }], h: { after: 60, res: lsTip() }, prep: { after: 40 } }), logs: string[] = [];
    // The directory comes from the probe (real file system calls do not follow fake timers).
    const pending = sourceGet("proj_example", cfg, { ...h.probes, makeReadDir: async () => "/probe/read-dir", removeDir: () => {} }, { limits: HX, log: l => logs.push(l) });
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ state: "fresh", originHead: HEAD });
    expect(kinds(h.calls, "S")).toHaveLength(1);
    expect(kinds(h.calls, "S")[0]!.signal!.aborted).toBe(true);
    expect(kinds(h.calls, "H")).toHaveLength(1);
    expect(logs).toEqual([expect.stringMatching(HLOG("tip", "aborted", "A", "fresh"))]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("https: a missing branch is unreachable, a different tip is stale", async () => {
  const missing = await httpsRun({ s: [{ after: never, res: lsTip() }], h: { after: 30, res: lsMissing } });
  expect(missing.r).toMatchObject({ state: "unreachable", reason: "branch main does not exist on origin" });
  const other = await httpsRun({ s: [{ after: never, res: lsTip() }], h: { after: 30, res: lsTip(OTHER) } });
  expect(other.r).toMatchObject({ state: "stale", originHead: OTHER });
  expect(other.logs[0]).toMatch(HLOG("tip", "aborted", "A", "stale"));
});

it("https: a hanging HTTPS read cannot cost an SSH answer that comes late inside the window", async () => {
  const x = await httpsRun({ s: [{ after: 500, res: lsTip() }], h: { after: never, res: lsTip() } });
  expect(x.r.state).toBe("fresh");
  expect(kinds(x.calls, "H")[0]!.signal!.aborted).toBe(true);
  expect(kinds(x.calls, "S")).toHaveLength(1);
  expect(x.ms).toBeLessThan(HX.lsRemote);
  expect(x.logs[0]).toMatch(HLOG("aborted", "tip", "B", "fresh"));
});

it("https: errors are not final while the other read runs, and the first error names the cause", async () => {
  const a = await httpsRun({ s: [{ after: 400, res: lsTip() }], h: { after: 30, res: lsErr("fatal: no credentials") } });
  expect(a.r.state).toBe("fresh");
  const b = await httpsRun({ s: [{ after: never, res: lsTip() }], h: { after: 30, res: lsErr("fatal: no credentials") } });
  expect(b.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: the HTTPS read failed (exit 128)" });
  expect(b.ms).toBeLessThan(HX.lsRemote + HX.cleanup + 100);
  const c = await httpsRun({ s: [{ after: 400, res: lsErr("ssh: reset") }], h: { after: 30, res: lsErr("fatal: no credentials") } });
  expect(c.r).toMatchObject({ reason: "git ls-remote origin failed: the HTTPS read failed (exit 128)" });
  const d = await httpsRun({ s: [{ after: never, res: lsTip() }], h: { after: never, res: lsTip() } });
  expect(d.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: git timed out" });
  expect(d.ms).toBeLessThan(HX.lsRemote + HX.cleanup + 100);
  expect(d.logs[0]).toMatch(HLOG("timeout", "timeout", "none", "unreachable"));
});

it("https: a slow preparation does not delay SSH, and the HTTPS read gets the window that is left", async () => {
  const x = await httpsRun({ s: [{ after: never, res: lsTip() }], h: { after: 30, res: lsTip() }, prep: { after: 150 } });
  expect(x.r.state).toBe("fresh");
  expect(kinds(x.calls, "S")[0]!.limit).toBeGreaterThanOrEqual(HX.lsRemote - 20);
  expect(kinds(x.calls, "H")[0]!.limit).toBeLessThanOrEqual(HX.lsRemote - 150 + 20);
  expect(kinds(x.calls, "H")[0]!.limit).toBeGreaterThan(HX.lsRemote - 150 - 150);
  for (const c of [...kinds(x.calls, "cfg"), ...kinds(x.calls, "eff")]) expect(c.limit).toBeLessThanOrEqual(HX.local);
});

it("https transitions: (a) a preparation still running at the stagger is aborted and awaited, HTTPS stays off, SSH hedges as before", async () => {
  // The local read may take longer than the budget (limit 1000 ms), so the preparation is genuinely still pending at the deadline.
  const x = await httpsRun({ s: [{ after: never, res: lsTip() }, { after: 50, res: lsTip() }], h: { after: 10, res: lsTip() }, prep: { after: 5000, lateAbort: 150, ignoreLimit: true } }, { ...HX, local: 1000 });
  expect(x.r.state).toBe("fresh");
  expect(kinds(x.calls, "eff")[0]!.signal!.aborted).toBe(true);
  expect(x.prepSettled()).toBe(true);
  expect(kinds(x.calls, "H")).toHaveLength(0);
  expect(kinds(x.calls, "S")).toHaveLength(2);
  expect(kinds(x.calls, "S")[1]!.at).toBeGreaterThanOrEqual(HX.lsRemoteHedge - 20);
  expect(kinds(x.calls, "S")[1]!.limit).toBeLessThanOrEqual(HX.lsRemote - HX.lsRemoteHedge + 20);
  expect(x.logs).toEqual([expect.stringMatching(/^source\.get proj_example: ls-remote hedged, A \d+ms aborted, B \d+ms tip, winner B, outcome fresh$/)]);
});

it("https transitions: (a') a preparation that ignores the abort and answers a URL late never starts HTTPS", async () => {
  const h = httpsProbes({ s: [{ after: never, res: lsTip() }, { after: 450, res: lsTip() }], h: { after: 10, res: lsTip() }, prep: { after: 450, ignoreLimit: true } }), inner = h.probes.run;
  const probes: Probes = { ...h.probes, run: (c, args, limit, cleanup, signal, env) => args[1] === "--get-url" ? inner(c, args, limit, cleanup, undefined, env) : inner(c, args, limit, cleanup, signal, env) };
  const r = await sourceGet("proj_example", cfg, probes, { limits: { ...HX, local: 1000 }, log: () => {} });
  expect(r.state).toBe("fresh");
  expect(kinds(h.calls, "H")).toHaveLength(0);
});

it("https transitions: (a'') a URL that arrives after the preparation deadline is refused even before the stagger timer has run", async () => {
  // The preparation answers successfully at 420 ms (deadline 300 ms) while the event loop was blocked, so its answer is
  // processed before the due stagger timer: without the deadline check HTTPS would start and suppress the second SSH read.
  const x = await httpsRun({ s: [{ after: never, res: lsTip() }, { after: 50, res: lsTip() }], h: { after: 10, res: lsTip() }, prep: { after: 250, spinTo: 420, ignoreLimit: true } }, { ...HX, local: 1000 });
  expect(x.r.state).toBe("fresh");
  expect(kinds(x.calls, "H")).toHaveLength(0);
  expect(kinds(x.calls, "S")).toHaveLength(2);
  expect(kinds(x.calls, "S")[1]!.at).toBeGreaterThanOrEqual(HX.lsRemoteHedge - 20);
  expect(x.logs[0]).toMatch(/ls-remote hedged, A \d+ms aborted, B \d+ms tip, winner B, outcome fresh$/);
});

it("https transitions: (b) a definitive SSH answer during the preparation ends the call, HTTPS never starts", async () => {
  const x = await httpsRun({ s: [{ after: 100, res: lsTip() }], h: { after: 10, res: lsTip() }, prep: { after: 250 } });
  expect(x.r.state).toBe("fresh");
  expect(kinds(x.calls, "H")).toHaveLength(0);
  expect(kinds(x.calls, "eff")[0]!.signal!.aborted).toBe(true);
  expect(x.prepSettled()).toBe(true);
  expect(x.logs).toEqual([]);
});

it("https transitions: (c) an SSH error during the preparation is not final when HTTPS then decides", async () => {
  const x = await httpsRun({ s: [{ after: 50, res: lsErr("ssh: reset") }], h: { after: 60, res: lsTip() }, prep: { after: 150 } });
  expect(x.r.state).toBe("fresh");
  expect(kinds(x.calls, "S")).toHaveLength(1);
  expect(kinds(x.calls, "H")).toHaveLength(1);
  expect(x.logs).toEqual([expect.stringMatching(HLOG("tip", "error", "A", "fresh"))]);
});

it("https transitions: (d) an SSH error and no HTTPS URL: the SSH error is the result, no second read", async () => {
  const x = await httpsRun({ s: [{ after: 50, res: lsErr("ssh: reset") }, { after: 10, res: lsTip() }], prep: { after: 150, eff: "git@mirror.example:example/repo.git" } });
  expect(x.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: ssh: reset" });
  expect(kinds(x.calls, "S")).toHaveLength(1);
  expect(kinds(x.calls, "H")).toHaveLength(0);
});

it("https transitions: (e) no HTTPS URL: SSH-only, the second SSH read starts at the stagger counted from the step start", async () => {
  const x = await httpsRun({ s: [{ after: never, res: lsTip() }, { after: 50, res: lsTip() }], prep: { after: 100, eff: "git@mirror.example:example/repo.git" } });
  expect(x.r.state).toBe("fresh");
  expect(kinds(x.calls, "S")).toHaveLength(2);
  expect(kinds(x.calls, "S")[1]!.at).toBeGreaterThanOrEqual(HX.lsRemoteHedge - 20);
  expect(kinds(x.calls, "S")[1]!.at).toBeLessThan(HX.lsRemoteHedge + 150);
  expect(x.logs[0]).toMatch(/ls-remote hedged, A \d+ms aborted, B \d+ms tip, winner B, outcome fresh$/);
});

it("https transitions: (f) without gh, or with two origin URLs, it is exactly the previous behaviour", async () => {
  const none = await httpsRun({ s: [{ after: 10, res: lsErr("fatal: no route") }, { after: 10, res: lsTip() }], gh: null });
  expect(none.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: fatal: no route" });
  expect(none.calls.map(c => c.kind)).toEqual(["S"]);
  const two = await httpsRun({ s: [{ after: 10, res: lsErr("fatal: no route") }, { after: 10, res: lsTip() }], prep: { after: 0, urls: PREP_URL + "\0git@github.com:example/other.git\0" } });
  expect(two.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: fatal: no route" });
  expect(kinds(two.calls, "H")).toHaveLength(0);
  expect(kinds(two.calls, "S")).toHaveLength(1);
  // gh at a path that cannot be quoted as one shell word: SSH only, no preparation at all.
  const odd = await httpsRun({ s: [{ after: 10, res: lsTip() }], gh: "/opt/a\nb/gh" });
  expect(odd.calls.map(c => c.kind)).toEqual(["S"]);
});

it("https: the read names the URL and not origin, runs outside any repository, and gets an isolated environment", async () => {
  vi.stubEnv("GIT_DIR", "/elsewhere/.git"); vi.stubEnv("GIT_WORK_TREE", "/elsewhere"); vi.stubEnv("GIT_INDEX_FILE", "/elsewhere/index");
  vi.stubEnv("GIT_CONFIG", "/elsewhere/config"); vi.stubEnv("GIT_CONFIG_PARAMETERS", "'a.b=c'"); vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "url.x.insteadOf"); vi.stubEnv("GIT_CONFIG_VALUE_0", "y"); vi.stubEnv("GIT_SSH", "/usr/bin/ssh");
  vi.stubEnv("GIT_ASKPASS", "/tmp/askpass"); vi.stubEnv("HTTPS_PROXY", "http://proxy.example:3128");
  try {
    const x = await httpsRun({ s: [{ after: never, res: lsTip() }], h: { after: 30, res: lsTip() } });
    expect(x.r.state).toBe("fresh");
    const h = kinds(x.calls, "H")[0]!;
    // A fresh empty directory in the OS temp directory, outside any repository whatever the temp directory is inside of.
    expect(dirname(h.clone)).toBe(tmpdir());
    expect(h.env!.GIT_CEILING_DIRECTORIES).toBe(dirname(h.clone));
    expect(existsSync(h.clone)).toBe(false);
    for (const c of [...kinds(x.calls, "cfg"), ...kinds(x.calls, "eff")]) { expect(c.env).not.toHaveProperty("GIT_CONFIG"); expect(c.clone).not.toBe(h.clone); }
    expect(h.args).not.toContain("origin");
    expect(h.args).toEqual(["-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "credential.helper=!'/opt/it'\\''s a path/gh' auth git-credential", "-c", "core.askPass=/usr/bin/false", "ls-remote", "--exit-code", HTTPS_URL, "refs/heads/main"]);
    for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_SSH"]) expect(h.env).not.toHaveProperty(k);
    expect(h.env).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "https", GIT_SSH_COMMAND: "false", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/usr/bin/false", SSH_ASKPASS: "/usr/bin/false", HTTPS_PROXY: "http://proxy.example:3128" });
    expect(httpsReadEnv({}).GIT_ALLOW_PROTOCOL).toBe("https");
    // The SSH read and the local reads keep the default environment and the clone.
    expect(kinds(x.calls, "S")[0]!.env).toBeUndefined();
    expect(kinds(x.calls, "S")[0]!.args).toEqual(["ls-remote", "--exit-code", "origin", "refs/heads/main"]);
  } finally { vi.unstubAllEnvs(); }
});

it("https: a dirty clone, another branch and a missing clone still make no ls-remote or preparation call", async () => {
  const dirty = await httpsRun({ s: [{ after: 10, res: lsTip() }], h: { after: 10, res: lsTip() }, dirty: true });
  expect(dirty.r.state).toBe("dirty");
  const wrong = await httpsRun({ s: [{ after: 10, res: lsTip() }], h: { after: 10, res: lsTip() }, branch: "other" });
  expect(wrong.r.state).toBe("wrong_branch");
  const missing = await sourceGet("proj_example", cfg, { ...httpsProbes({ s: [] }).probes, realpath: () => { throw new Error("ENOENT"); } }, { limits: HX });
  expect(missing.state).toBe("missing");
  expect(dirty.calls.length + wrong.calls.length).toBe(0);
});

it("githubHttps accepts the three GitHub shapes with and without .git, and nothing else", () => {
  for (const u of ["git@github.com:example/repo.git", "git@github.com:example/repo", "ssh://git@github.com/example/repo.git", "ssh://git@github.com/example/repo", "https://github.com/example/repo.git", "https://github.com/example/repo"]) expect(githubHttps(u)).toBe(HTTPS_URL);
  expect(githubHttps("git@github.com:example/my.repo-1.git")).toBe("https://github.com/example/my.repo-1");
  for (const u of ["git@mirror.example:example/repo.git", "https://mirror.example/example/repo", "https://github.com.evil.example/example/repo", "ssh://git@github.com:2222/example/repo.git", "https://user:token@github.com/example/repo.git",
    "ssh://github.com/example/repo", "git@github.com:example", "git@github.com:example/repo/extra", "http://github.com/example/repo", "git@github.com:/example/repo", "file:///srv/example/repo", "origin", "", "git@github.com:example/..", "git@github.com:example/repo.git\n"]) expect(githubHttps(u), u).toBeNull();
});

/** A real clone whose origin is `url`; `rules` are `insteadOf` rules set in the clone's own configuration. */
function originClone(url: string, rules: [string, string][] = [], extraUrls: string[] = []) {
  const clone = makeClone();
  git(clone, "remote", "add", "origin", url);
  for (const u of extraUrls) git(clone, "config", "--add", "remote.origin.url", u);
  for (const [to, from] of rules) git(clone, "config", `url.${to}.insteadOf`, from);
  return clone;
}
const originOf = (clone: string) => httpsOrigin(args => runGit(clone, args, 5000, 500));
const effective = (clone: string) => git(clone, "ls-remote", "--get-url", "origin");

it("httpsOrigin: names the repository that git reads for origin, after insteadOf rules", async () => {
  const plain = originClone("git@github.com:example-org/repo.git");
  expect(await originOf(plain)).toBe("https://github.com/example-org/repo");
  expect(await originOf(originClone("ssh://git@github.com/example-org/repo"))).toBe("https://github.com/example-org/repo");
  expect(await originOf(originClone("https://github.com/example-org/repo.git"))).toBe("https://github.com/example-org/repo");
  // An organisation rewrite: HTTPS names the rewritten repository, which is what `--get-url` says.
  const rewritten = originClone("https://github.com/example-org/repo.git", [["git@github.com:example-new/", "https://github.com/example-org/"]]);
  expect(effective(rewritten)).toBe("git@github.com:example-new/repo.git");
  expect(await originOf(rewritten)).toBe("https://github.com/example-new/repo");
  // A host rewrite to a mirror, a port and embedded credentials: SSH-only.
  const mirror = originClone("git@github.com:example-org/repo.git", [["git@mirror.example:", "git@github.com:"]]);
  expect(effective(mirror)).toBe("git@mirror.example:example-org/repo.git");
  expect(await originOf(mirror)).toBeNull();
  expect(await originOf(originClone("ssh://git@github.com:2222/example-org/repo.git"))).toBeNull();
  expect(await originOf(originClone("https://user:token@github.com/example-org/repo.git"))).toBeNull();
  expect(await originOf(originClone("git@mirror.example:example-org/repo.git"))).toBeNull();
  // Two values of remote.origin.url: not safe to name one of them.
  expect(await originOf(originClone("git@github.com:example-org/repo.git", [], ["git@github.com:example-org/other.git"]))).toBeNull();
  // No origin at all.
  expect(await originOf(makeClone())).toBeNull();
});

// Real git against local servers: the HTTPS read goes through runGit like production, with the protocol as the only injected difference.
const fakeTool = (name: string, body: string) => { const dir = join(tmp(), "a b'c"); mkdirSync(dir); const f = join(dir, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };
const hostile = (origin: string, other: string, home: string): NodeJS.ProcessEnv => ({
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url./nonexistent-a/.insteadOf", GIT_CONFIG_VALUE_0: origin, GIT_DIR: join(other, ".git"), HOME: home,
});

it("real git: the HTTPS read ignores injected and global configuration and a foreign repository, and the unisolated read does not", async () => {
  const o = makeOrigin(), other = makeClone(), home = tmp(), gh = fakeTool("gh", "exit 1");
  writeFileSync(join(home, ".gitconfig"), `[url "/nonexistent-b/"]\n\tinsteadOf = ${o.origin}\n`);
  const bad = hostile(o.origin, other, home), args = httpsReadArgs(o.origin, "refs/heads/main", gh)!;
  const isolated = await runGit(tmpdir(), args, 15_000, 500, undefined, httpsReadEnv({ ...process.env, ...bad }, "file"));
  expect(isolated).toMatchObject({ code: 0 });
  expect(isolated.out).toContain(git(o.origin, "rev-parse", "refs/heads/main") + "\trefs/heads/main");
  // Control: the same read with an inherited environment fails, so the pass above proves the isolation.
  const control = await runGit(tmpdir(), args, 15_000, 500, undefined, { ...process.env, ...bad, GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0" });
  expect(control.code).not.toBe(0);
  // The URL itself is unchanged under the production environment and arguments, with no transport involved.
  const url = "https://github.com/example/repo", show = httpsReadArgs(url, "refs/heads/main", gh)!.map(a => a === "--exit-code" ? "--get-url" : a).slice(0, -1);
  const prod = await runGit(tmpdir(), show, 15_000, 500, undefined, httpsReadEnv({ ...process.env, ...hostile(url, other, home) }));
  expect(prod.out.trim()).toBe(url);
  const rewritten = await runGit(tmpdir(), show, 15_000, 500, undefined, { ...process.env, ...hostile(url, other, home) });
  expect(rewritten.out.trim()).not.toBe(url);
}, 30_000);

async function authServer() {
  const server: Server = createServer((_req, res) => { res.writeHead(401, { "WWW-Authenticate": 'Basic realm="example"' }); res.end(); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/example/repo`;
}

it("real git: a login prompt is suppressed completely: a failing helper never reaches an askpass script, a control run does", async () => {
  const url = await authServer(), marker = join(tmp(), "asked"), askpass = fakeTool("askpass", `: > '${marker}'\necho x`), gh = fakeTool("gh", "exit 1");
  const args = httpsReadArgs(url, "refs/heads/main", gh)!;
  const isolated = await runGit(tmpdir(), args, 15_000, 500, undefined, httpsReadEnv({ ...process.env, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass }, "http"));
  expect(isolated.code).not.toBe(0);
  expect(existsSync(marker)).toBe(false);
  const i = args.indexOf("core.askPass=/usr/bin/false"), loose = [...args.slice(0, i - 1), ...args.slice(i + 1)];
  await runGit(tmpdir(), loose, 15_000, 500, undefined, { ...httpsReadEnv({ ...process.env }, "http"), GIT_ASKPASS: askpass, SSH_ASKPASS: askpass });
  expect(existsSync(marker)).toBe(true);
}, 30_000);

it("real git: an aborted HTTPS read leaves no credential helper running", async () => {
  const url = await authServer(), dir = tmp(), pidFile = join(dir, "pid"), sleepFile = join(dir, "sleep");
  const gh = fakeTool("gh", `echo $$ > '${pidFile}'\nsleep 300 &\necho $! > '${sleepFile}'\nwait`);
  const ac = new AbortController(), started = Date.now(), run = runGit(tmpdir(), httpsReadArgs(url, "refs/heads/main", gh)!, 20_000, 300, ac.signal, httpsReadEnv({ ...process.env }, "http"));
  await vi.waitFor(() => expect(existsSync(sleepFile) && readFileSync(sleepFile, "utf8").trim() !== "").toBe(true), { timeout: 10_000 });
  ac.abort();
  expect(await run).toEqual({ code: -1, out: "", err: "git aborted" });
  expect(Date.now() - started).toBeLessThan(5000);
  // A killed process can still be exiting for a moment on a loaded machine.
  for (const f of [pidFile, sleepFile]) await vi.waitFor(() => expect(running(Number(readFileSync(f, "utf8").trim()))).toBe(false), { timeout: 2000 });
}, 30_000);

it("httpsOrigin: whitespace that belongs to a configured URL is never repaired, and a URL that GIT_CONFIG hides is still seen", async () => {
  // Git keeps trailing whitespace of a quoted value: this is not the GitHub URL it looks like.
  const spaced = originClone("git@github.com:example-org/repo.git ");
  // (`git()` trims its output, so read the raw bytes; the configured value is what a rewrite rule of the machine cannot change.)
  expect(execFileSync("git", ["-C", spaced, "config", "remote.origin.url"], { encoding: "utf8" })).toBe("git@github.com:example-org/repo.git \n");
  expect(await originOf(spaced)).toBeNull();
  expect(await originOf(originClone("git@github.com:example-org/repo.git\t"))).toBeNull();
  expect(await originOf(originClone(" git@github.com:example-org/repo.git"))).toBeNull();
  // Two URLs where GIT_CONFIG shows `git config` only one of them: ls-remote ignores GIT_CONFIG, so the preparation must not obey it either.
  const two = originClone("git@github.com:example-org/repo.git", [], ["git@github.com:example-org/other.git"]);
  const hidden = join(tmp(), "hidden.config");
  writeFileSync(hidden, '[remote "origin"]\n\turl = git@github.com:example-org/repo.git\n');
  vi.stubEnv("GIT_CONFIG", hidden);
  try {
    // Control: the default environment obeys GIT_CONFIG and sees one value.
    expect(await httpsOrigin(args => runGit(two, args, 5000, 500))).not.toBeNull();
    expect(await httpsOrigin(args => runGit(two, args, 5000, 500, undefined, prepEnv()))).toBeNull();
    expect(prepEnv()).not.toHaveProperty("GIT_CONFIG");
  } finally { vi.unstubAllEnvs(); }
});

it("real git: the HTTPS read cannot discover the repository its temporary directory happens to sit in", async () => {
  const o = makeOrigin(), repo = tmp(), gh = fakeTool("gh", "exit 1");
  git(repo, "init", "-q");
  // The repository's own configuration would send this URL to a path that does not exist.
  git(repo, "config", "url./nonexistent-c/.insteadOf", o.origin);
  mkdirSync(join(repo, "tmp"));
  const dir = await makeReadDir(join(repo, "tmp")), args = httpsReadArgs(o.origin, "refs/heads/main", gh)!, env = httpsReadEnv({ ...process.env }, "file", dir);
  expect(env.GIT_CEILING_DIRECTORIES).toBe(join(repo, "tmp"));
  const read = await runGit(dir, args, 15_000, 500, undefined, env);
  expect(read).toMatchObject({ code: 0 });
  expect(read.out).toContain(git(o.origin, "rev-parse", "refs/heads/main") + "\trefs/heads/main");
  // Control: the same read without the ceiling finds the repository, applies its rule and fails.
  const { GIT_CEILING_DIRECTORIES: _ceiling, ...open } = env;
  expect((await runGit(dir, args, 15_000, 500, undefined, open)).code).not.toBe(0);
}, 30_000);

it("https: a failing cleanup of the read directory never discards git's result or the SSH fallback", async () => {
  const dirs: string[] = [];
  const run = async (o: HttpsOpts) => {
    const h = httpsProbes(o), logs: string[] = [];
    const r = await sourceGet("proj_example", cfg, { ...h.probes, removeDir: d => { dirs.push(d); throw new Error("EIO: storage unavailable"); } }, { limits: HX, log: l => logs.push(l) });
    return { r, logs, calls: h.calls };
  };
  // HTTPS fails and its cleanup throws while SSH is still pending: SSH's tip still gives fresh.
  const a = await run({ s: [{ after: 400, res: lsTip() }], h: { after: 30, res: lsErr("fatal: no credentials") } });
  expect(a.r).toMatchObject({ state: "fresh", originHead: HEAD });
  expect(a.logs[0]).toMatch(HLOG("error", "tip", "B", "fresh"));
  // HTTPS answers and its cleanup throws: the answer is kept and SSH is aborted.
  const b = await run({ s: [{ after: never, res: lsTip() }], h: { after: 30, res: lsTip() } });
  expect(b.r.state).toBe("fresh");
  expect(kinds(b.calls, "S")[0]!.signal!.aborted).toBe(true);
  expect(dirs).toHaveLength(2);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

it("https: a temporary directory that is relative or whose path contains the list separator means SSH only", async () => {
  for (const bad of [join(tmp(), "a:b"), "relative-tmp", "./relative-tmp"]) {
    vi.stubEnv("TMPDIR", bad);
    try {
      const x = await httpsRun({ s: [{ after: never, res: lsTip() }, { after: 50, res: lsTip() }], h: { after: 10, res: lsTip() } });
      expect(x.r.state, bad).toBe("fresh");
      expect(x.calls.map(c => c.kind), bad).toEqual(["S", "S"]);
      expect(x.logs[0], bad).toMatch(/ls-remote hedged, A \d+ms aborted, B \d+ms tip, winner B, outcome fresh$/);
    } finally { vi.unstubAllEnvs(); }
  }
  expect(usableReadBase("/var/tmp")).toBe(true);
  expect([usableReadBase("tmp"), usableReadBase("/a:b"), usableReadBase("")]).toEqual([false, false, false]);
  await expect(makeReadDir("relative-tmp")).rejects.toThrow();
});

it("real git: a temporary path with the list separator under a repository is refused, because its ceiling would not hold", async () => {
  const o = makeOrigin(), repo = tmp(), gh = fakeTool("gh", "exit 1");
  git(repo, "init", "-q");
  git(repo, "config", "url./nonexistent-d/.insteadOf", o.origin);
  const base = join(repo, "a:b");
  mkdirSync(base);
  await expect(makeReadDir(base)).rejects.toThrow();
  // The hazard: a ceiling list built from that parent is read as `<repo>/a` and `b`, the repository is discovered and its rule applies.
  const dir = join(base, "x"), args = httpsReadArgs(o.origin, "refs/heads/main", gh)!;
  mkdirSync(dir);
  const env = { ...httpsReadEnv({ ...process.env }, "file"), GIT_CEILING_DIRECTORIES: base };
  expect((await runGit(dir, args, 15_000, 500, undefined, env)).code).not.toBe(0);
  // A parent without the separator holds, and the read finds the intended tip.
  const okBase = join(repo, "ok");
  mkdirSync(okBase);
  const okDir = await makeReadDir(okBase), read = await runGit(okDir, args, 15_000, 500, undefined, httpsReadEnv({ ...process.env }, "file", okDir));
  expect(read.out).toContain(git(o.origin, "rev-parse", "refs/heads/main") + "\trefs/heads/main");
}, 30_000);

it("httpsOrigin: a remote helper (remote.origin.vcs) or an unreadable setting means SSH only", async () => {
  const url = "git@github.com:example-org/repo.git";
  expect(await originOf(originClone(url))).toBe("https://github.com/example-org/repo");
  const helper = originClone(url);
  git(helper, "config", "remote.origin.vcs", "example");
  expect(await originOf(helper)).toBeNull();
  const empty = originClone(url);
  git(empty, "config", "remote.origin.vcs", "");
  expect(await originOf(empty)).toBeNull();
  // The setting cannot be read: not offered either.
  expect(await httpsOrigin(async args => args.includes("remote.origin.vcs") ? { code: -1, out: "", err: "git timed out" } : { code: 0, out: args[0] === "config" ? url + "\0" : url + "\n", err: "" })).toBeNull();
  // Fake probes: the call keeps the old SSH hedge.
  const x = await httpsRun({ s: [{ after: never, res: lsTip() }, { after: 50, res: lsTip() }], h: { after: 10, res: lsTip() }, prep: { after: 0, vcs: "example" } });
  expect(x.r.state).toBe("fresh");
  expect(x.calls.filter(c => c.kind === "H")).toHaveLength(0);
  expect(x.calls.filter(c => c.kind === "S")).toHaveLength(2);
});

it("https: a throwing or rejecting HTTPS runner or preparation never costs the SSH answer", async () => {
  const wrap = (o: HttpsOpts, pick: (args: string[]) => "sync" | "reject" | undefined) => {
    const h = httpsProbes(o), logs: string[] = [];
    const probes: Probes = { ...h.probes, run: (c, args, limit, cleanup, signal, env) => {
      const how = pick(args);
      if (how === "sync") throw new Error("spawn E2BIG https://secret-user:secret-token@github.com/example/repo");
      if (how === "reject") return Promise.reject(new Error("spawn E2BIG"));
      return h.probes.run(c, args, limit, cleanup, signal, env);
    } };
    return sourceGet("proj_example", cfg, probes, { limits: HX, log: l => logs.push(l) }).then(r => ({ r, logs, calls: h.calls }));
  };
  const isH = (args: string[]) => args[0] === "-c";
  for (const how of ["sync", "reject"] as const) {
    const x = await wrap({ s: [{ after: 300, res: lsTip() }], h: { after: 10, res: lsTip() } }, args => isH(args) ? how : undefined);
    expect(x.r, how).toMatchObject({ state: "fresh", originHead: HEAD });
    expect(x.logs[0], how).toMatch(HLOG("error", "tip", "B", "fresh"));
    expect(x.logs.join("\n")).not.toMatch(/secret|github\.com/);
    // The preparation throws: SSH-only, the old hedge, SSH decides.
    const y = await wrap({ s: [{ after: never, res: lsTip() }, { after: 50, res: lsTip() }], h: { after: 10, res: lsTip() } }, args => args[0] === "config" ? how : undefined);
    expect(y.r.state, how).toBe("fresh");
    expect(y.logs[0], how).toMatch(/ls-remote hedged, A \d+ms aborted, B \d+ms tip, winner B, outcome fresh$/);
  }
});

it("https: a read directory that is slower than the budget or than the decision never gets git started", async () => {
  const made: string[] = [];
  const slow = (ms: number): Pick<Probes, "makeReadDir" | "removeDir"> => ({
    makeReadDir: async base => { await sleep(ms); const d = mkdtempSync(join(base, "pi-slow-")); made.push(d); return d; },
    removeDir: d => rmSync(d, { recursive: true, force: true }),
  });
  // SSH answers while the directory is still being made: fresh, git never spawned for HTTPS.
  const a = httpsProbes({ s: [{ after: 300, res: lsTip() }], h: { after: 10, res: lsTip() } });
  const ra = await sourceGet("proj_example", cfg, { ...a.probes, ...slow(600) }, { limits: HX, log: () => {} });
  expect(ra.state).toBe("fresh");
  expect(kinds(a.calls, "H")).toHaveLength(0);
  // Nothing answers: the call ends inside the window although the directory is still not there, and git is never spawned.
  const b = httpsProbes({ s: [{ after: never, res: lsTip() }], h: { after: 10, res: lsTip() } }), started = Date.now();
  const rb = await sourceGet("proj_example", cfg, { ...b.probes, ...slow(1500) }, { limits: HX, log: () => {} });
  expect(rb).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: git timed out" });
  expect(Date.now() - started).toBeLessThan(HX.lsRemote + HX.cleanup + 200);
  expect(kinds(b.calls, "H")).toHaveLength(0);
  // A directory that arrives late is removed.
  await vi.waitFor(() => { expect(made).toHaveLength(2); for (const d of made) expect(existsSync(d)).toBe(false); }, { timeout: 5000 });
});

// Fake clock for the tests that assert moments: Date and performance move only when the test advances them.
const FAKE: NonNullable<Parameters<typeof vi.useFakeTimers>[0]> = { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] };
const flagOf = (p: Promise<unknown>) => { const f = { done: false }; void p.then(() => { f.done = true; }, () => { f.done = true; }); return f; };
const fakeDir: Pick<Probes, "makeReadDir"> = { makeReadDir: async () => "/probe/read-dir" };

it("https: a removal of the read directory that never completes does not change the decision and is awaited only to its bound", async () => {
  // HTTPS matches HEAD at once, SSH errors early, the removal never completes: fresh, and the call waits for the removal only up to its bound (700 ms, before the cutoff at 800 ms).
  vi.useFakeTimers(FAKE);
  try {
    const a = httpsProbes({ s: [{ after: 20, res: lsErr("ssh: reset") }], h: { after: 5, res: lsTip() } }), logs: string[] = [];
    const call = sourceGet("proj_example", cfg, { ...a.probes, ...fakeDir, removeDir: () => new Promise<void>(() => {}) }, { limits: HX, log: l => logs.push(l) });
    const flag = flagOf(call);
    await vi.advanceTimersByTimeAsync(600);
    expect(flag.done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(flag.done).toBe(true);
    expect(await call).toMatchObject({ state: "fresh", originHead: HEAD });
    expect(logs[0]).toMatch(HLOG("tip", "(?:aborted|error)", "A", "fresh"));
  } finally { vi.useRealTimers(); }
});

it("https: an earlier HTTPS answer wins over a later different SSH tip while the removal is slow", async () => {
  const b = httpsProbes({ s: [{ after: 100, res: lsTip(OTHER) }], h: { after: 5, res: lsTip() } }), logsB: string[] = [];
  const rb = await sourceGet("proj_example", cfg, { ...b.probes, removeDir: async () => { await sleep(300); } }, { limits: HX, log: l => logsB.push(l) });
  expect(rb).toMatchObject({ state: "fresh", originHead: HEAD });
  expect(logsB[0]).toMatch(HLOG("tip", "aborted", "A", "fresh"));
});

it("https: when SSH wins while the HTTPS git still runs, the call also waits (bounded) for the removal that the aborted read starts", async () => {
  const dirs: string[] = [];
  let release!: () => void, asked = false, returned = false;
  const held = new Promise<void>(r => { release = r; });
  const h = httpsProbes({ s: [{ after: 150, res: lsTip() }], h: { after: never, res: lsTip() } }), logs: string[] = [];
  const call = sourceGet("proj_example", cfg, { ...h.probes, removeDir: d => { dirs.push(d); asked = true; return held; } }, { limits: HX, log: l => logs.push(l) }).finally(() => { returned = true; });
  await vi.waitFor(() => expect(asked).toBe(true));
  await sleep(150);
  // SSH has answered and the HTTPS git has been aborted, but the removal is still held: the call is still pending.
  expect(kinds(h.calls, "S")[0]!.at).toBeLessThan(200);
  expect(kinds(h.calls, "H")[0]!.signal!.aborted).toBe(true);
  expect(returned).toBe(false);
  release();
  const r = await call;
  expect(r).toMatchObject({ state: "fresh", originHead: HEAD });
  expect(logs[0]).toMatch(HLOG("aborted", "tip", "B", "fresh"));
  expect(dirs).toHaveLength(1);
  rmSync(dirs[0]!, { recursive: true, force: true });
});

it("https: a late SSH win is never pushed past the window by a stalled removal", async () => {
  // SSH answers at 680 ms of an 800 ms window, the HTTPS git is aborted at once, the removal is held: the call returns exactly at the cutoff.
  vi.useFakeTimers(FAKE);
  try {
    let release!: () => void, asked = false, removalDone = false;
    const held = new Promise<void>(r => { release = r; });
    const h = httpsProbes({ s: [{ after: 680, res: lsTip() }], h: { after: never, res: lsTip() } });
    const call = sourceGet("proj_example", cfg, { ...h.probes, ...fakeDir, removeDir: async () => { asked = true; await held; removalDone = true; } }, { limits: HX, log: () => {} });
    const flag = flagOf(call);
    await vi.advanceTimersByTimeAsync(679);
    expect(asked).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(kinds(h.calls, "H")[0]!.signal!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1); // the aborted HTTPS read settles on the next tick and starts its removal
    expect(asked).toBe(true);
    await vi.advanceTimersByTimeAsync(118);
    expect(flag.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(flag.done).toBe(true);
    expect(await call).toMatchObject({ state: "fresh", originHead: HEAD });
    expect(removalDone).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(removalDone).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("https: a removal that is faster than the rest of the window is awaited", async () => {
  const quick = httpsProbes({ s: [{ after: 150, res: lsTip() }], h: { after: never, res: lsTip() } }), more: string[] = [];
  let quickDone = false;
  const q = await sourceGet("proj_example", cfg, { ...quick.probes, removeDir: async d => { more.push(d); await sleep(100); quickDone = true; } }, { limits: HX, log: () => {} });
  expect(q.state).toBe("fresh");
  expect(quickDone).toBe(true);
  for (const d of more) rmSync(d, { recursive: true, force: true });
});

const SECRETS = "fatal: unable to access 'https://example.invalid/owner/repo/': The requested URL returned error: 403 token=sk-test-0123456789";
it("https: an HTTPS error never puts the address or a token into the reason, the CLI text or the log", async () => {
  // HTTPS fails with an address and a token-looking string in its stderr, SSH times out: the reason is neutral.
  const x = await httpsRun({ s: [{ after: never, res: lsTip() }], h: { after: 30, res: lsErr(SECRETS) } });
  expect(x.r).toMatchObject({ state: "unreachable", reason: "git ls-remote origin failed: the HTTPS read failed (exit 128)" });
  for (const text of [x.r.reason!, ...x.logs]) { expect(text).not.toContain("://"); expect(text).not.toContain("sk-test"); expect(text).not.toContain("example.invalid"); }
  // Classification and ordering are unchanged: a timeout of HTTPS leaves the SSH error text, an SSH error that came first stays first, timeout and abort pass as they are.
  const a = await httpsRun({ s: [{ after: 100, res: lsErr("fatal: auth") }], h: { after: never, res: lsTip() } });
  expect(a.r).toMatchObject({ reason: "git ls-remote origin failed: fatal: auth" });
  const b = await httpsRun({ s: [{ after: 30, res: lsErr("fatal: auth") }], h: { after: 100, res: lsErr(SECRETS) } });
  expect(b.r).toMatchObject({ reason: "git ls-remote origin failed: fatal: auth" });
  const c = await httpsRun({ s: [{ after: never, res: lsTip() }], h: { after: never, res: lsTip() } });
  expect(c.r).toMatchObject({ reason: "git ls-remote origin failed: git timed out" });
  expect(neutralHttps({ code: -1, out: "", err: "git aborted" })).toEqual({ code: -1, out: "", err: "git aborted" });
  expect(neutralHttps({ code: 2, out: "", err: "" })).toEqual({ code: 2, out: "", err: "" });
  expect(neutralHttps({ code: -1, out: "x", err: "git is not installed" })).toEqual({ code: -1, out: "", err: "the HTTPS read failed (exit -1)" });
});

it("real git: a refused HTTPS request names the address in git's own text, and the reason of the call does not", async () => {
  const server: Server = createServer((_req, res) => { res.writeHead(403); res.end(); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  const loopback = `http://127.0.0.1:${(server.address() as { port: number }).port}/owner/repo`, gh = fakeTool("gh", "exit 1");
  const dir = await makeReadDir();
  dirs.push(dir);
  // The premise: git's first stderr line carries the whole address.
  const raw = await runGit(dir, httpsReadArgs(loopback, "refs/heads/main", gh)!, 15_000, 500, undefined, httpsReadEnv({ ...process.env }, "http", dir));
  expect(raw.code).not.toBe(0);
  expect(raw.err).toContain(loopback);
  // The call: the HTTPS read goes to the loopback server through real git, SSH never answers.
  const h = httpsProbes({ s: [{ after: never, res: lsTip() }], h: { after: 10, res: lsTip() } });
  const probes: Probes = { ...h.probes, run: (c, args, limit, cleanup, signal, env) => args[0] === "-c"
    ? realProbes.run(c, args.map(a => a === HTTPS_URL ? loopback : a), limit, cleanup, signal, { ...env, GIT_ALLOW_PROTOCOL: "http" })
    : h.probes.run(c, args, limit, cleanup, signal, env) };
  const logs: string[] = [], r = await sourceGet("proj_example", cfg, probes, { limits: { ...HX, lsRemote: 1500 }, log: l => logs.push(l) });
  expect(r).toMatchObject({ state: "unreachable", reason: expect.stringMatching(/^git ls-remote origin failed: the HTTPS read failed \(exit \d+\)$/) });
  for (const text of [r.reason!, ...logs]) { expect(text).not.toContain("://"); expect(text).not.toContain("127.0.0.1"); }
}, 30_000);

// ---- what Spawn Gate adds around the moved source ----

const GATE = "Spawn Gate requires an admission";
const gate = (h: Awaited<ReturnType<typeof setup>>, key: string, value: unknown) => h.rpc("config.set", { projectId: "proj_example", key, value });

it("gives every session the root, before the gate lines when the gate is on, each once", async () => {
  const h = await setup(), clone = makeClone("x".repeat(ROOT_CAP));
  await h.configure("proj_example", { clonePath: clone });
  const root = `Project process root, read from ${join(clone, "ROOT.md")} on branch main. Relative links in it resolve from ${clone}.\n\n${"x".repeat(ROOT_CAP)}`;
  // A thread that Spawn Gate did not start, in a project with the gate off.
  expect(h.host.harness.registrations.instructionProvider!({ threadId: "thr_manual", projectId: "proj_example" })).toBe(root);
  await gate(h, "enabled", true);
  const both = h.instructions("proj_example")!;
  expect(both.startsWith(`${root}\n\n${GATE}`)).toBe(true);
  expect(both.split("Project process root")).toHaveLength(2);
  expect(both.split(GATE)).toHaveLength(2);
  // The gate alone still speaks for a project without a source.
  await h.set("proj_example", "enabled", false);
  expect(h.instructions("proj_example")!.startsWith(GATE)).toBe(true);
});

it("saves the gate switch and the admission lifetime when a skill clash appears later, and only skips the skill", async () => {
  const h = await setup(), one = makeClone("r"), two = makeClone("r");
  await h.configure("proj_example", { clonePath: one });
  await h.configure("proj_other", { clonePath: two });
  writeSkill(one, "review"); writeSkill(two, "review");
  await gate(h, "enabled", true);
  await gate(h, "ttlMinutes", 20);
  await gate(h, "sourceAllowSync", true);
  await h.set("proj_example", "enabled", true); // already on: no clash check
  h.old();
  expect(h.skills("proj_example")).toEqual([OWN_SKILL]);
  for (const key of ["clonePath", "branch", "rootFile"]) {
    await expect(h.set("proj_example", key, "")).rejects.toThrow("cannot be emptied while it is on");
  }
  await h.set("proj_example", "enabled", false);
  await h.set("proj_example", "rootFile", "");
});

it("answers not_configured while the own source is off, and names no supplier", async () => {
  const h = await setup();
  expect(await h.rpc("source.get", { projectId: "proj_example" })).toMatchObject({ state: "not_configured", enabled: false });
  expect(await h.rpc("source.detail", { projectId: "proj_example" })).toEqual({
    supplier: "none", detail: null,
    roles: { enabled: false, gateEnabled: false, catalogAvailable: false, catalog: [], files: [] },
  });
});

it("launches from the own source, and refuses a stale one", async () => {
  const h = await setup(), o = makeOrigin();
  h.host.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example" }));
  await h.configure("proj_example", { clonePath: o.clone, rootFile: "a.txt" });
  await gate(h, "instructionFile", "a.txt");
  const tip = git(o.origin, "rev-parse", "main");
  const mint = () => h.rpc("mint", { projectId: "proj_example", parentThreadId: "thr_parent", brief: "Review the change." });
  expect((await mint()).token).toEqual(expect.any(String));
  expect(await h.rpc("source.get", { projectId: "proj_example" })).toMatchObject({ state: "fresh", head: tip });
  expect(await h.rpc("source.detail", { projectId: "proj_example" })).toMatchObject({ supplier: "own", detail: { preview: "1\n" } });
  const read = await h.host.harness.behavior.runCli(["instructions", "--project", "proj_example", "--json"]);
  expect(JSON.parse(read.stdout!)).toEqual({ instruction: "1\n", sourceBranch: "main", sourceCommit: tip });
  o.push("2\n");
  await expect(mint()).rejects.toThrow("Spawn Gate launch source is stale");
  const text = await h.host.harness.behavior.runCli(["source", "--project", "proj_example"]);
  expect(text.stdout).toContain("Project proj_example: stale (the origin tip");
  await gate(h, "sourceAllowSync", true);
  const synced = await h.host.harness.behavior.runCli(["source", "--project", "proj_example", "--sync"]);
  expect(synced.stdout).toContain(`Synced: ${tip} -> ${git(o.origin, "rev-parse", "main")}`);
  expect((await mint()).token).toEqual(expect.any(String));
}, 20_000);

it("reads each SKILL.md and lists each skills folder once a selection, and reads them again for the next", async () => {
  const h = await setup(), names = Array.from({ length: 8 }, (_, i) => `skill-${i}`);
  const clone = makeClone("r", names), other = makeClone("r", ["theirs"]);
  await h.configure("proj_example", { clonePath: clone });
  await h.configure("proj_other", { clonePath: other });
  const count = () => {
    const root = (dir: string) => fsSeen.dirs.filter(path => path === join(dir, ".bb/skills")).length;
    return { read: fsSeen.files.filter(path => path.endsWith("SKILL.md")).length, listed: [root(clone), root(other)] };
  };
  const select = () => { fsSeen.files.length = 0; fsSeen.dirs.length = 0; return h.skills("proj_example"); };
  h.old();
  expect(select()).toEqual([OWN_SKILL, ...names]);
  expect(count()).toEqual({ read: 9, listed: [1, 1] });

  await sleep(SETTLE);
  writeSkill(clone, "skill-0", fm("skill-0", null)); // no longer valid
  rmSync(join(h.linkedDir, "skill-1"));
  symlinkSync(join(clone, "elsewhere"), join(h.linkedDir, "skill-1")); // points somewhere else
  writeSkill(other, "skill-2"); // the same name in another project
  writeSkill(clone, OWN_SKILL); // the reserved name
  writeSkill(clone, "added");
  const changed = Math.floor(lstatSync(join(skillDir(clone, "skill-0"), "SKILL.md")).ctimeMs);
  const rest = names.slice(3);
  h.justInside(changed);
  expect(select()).toEqual([OWN_SKILL, ...rest]);
  // That call linked the new and the mislinked skill; a new link does not offer a skill before the wait ends.
  expect(readdirSync(h.linkedDir)).toEqual(expect.arrayContaining(["added", "skill-1"]));
  h.justInside(changed);
  expect(select()).toEqual([OWN_SKILL, ...rest]);
  h.setClock(Date.now() + GRACE_MS + 1);
  expect(select()).toEqual([OWN_SKILL, "added", "skill-1", ...rest]);
  // "theirs", and the valid skills of this project; the clashing and reserved names are not read.
  expect(count().listed).toEqual([1, 1]);
});
