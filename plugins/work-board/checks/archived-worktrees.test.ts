import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestMode } from "../attention/modes";
import { receiptPolling } from "../steer";
import { scanTuning, scansRunning } from "./archived-worktrees";
import { formatNotification } from "./notification";
import { reportContents } from "./reports";
import { checksTuning } from "./service";
import { binDir, BB_PROJECT, cleanTempDirs, MANAGER, setup, tempDir, type Fixture } from "./fixtures";

// A filesystem call that never settles, for the one path a test names.
const stall = vi.hoisted(() => ({ path: null as string | null, calls: 0, pending: [] as (() => void)[], release() { this.pending.splice(0).forEach((resolve) => resolve()); } }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, realpath: Object.assign((path: string, ...rest: unknown[]) => (path === stall.path ? new Promise<string>((resolve) => { stall.calls++; stall.pending.push(() => resolve(path)); }) : (actual.realpath as (...args: unknown[]) => Promise<string>)(path, ...rest)), actual.realpath) };
});

const fixtures: Fixture[] = [];
const make = async (script = "", code = 0) => {
  const f = await setup(); fixtures.push(f); f.standard(); f.output(script, code); await f.enable(); f.worktrees.enable(); return f;
};
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; checksTuning.lateSearchMs = 0; });
afterEach(async () => {
  vi.unstubAllEnvs(); scanTuning.measurementMs = 30_000; scanTuning.deadlineMs = 60_000; stall.path = null; stall.calls = 0;
  // Settle a stalled scan before the fixtures go, so a failed test reports its assertion instead of tearing down under a running scan.
  stall.release();
  await Promise.all(fixtures.map((f) => vi.waitFor(() => expect(scansRunning(f.bb)).toBe(0), { timeout: 5000 })));
  await Promise.all(fixtures.splice(0).map((f) => f.dispose())); cleanTempDirs();
});

/** A definite rejection keeps the staged report pending, so its raw body can be read. */
const hold = (_f: Fixture) => {};
const release = (f: Fixture) => { f.threads.sendMode = "queue"; f.threads.sendError = undefined; };
/** What the last run reported: the findings shown in the status (a run below exit 2 is never sent). */
const body = (f: Fixture) => f.status().findings?.body as string;
/** Accepted deliveries so far, as the status counts them. */
const accepted = (f: Fixture) => f.status().stats.deliveries;
const reported = (f: Fixture): string[] => f.state().reportedWorktrees ?? [];
const pending = (f: Fixture): string[] => f.state().pendingWorktrees ?? [];
const counts = (f: Fixture) => { const { reportedWorktrees, pendingWorktrees } = f.service.status(f.tracker.id); return { reportedWorktrees, pendingWorktrees }; };
const worktreeLines = (text: string) => text.split("\n").filter((line) => line.startsWith("ACTION archived-worktree "));
const summary = (threads: number, cards: number, actions: number) => `checks: ${threads} threads, ${cards} cards checked, ${actions} actions`;

/** A `git` in front of PATH that logs its environment and arguments; `a-slow` trees answer `status` only after 5 s. */
function loggedGit(f: Fixture) {
  const log = join(f.io, "git.log");
  const real = execFileSync("which", ["git"]).toString().trim();
  const bin = binDir({ git: `echo "$GIT_OPTIONAL_LOCKS $*" >> "${log}"\ncase "$*" in *" status "*) case "$(pwd -P)" in */a-slow) sleep 5;; esac;; esac\nexec "${real}" "$@"` });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  return () => { try { return readFileSync(log, "utf8"); } catch { return ""; } };
}

/** Every file's size, mtime and bytes under the roots: a scan must leave all of it as it was. */
function snapshot(...roots: string[]) {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { out[path] = "dir"; walk(path); continue; }
      const info = statSync(path);
      out[path] = `${info.size}:${info.mtimeMs}:${readFileSync(path).toString("base64")}`;
    }
  };
  for (const root of roots) walk(root);
  return out;
}

describe("scan", () => {
  it("reports an archived thread's worktree with its size and state, and leaves a dirty tree untouched", async () => {
    const f = await make();
    hold(f);
    const clean = f.worktrees.add("thr_example", "clean");
    const dirty = f.worktrees.add("thr_other", "dirty");
    writeFileSync(join(dirty, "notes.txt"), "draft");
    const before = snapshot(dirty, join(f.worktrees.source, ".git"));
    await f.tick();
    const lines = worktreeLines(body(f));
    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.includes(clean))).toMatch(/^ACTION archived-worktree thr_example: ".*" \(\d+ KiB, clean\)$/);
    expect(lines.find((line) => line.includes(dirty))).toMatch(/^ACTION archived-worktree thr_other: ".*" \(\d+ KiB, dirty\)$/);
    expect(f.status().findings).toMatchObject({ exit: 1 });
    expect(f.threads.sends).toBe(0); // findings are shown in the status, never sent
    expect(snapshot(dirty, join(f.worktrees.source, ".git"))).toEqual(before);
  });

  it("skips managed environments, active and deleted threads, missing trees, paths outside storage and the primary checkout", async () => {
    const f = await make();
    const w = f.worktrees;
    const wanted = w.add("thr_example");
    const managed = w.add("thr_managed");
    w.scan.environments.push({ path: managed, managed: true, projectId: "proj_other", status: "ready", isGitRepo: true });
    w.add("thr_active", "tree", { archived: false });
    w.add("thr_deleted", "tree", { deleted: true });
    // Registered, but only an ordinary directory is left at the path (prunable). The storage root is a repository, so Git could
    // still measure that directory: only the prunable check keeps it out.
    execFileSync("git", ["init", "-q"], { cwd: w.scan.storage });
    const gone = w.add("thr_gone");
    rmSync(gone, { recursive: true });
    mkdirSync(gone);
    w.add("thr_example", "outside", { under: tempDir("checks-elsewhere-") });
    const primary = w.makeRepo(join(w.scan.storage, "thr_primary", "repo"));
    w.scan.sources.push({ hostId: "host_example", path: primary });
    w.scan.threads.set("thr_primary", { archivedAt: 1, deletedAt: null });
    await f.tick();
    expect(worktreeLines(body(f))).toHaveLength(1);
    expect(body(f)).toContain(wanted);
  });

  it("scans a repository once however many roots lead to it, and groups the paths of one thread in one line", async () => {
    const f = await make();
    const git = loggedGit(f);
    hold(f);
    const one = f.worktrees.add("thr_example", "one");
    const two = f.worktrees.add("thr_example", "two");
    f.worktrees.scan.environments.push({ path: one, managed: false, projectId: BB_PROJECT, status: "ready", isGitRepo: true });
    await f.tick();
    expect(git().match(/ --git-common-dir$/gm)).toHaveLength(2); // the source and the ready environment are both read
    expect(git().match(/ worktree list /g)).toHaveLength(1);
    expect(git()).toMatch(/^0 -c core\.fsmonitor=false -c core\.hooksPath=\/dev\/null status --porcelain=v1 -z --untracked-files=normal --ignore-submodules=none$/m);
    const lines = worktreeLines(body(f));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(one);
    expect(lines[0]).toContain(two);
  });
});



describe("tick", () => {

  it("leaves worktree lines out of the comparison, the fingerprint and the noteworthy items", () => {
    const line = 'ACTION archived-worktree thr_example: "/p/a" (4 KiB, clean)';
    const plain = reportContents(1, "ACTION idle-thread EXA-1");
    const withTree = reportContents(1, `ACTION idle-thread EXA-1\n${line}`);
    expect(withTree.fingerprint).toBe(plain.fingerprint);
    expect(withTree.changes).toEqual(plain.changes);
    expect(withTree.items.size).toBe(2);
    expect(reportContents(1, line).changes.noteworthy).toEqual([]);
  });



  it("skips the scan when the project lookup failed and keeps the refresh diagnostic", async () => {
    const f = await make();
    f.worktrees.add("thr_example");
    f.control.projectFail = true;
    await f.tick();
    expect(f.worktrees.scan.calls).toBe(0);
    expect(f.status().error).toContain("Could not read the bb project repository settings");
    expect(f.sent()).not.toContain("archived");
  });





});

describe("notification", () => {
  const trees = 'ACTION archived-worktree thr_example: "/p/a" (4 KiB, clean), "/p/b" (8 KiB, dirty)';

  it("keeps worktree lines in Actions on exit 0 and 1 and counts one per thread line", () => {
    for (const status of [0, 1]) {
      const text = formatNotification(status, [summary(2, 5, 1), "ACTION idle-thread EXA-1", trees].join("\n"));
      expect(text).toContain("2 to review · 2 threads · 5 cards checked");
      expect(text).toContain("**Actions**\n\n- `idle thread` · [EXA-1]");
      expect(text).toContain("- `archived worktree` · @thread:thr_example");
      expect(text).not.toContain("**Archived worktrees**");
    }
  });

  it("leaves worktree lines out of a failure report: only the failure and its diagnostics", () => {
    const text = formatNotification(2, `boom\n${trees}\n`);
    expect(text).toContain("```text\nboom\n```");
    expect(text).not.toMatch(/Archived worktrees|archived-worktree|@thread:thr_example/);
  });
});

describe("unreadable roots and the inventory", () => {
  const host = "host_example";
  const readyEnv = (path: string, extra: Record<string, unknown> = {}) => ({ path, managed: false, projectId: BB_PROJECT, status: "ready", isGitRepo: true, ...extra });
  const failures = (f: Fixture): string[] => f.state().worktreeRootFailures ?? [];
  const plainDirectory = () => tempDir("checks-notgit-");
  const brokenGitfile = () => { const dir = tempDir("checks-gitfile-"); writeFileSync(join(dir, ".git"), "gitdir: /nonexistent/example\n"); return dir; };
  /** The first tick reports the worktree; the tree is then removed so only a complete scan can clear it. */
  const reportedThenGone = async (f: Fixture) => { const path = f.worktrees.add("thr_example"); await f.tick(); f.worktrees.remove(path); return path; };






  it("does not announce a recovery for a root that only changed its kind of failure", async () => {
    const f = await make();
    const warn = vi.spyOn(f.bb.log, "warn"), info = vi.spyOn(f.bb.log, "info");
    f.worktrees.add("thr_example");
    const root = join(tempDir("checks-changing-"), "source");
    f.worktrees.scan.sources.push({ hostId: host, path: root });
    await f.tick();
    expect(failures(f)).toEqual([`missing:${root}`]);
    mkdirSync(root);
    writeFileSync(join(root, ".git"), "gitdir: /nonexistent/example\n");
    await f.tick();
    expect(failures(f)).toEqual([`error:${root}`]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(info).not.toHaveBeenCalled();
  });

  it("announces a root transition once even when the scan fails after it", async () => {
    const f = await make();
    const warn = vi.spyOn(f.bb.log, "warn");
    const unreadable = () => warn.mock.calls.filter(([message]) => String(message).includes("could not be read")).length;
    f.worktrees.add("thr_example");
    const threads = f.worktrees.scan.threads;
    const list = async ({ threadIds, archived }: { threadIds: string[]; archived?: boolean }) => threadIds.flatMap((id) => {
      const row = threads.get(id);
      return row && (!archived || row.archivedAt != null) ? [{ id, ...row }] : [];
    });
    f.worktrees.scan.environments.push(readyEnv(brokenGitfile()));
    f.harness.sdk.stub("threads.list", async () => { throw new Error("threads unavailable"); });
    await f.tick();
    expect(unreadable()).toBe(0);
    expect(failures(f)).toEqual([]);
    f.harness.sdk.stub("threads.list", list);
    await f.tick(); await f.tick();
    expect(unreadable()).toBe(1);
    expect(failures(f)).toHaveLength(1);
  });

  it("forgets the full-inventory hint when the last repository root disappears", async () => {
    const f = await make();
    const w = f.worktrees;
    const path = w.add("thr_example");
    for (let i = 0; i < 250; i++) w.scan.environments.push({ path: join(w.scan.storage, `thr_other${i}`, "tree"), managed: true, projectId: "proj_other", status: "ready", isGitRepo: false });
    w.scan.environments.push({ path, managed: true, projectId: "proj_other", status: "ready", isGitRepo: false });
    const source = w.source;
    const calls = async () => { const before = w.scan.listCalls; await f.tick(); return w.scan.listCalls - before; };
    await calls(); // a managed archived tree: nothing reported, the hint is set
    w.scan.sources = [];
    const seen = [await calls(), await calls()];
    w.scan.sources = [{ hostId: host, path: source }];
    expect(seen).toEqual([3, 1]);
  });




  it("protects a tree whose managed environment is stored under an alias, even beyond the first inventory page", async () => {
    const f = await make();
    const path = f.worktrees.add("thr_example");
    const alias = join(tempDir("checks-alias-"), "alias");
    symlinkSync(path, alias);
    for (let i = 0; i < 250; i++) f.worktrees.scan.environments.push({ path: join(f.worktrees.scan.storage, `thr_other${i}`, "tree"), managed: true, projectId: "proj_other", status: "ready", isGitRepo: false });
    f.worktrees.scan.environments.push({ path: alias, managed: true, projectId: "proj_other", status: "destroyed", isGitRepo: false });
    await f.tick();
    expect(reported(f)).toEqual([]);
    expect(accepted(f)).toBe(0);
  });

  it("pages the whole inventory only when an archived candidate exists or is expected", async () => {
    const f = await make();
    const w = f.worktrees;
    for (let i = 0; i < 250; i++) w.scan.environments.push({ path: join(w.scan.storage, `thr_other${i}`, "tree"), managed: true, projectId: "proj_other", status: "ready", isGitRepo: false });
    const calls = async () => { const before = w.scan.listCalls; await f.tick(); return w.scan.listCalls - before; };
    const seen = [await calls()]; // nothing archived: only this project's ready environments
    const path = w.add("thr_example");
    seen.push(await calls()); // a new candidate: the filtered pass, then one whole pass
    seen.push(await calls()); // reported: one whole pass
    w.remove(path);
    seen.push(await calls()); // still expected, and the clearing tick
    seen.push(await calls()); // nothing archived any more
    expect(seen).toEqual([1, 4, 3, 3, 1]);
    expect(reported(f)).toEqual([]);
  });


  it("reads state without the field as zero and drops it on reset", async () => {
    const f = await make();
    // Test temporary directories can be inside the checkout; stop Git discovering that enclosing repository.
    vi.stubEnv("GIT_CEILING_DIRECTORIES", process.env.TMPDIR ?? "/tmp");
    f.worktrees.scan.sources = [{ hostId: host, path: plainDirectory() }];
    await f.tick();
    expect(failures(f)).toHaveLength(1);
    expect(JSON.parse((await f.harness.runCli(["checks", "status", "--project", "CHK", "--json"])).stdout!)).toMatchObject({ worktreeRootFailures: 1 });
    expect((await f.harness.runCli(["checks", "status", "--project", "CHK"])).stdout).toMatch(/Archived worktrees\s+0 reported, 0 pending, 1 unreadable roots/);
    f.service.setEnabled(f.tracker.id, false);
    f.db.prepare("UPDATE checks_state SET value = json_remove(value, '$.worktreeRootFailures')").run();
    expect(f.service.status(f.tracker.id)).toMatchObject({ worktreeRootFailures: 0 });
    f.db.prepare("UPDATE checks_state SET value = json_set(value, '$.worktreeRootFailures', json_array('error:/p/a'))").run();
    f.service.reset(f.tracker.id);
    expect(f.state()).toEqual({});
  });
});
