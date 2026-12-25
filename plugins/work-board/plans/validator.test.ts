import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { command } from "../shared/command";
import { registerTasksCli } from "../cli";
import type { PlanAuthor } from "../shared/contract";
import { createPlanStore } from "./store";

// A pass-through spy: only the timeout test replaces the interpreter's launch.
vi.mock("../shared/command", async (original) => {
  const actual = await original<typeof import("../shared/command")>();
  return { ...actual, command: vi.fn(actual.command) };
});

const disposals: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.mocked(command).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dispose of disposals.splice(0)) await dispose();
});

const author: PlanAuthor = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" };
const GOOD = "# Plan\n\n## Outcome\nA thing.\n\n## Approach\nDo it.\n";
const BAD = "# Plan\n\n## Approach\nDo it.\n";
const REVIEWER = "thr_reviewer";

/** A neutral standalone validator: it counts its launches and refuses a plan without an Outcome section. */
const script = (marker: string, tail = "") => `import json, os, sys
open(${JSON.stringify(marker)}, "a").write("x")
data = json.load(sys.stdin)
${tail}
if "## Outcome" in data["body"]:
    print(json.dumps({"version": 1, "ok": True}))
else:
    print(json.dumps({"version": 1, "ok": False, "reasonCode": "missing_outcome", "diagnostics": ["%s v%d: add an Outcome section" % (data["taskKey"], data["planVersion"])]}))
`;

function setup() {
  const dir = mkdtempSync(join(os.tmpdir(), "plan-validator-"));
  vi.spyOn(os, "homedir").mockReturnValue(dir);
  mkdirSync(join(dir, ".bb"));
  const repo = join(dir, "clone"), marker = join(dir, "launches");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Example", "-c", "user.email=example@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
  mkdirSync(join(repo, "checks"), { recursive: true });
  git("init", "-q");
  const registry = join(dir, ".bb", "work-board-plan-validators.json");
  const world = { state: "fresh", head: undefined as string | undefined, onSource: undefined as undefined | ((call: number) => void), calls: 0 };
  const host = createFakePluginHost({
    pluginId: "work-board",
    sdk: { threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }), send: async () => ({}) } },
  });
  disposals.push(async () => { await host.harness.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  registerTasksCli(host.bb, store, { name: "Work Board", version: "test" });
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  store.tasks.updateProject(project.id, { planning: "optional" });
  const plans = createPlanStore(host.bb.storage.database(), store.tasks);
  host.harness.sdk.stub("plugins.callRpc", async (args: { pluginId: string; method: string; outputSchema: { parse: (value: unknown) => unknown } }) => {
    if (args.pluginId !== "spawn-gate" || args.method !== "source.get") throw new Error(`unexpected call ${args.pluginId}.${args.method}`);
    world.onSource?.(++world.calls);
    const head = world.head ?? git("rev-parse", "HEAD");
    return args.outputSchema.parse({ projectId: "proj_example", configured: true, enabled: true, clonePath: repo, head, originHead: head, state: world.state });
  });
  /** Commits `text` as the validator and registers it, with the digest of what was committed unless one is given. */
  const install = (text: string, options: { digest?: string; path?: string } = {}) => {
    const path = options.path ?? "checks/plan.py";
    writeFileSync(join(repo, path), text);
    git("add", "-A"); git("commit", "-q", "-m", "validator");
    register({ project: "proj_example", script: path, sha256: options.digest ?? createHash("sha256").update(text).digest("hex") });
  };
  const register = (entry: unknown) => writeFileSync(registry, JSON.stringify({ [project.id]: entry }));
  const card = (body = GOOD) => {
    const task = store.tasks.createTask({ projectId: project.id, title: "Work", status: "todo" });
    plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body, summary: "Plan", author });
    return task;
  };
  const call = (method: string, input: Record<string, unknown>) => host.harness.callRpc(method as never, input as never) as Promise<any>;
  const submit = (taskId: string, reviewer: string | undefined = REVIEWER) => call("submitTaskPlan", { taskId, author, ...(reviewer ? { reviewer } : {}) });
  const owner = (taskId: string, state = "in_review") => call("setTaskPlanState", { taskId, state, author: { kind: "person", threadId: null, name: "Owner" } });
  const launches = () => (existsSync(marker) ? readFileSync(marker, "utf8").length : 0);
  const sent = () => host.harness.sdk.callsTo("threads.send").length;
  const untouched = (taskId: string, state = "draft") => {
    expect(plans.head(taskId)!.state).toBe(state);
    expect(plans.listReviews(taskId)).toEqual([]);
    expect(sent()).toBe(0);
  };
  return { ...host, dir, repo, marker, git, world, store, project, plans, install, register, registry, card, call, submit, owner, launches, sent, untouched, cli: (...args: string[]) => host.harness.runCli(args, { threadId: "thr_author" }) };
}

describe("plan validator at review entry", () => {
  it("leaves a project without a registration unchanged and runs nothing", async () => {
    const t = setup();
    const task = t.card(BAD);
    expect(await t.submit(task.id)).toMatchObject({ ok: true, outcome: "submitted" });
    expect(t.launches()).toBe(0);
    const owned = t.card(BAD);
    expect(await t.owner(owned.id)).toMatchObject({ ok: true, plan: { state: "in_review" } });
  });

  it("tells a valid map with no entry for this tracker (off) from an unreadable map (fail closed) and from a bad entry of another tracker", async () => {
    const t = setup();
    for (const map of [{}, { "01OTHER": { project: "proj_example", script: "x.py", sha256: "0".repeat(64) } }, { "01OTHER": { argv: ["not", "an", "entry"] } }]) {
      writeFileSync(t.registry, JSON.stringify(map));
      expect(await t.submit(t.card(BAD).id)).toMatchObject({ ok: true, outcome: "submitted" });
    }
    expect(t.launches()).toBe(0);
    // The whole file cannot be read as a map: nothing tells which tracker opted in, so every submit is refused.
    rmSync(t.registry);
    mkdirSync(t.registry);
    const task = t.card(BAD);
    expect((await t.submit(task.id)).error.message).toContain("cannot be read");
    rmSync(t.registry, { recursive: true });
    writeFileSync(t.registry, "null");
    expect((await t.submit(task.id)).error.message).toContain("not a UTF-8 JSON object");
    expect(t.plans.head(task.id)!.state).toBe("draft");
    expect(t.sent()).toBe(3); // only the three opted-out submits above
  });

  it("submits a plan the validator passes, and wakes the reviewer", async () => {
    const t = setup();
    t.install(script(t.marker));
    const task = t.card();
    expect(await t.submit(task.id)).toMatchObject({ ok: true, outcome: "submitted" });
    expect(t.launches()).toBe(1);
    expect(t.sent()).toBe(1);
    expect(await t.owner(t.card().id)).toMatchObject({ ok: true, plan: { state: "in_review" } });
  });

  it("refuses with the validator's diagnostics on every submit path and notifies nobody", async () => {
    const t = setup();
    t.install(script(t.marker));
    const task = t.card(BAD);
    const refused = await t.submit(task.id);
    expect(refused).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(refused.error.message).toContain("refused it (missing_outcome)");
    expect(refused.error.message).toContain("- EXA-1 v1: add an Outcome section");
    expect(refused.error.message).toContain("No reviewer was notified");
    t.untouched(task.id);
    const viaOwner = await t.owner(task.id);
    expect(viaOwner).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(viaOwner.error.message).toContain("add an Outcome section");
    t.untouched(task.id);
    const viaCli = await t.cli("plan", "submit", "EXA-1", "--reviewer", REVIEWER);
    expect(viaCli.exitCode).not.toBe(0);
    expect(viaCli.stderr).toContain("- EXA-1 v1: add an Outcome section");
    t.untouched(task.id);
    expect(t.launches()).toBe(3);
  });

  it("validates a resend and a reassignment against the current registration", async () => {
    const t = setup();
    t.install(script(t.marker));
    const task = t.card();
    await t.submit(task.id);
    expect(await t.submit(task.id)).toMatchObject({ ok: true, outcome: "resent" });
    expect(t.launches()).toBe(2);
    // The rules changed since the plan was accepted: the resend and the reassignment meet them.
    t.install(script(t.marker, "data['body'] = ''"));
    expect(await t.submit(task.id)).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await t.submit(task.id, "thr_other")).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(t.plans.listReviews(task.id).map((review) => review.reviewer.threadId)).toEqual([REVIEWER]);
    expect(t.sent()).toBe(2); // the original submit and the resend; the refused reassignment woke nobody
  });

  it("skips validation for a repeated state and for refusals that need no process", async () => {
    const t = setup();
    t.install(script(t.marker));
    const task = t.card();
    await t.owner(task.id);
    expect(t.launches()).toBe(1);
    t.install(script(t.marker, "data['body'] = ''"));
    expect(await t.owner(task.id)).toMatchObject({ ok: true, plan: { state: "in_review" } });
    expect(t.launches()).toBe(1);
    // An approved plan, a missing plan and an unusable reviewer are refused before any process starts.
    const approved = t.card();
    t.plans.setState(approved.id, "approved", { kind: "person", threadId: null, name: "Owner" });
    expect(await t.submit(approved.id)).toMatchObject({ ok: false, error: { code: "plan_state" } });
    const bare = t.store.tasks.createTask({ projectId: t.project.id, title: "Bare", status: "todo" });
    expect(await t.submit(bare.id)).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(await t.owner(bare.id)).toMatchObject({ ok: false });
    const self = t.card();
    expect(await t.submit(self.id, "thr_author")).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(t.launches()).toBe(1);
  });

  it.each([
    ["prints no JSON", "sys.stdout.write('not json')", /printed no single JSON object/],
    ["prints two objects", "print('{}')\nprint('{}')", /printed no single JSON object/],
    ["prints an unknown field", "print(json.dumps({'version': 1, 'ok': True, 'extra': 1}))\nsys.exit(0)", /does not match protocol v1/],
    ["prints no diagnostics", "print(json.dumps({'version': 1, 'ok': False, 'reasonCode': 'x', 'diagnostics': []}))\nsys.exit(0)", /does not match protocol v1/],
    ["prints a bad reason code", "print(json.dumps({'version': 1, 'ok': False, 'reasonCode': 'Bad Code', 'diagnostics': ['x']}))\nsys.exit(0)", /does not match protocol v1/],
    ["prints too long a diagnostic", "print(json.dumps({'version': 1, 'ok': False, 'reasonCode': 'x', 'diagnostics': ['y' * 501]}))\nsys.exit(0)", /does not match protocol v1/],
    ["exits nonzero after a valid answer", "print(json.dumps({'version': 1, 'ok': True}))\nsys.exit(3)", /exited with code 3/],
    ["crashes", "raise RuntimeError('boom')", /exited with code 1/],
    ["prints over 1 MB", "sys.stdout.write('y' * 2_000_000)", /output exceeded 1 MB/],
    ["prints bytes that are not UTF-8", "sys.stdout.buffer.write(b'\\xff\\xfe')\nsys.stdout.flush()", /not valid UTF-8/],
    ["prints a secret in a diagnostic", "print(json.dumps({'version': 1, 'ok': False, 'reasonCode': 'x', 'diagnostics': ['key AKIAABCDEFGHIJKLMNOP']}))\nsys.exit(0)", /secret-like value, so they are not shown/],
  ])("treats a validator that %s as an execution failure, with no raw output", async (_label, tail, message) => {
    const t = setup();
    t.install(script(t.marker, `${tail}\nsys.exit(0)`));
    const task = t.card();
    const refused = await t.submit(task.id);
    expect(refused).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(refused.error.message).toMatch(message);
    expect(refused.error.message).toContain("could not run");
    expect(refused.error.message).toContain("Run the same command again");
    expect(refused.error.message).not.toMatch(/boom|AKIA|yyyy/);
    t.untouched(task.id);
  });

  it("treats a validator that times out as an execution failure that changes nothing", async () => {
    const t = setup();
    t.install(script(t.marker));
    const actual = await vi.importActual<typeof import("../shared/command")>("../shared/command");
    vi.mocked(command).mockImplementation((cmd, ...rest) => /python/.test(cmd) ? Promise.reject(new Error(`${cmd} timed out`)) : actual.command(cmd, ...rest));
    const task = t.card();
    for (const refused of [await t.submit(task.id), await t.owner(task.id), await t.cli("plan", "submit", "EXA-1", "--reviewer", REVIEWER)]) {
      const message = "error" in refused ? refused.error.message : refused.stderr;
      expect(message).toContain("could not run (the validator failed: it timed out after 60 seconds)");
      expect(message).toContain("no reviewer was notified");
    }
    const launched = vi.mocked(command).mock.calls.filter(([cmd]) => /python/.test(cmd));
    expect(launched).toHaveLength(3);
    for (const [, args, , , options] of launched) {
      expect(options?.timeoutMs).toBe(60_000);
      expect(args.slice(0, 4)).toEqual(["-I", "-S", "-X", "utf8"]);
    }
    expect(t.launches()).toBe(0);
    t.untouched(task.id);
  });

  it("runs the checked bytes with a minimal environment, in a clean directory", async () => {
    const t = setup();
    vi.stubEnv("BB_EXAMPLE_TOKEN", "secret");
    t.install(script(t.marker, "print(json.dumps({'version': 1, 'ok': False, 'reasonCode': 'env', 'diagnostics': [' '.join(sorted(os.environ)) + ' | ' + os.getcwd() + ' | ' + str(sys.flags.isolated) + str(sys.flags.no_site)]}))\nsys.exit(0)"));
    const refused = await t.submit(t.card().id);
    const line = refused.error.message.split("\n").find((entry: string) => entry.startsWith("- "))!;
    const [names, cwd, flags] = line.slice(2).split(" | ");
    expect(names!.split(" ").filter((name: string) => !["PATH", "LANG", "LC_ALL", "HOME", "TMPDIR", "__CF_USER_TEXT_ENCODING"].includes(name))).toEqual([]);
    expect(cwd).toMatch(/bb-plan-validator-[^/]+\/work$/);
    expect(flags).toBe("11");
    expect(existsSync(cwd!)).toBe(false);
  });

  it.each([
    ["a different digest", (t: ReturnType<typeof setup>) => t.install(script(t.marker), { digest: "0".repeat(64) }), /does not match the approved SHA-256/],
    ["a source that is not fresh", (t: ReturnType<typeof setup>) => { t.install(script(t.marker)); t.world.state = "dirty"; }, /process clone is not usable \(Spawn Gate state: dirty\)/],
    ["a source that does not answer", (t: ReturnType<typeof setup>) => { t.install(script(t.marker)); t.world.onSource = () => { throw new Error("unavailable"); }; }, /Spawn Gate did not answer source\.get/],
    ["another bb project", (t: ReturnType<typeof setup>) => { t.install(script(t.marker)); t.register({ project: "proj_other", script: "checks/plan.py", sha256: createHash("sha256").update(script(t.marker)).digest("hex") }); }, /names another bb project/],
    ["a path that is absent from the commit", (t: ReturnType<typeof setup>) => { t.install(script(t.marker)); t.register({ project: "proj_example", script: "checks/absent.py", sha256: "0".repeat(64) }); }, /not a regular file of the pinned commit/],
    ["a symlink", (t: ReturnType<typeof setup>) => { t.install(script(t.marker)); symlinkSync("plan.py", join(t.repo, "checks/link.py")); t.git("add", "-A"); t.git("commit", "-q", "-m", "link"); t.register({ project: "proj_example", script: "checks/link.py", sha256: createHash("sha256").update(script(t.marker)).digest("hex") }); }, /not a regular file of the pinned commit/],
    ["a source with an unverified head", (t: ReturnType<typeof setup>) => { t.install(script(t.marker)); t.world.head = "a".repeat(40); }, /pinned commit|not a regular file/],
  ])("refuses safely for %s", async (_label, arrange, message) => {
    const t = setup();
    arrange(t);
    const task = t.card();
    const refused = await t.submit(task.id);
    expect(refused).toMatchObject({ ok: false, error: { code: "plan_invalid" } });
    expect(refused.error.message).toMatch(message);
    expect(t.launches()).toBe(0);
    t.untouched(task.id);
  });

  it.each([
    ["is not JSON", "{"],
    ["is an array", "[]"],
  ])("refuses every submit while the registry %s", async (_label, text) => {
    const t = setup();
    const task = t.card();
    writeFileSync(t.registry, text);
    expect((await t.submit(task.id)).error.message).toMatch(/not a UTF-8 JSON object/);
    t.untouched(task.id);
  });

  it("rejects a registration with an unknown field, an unsafe script path or a bad digest", async () => {
    const t = setup();
    const task = t.card();
    const base = { project: "proj_example", script: "checks/plan.py", sha256: "0".repeat(64) };
    for (const entry of [{ ...base, argv: ["x"] }, { ...base, script: "../plan.py" }, { ...base, script: "/abs/plan.py" }, { ...base, script: "checks/.git/plan.py" }, { ...base, script: "checks/plan.sh" }, { ...base, sha256: "ABC" }]) {
      t.register(entry);
      expect((await t.submit(task.id)).error.message).toContain("registration of this tracker is malformed");
    }
    t.untouched(task.id);
  });

  it("refuses a registered tracker that has no bb project link", async () => {
    const t = setup();
    t.install(script(t.marker));
    t.store.tasks.updateProject(t.project.id, { linkedBbProjectId: null });
    expect((await t.submit(t.card().id)).error.message).toContain("names another bb project");
  });

  it.each([
    ["the plan is saved again", (t: ReturnType<typeof setup>, taskId: string) => { t.plans.save({ taskId, op: "replace", baseVersion: 1, body: `${GOOD}More.\n`, summary: "More", author }); }],
    ["the registration changes", (t: ReturnType<typeof setup>) => { t.register({ project: "proj_example", script: "checks/plan.py", sha256: "1".repeat(64) }); }],
    ["the project link changes", (t: ReturnType<typeof setup>) => { t.store.tasks.updateProject(t.project.id, { linkedBbProjectId: "proj_moved" }); }],
    ["the process clone moves", (t: ReturnType<typeof setup>) => { t.world.head = "b".repeat(40); }],
  ])("refuses to reuse the answer when %s while the plan is validated", async (_label, change) => {
    for (const enter of ["submit", "owner"] as const) {
      const t = setup();
      t.install(script(t.marker));
      const task = t.card();
      // The first source.get precedes the run, the second follows it.
      t.world.onSource = (call) => { if (call === 2) change(t, task.id); };
      const result = await (enter === "submit" ? t.submit(task.id) : t.owner(task.id));
      expect(result).toMatchObject({ ok: false, error: { code: "plan_conflict" } });
      expect(result.error.message).toContain("Run the same command again");
      expect(t.launches()).toBe(1);
      expect(t.plans.listReviews(task.id)).toEqual([]);
      expect(t.sent()).toBe(0);
      expect(t.plans.head(task.id)!.state).toBe("draft");
    }
  });

  it("serializes review entries of one card", async () => {
    const t = setup();
    t.install(script(t.marker));
    const task = t.card();
    const [first, second] = await Promise.all([t.submit(task.id), t.submit(task.id)]);
    expect(first).toMatchObject({ ok: true, outcome: "submitted" });
    expect(second).toMatchObject({ ok: true, outcome: "resent" });
    expect(t.launches()).toBe(2);
  });
});
