import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import matter from "gray-matter";

export const ROOT_CAP = 4096;
export const INSTRUCTIONS_CAP = 32_768;
export const GRACE_MS = 10_000;
export const STATUS_TTL_MS = 2000;
export const GIT_TIMEOUT_MS = 2000;
/** Spawn Gate's own bundled skill: bb rejects a plugin's whole skill selection on a duplicate name. */
export const OWN_SKILL = "spawn-gate";
export const RESERVED_SKILLS: readonly string[] = [OWN_SKILL];
export const DEFAULT_SKILLS_DIR = ".bb/skills";
const MAX_SKILL_ENTRIES = 2000;
// The server's own skill-name rule, so a skill it would reject is never linked or selected.
const SKILL_NAME = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export type ProjectConfig = { clonePath?: string; branch?: string; rootFile?: string; skillsDir?: string; enabled?: boolean; allowSync?: boolean };

export type Source = { clonePath: string; branch: string; rootFile: string; skillsDir: string };
export const sourceOf = (c: ProjectConfig): Source | null =>
  c.clonePath && c.branch && c.rootFile ? { clonePath: c.clonePath, branch: c.branch, rootFile: c.rootFile, skillsDir: c.skillsDir ?? DEFAULT_SKILLS_DIR } : null;
export const skillsRootOf = (s: Source) => resolve(s.clonePath, s.skillsDir);

export type Status =
  | { ok: true; rootPath: string; rootDir: string; branch: string; text: string }
  | { ok: false; reason: string; rootPath?: string; length?: number };

export type RoleStatus =
  | { ok: true; path: string; dir: string; branch: string; text: string }
  | { ok: false; path: string; reason: string; length?: number };

export type GitResult = { code: number; out: string; err: string };
const gitEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" });
/** A failed git run, from execFileSync (`status`) or execFile (numeric `code`). */
function gitFailure(e: unknown, stderr?: string): GitResult {
  const x = e as { status?: number | null; code?: string | number; signal?: string | null; killed?: boolean; stderr?: string };
  const err = x.code === "ENOENT" ? "git is not installed" : x.signal || x.killed || x.code === "ETIMEDOUT" ? "git timed out" : String(stderr ?? x.stderr ?? "").trim().split("\n")[0]!.slice(0, 200);
  return { code: typeof x.status === "number" ? x.status : typeof x.code === "number" ? x.code : -1, out: "", err };
}

export function git(clone: string, args: string[]): GitResult {
  try {
    return { code: 0, out: execFileSync("git", ["-C", clone, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"], env: gitEnv() }), err: "" };
  } catch (e) { return gitFailure(e); }
}

/** Attached HEAD must be exactly the branch; a detached HEAD must be at or behind origin/<branch>. */
function branchIdentity(clone: string, branch: string, run = git): string | null {
  const head = run(clone, ["rev-parse", "--symbolic-full-name", "HEAD"]);
  if (head.code !== 0) return `git failed in ${clone}: ${head.err || "exit " + head.code}`;
  const ref = head.out.trim();
  if (ref === "HEAD") {
    const anc = run(clone, ["merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/" + branch]);
    if (anc.code === 0) return null;
    return anc.code === 1 ? `the clone ${clone} is detached at a commit that is not on origin/${branch}` : `git failed in ${clone}: ${anc.err || "exit " + anc.code}`;
  }
  return ref === "refs/heads/" + branch ? null : `the clone ${clone} is on ${ref}, not ${branch}`;
}

export type BranchCheck = (clone: string, branch: string) => string | null;
/** For one operation: every file it reads from a clone and branch shares one Git check. */
export function branchChecks(): BranchCheck {
  const seen = new Map<string, string | null>();
  return (clone, branch) => {
    const key = JSON.stringify([clone, branch]);
    if (!seen.has(key)) seen.set(key, branchIdentity(clone, branch));
    return seen.get(key)!;
  };
}

/** One status for the root and the skills: configuration, the root file and its size, then the branch. */
export function computeStatus(c: ProjectConfig, identity: BranchCheck = branchIdentity): Status {
  const s = sourceOf(c);
  if (!s) return { ok: false, reason: "clonePath, branch and rootFile are not all set" };
  const rootPath = resolve(s.clonePath, s.rootFile);
  if (relative(resolve(s.clonePath), rootPath).startsWith("..")) return { ok: false, reason: `${rootPath} is outside the clone`, rootPath };
  let text: string;
  try { text = readFileSync(rootPath, "utf8"); } catch { return { ok: false, reason: `${rootPath} cannot be read`, rootPath }; }
  if (text.length > ROOT_CAP) return { ok: false, reason: `${rootPath} is ${text.length.toLocaleString("en-US")} characters, over the ${ROOT_CAP.toLocaleString("en-US")} limit`, rootPath, length: text.length };
  const bad = identity(s.clonePath, s.branch);
  if (bad) return { ok: false, reason: bad, rootPath, length: text.length };
  return { ok: true, rootPath, rootDir: resolve(rootPath, ".."), branch: s.branch, text };
}

/** Checks branch identity, ensures `file` is a regular file strictly inside `clonePath`, then reads and checks against `room`. */
export function roleStatus(c: Pick<ProjectConfig, "clonePath" | "branch">, file: string, room: number, identity: BranchCheck = branchIdentity): RoleStatus {
  const path = c.clonePath ? resolve(c.clonePath, file) : file;
  if (!c.clonePath || !c.branch) return { ok: false, path, reason: "clonePath and branch are not both set" };
  const bad = identity(c.clonePath, c.branch);
  if (bad) return { ok: false, path, reason: bad };
  let cloneReal: string;
  try { cloneReal = realpathSync(c.clonePath); } catch { return { ok: false, path, reason: `${c.clonePath} cannot be read` }; }
  const expected = resolve(cloneReal, file);
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(path); } catch { return { ok: false, path, reason: `${path} cannot be read` }; }
  if (!stat.isFile()) return { ok: false, path, reason: `${path} is not a regular file inside the folder` };
  let actual: string;
  try { actual = realpathSync(path); } catch { return { ok: false, path, reason: `${path} is not a regular file inside the folder` }; }
  if (actual !== expected) return { ok: false, path, reason: `${path} is not a regular file inside the folder` };
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return { ok: false, path, reason: `${path} cannot be read` }; }
  const cap = Math.max(0, room);
  if (text.length > cap) {
    return {
      ok: false, path, length: text.length,
      reason: `${path} is ${text.length.toLocaleString("en-US")} characters, over the ${cap.toLocaleString("en-US")} limit`,
    };
  }
  return { ok: true, path, dir: resolve(path, ".."), branch: c.branch, text };
}

/**
 * Time limits of source.get, in ms; tests pass smaller ones. `lsRemote` is the window of the whole ls-remote step;
 * a second identical read starts after `lsRemoteHedge` if the first has not answered by then.
 */
export const LIMITS = { local: 2000, lsRemote: 10_000, lsRemoteHedge: 3000, fetch: 20_000, move: 20_000, cleanup: 1000, deadline: 50_000, fetchInterval: 10_000 };
export type Limits = typeof LIMITS;

/**
 * Runs git as the leader of its own process group, so ssh, credential and remote helpers it starts share it.
 * On timeout the whole group is killed; a helper still holding git's pipes after git exits gets `cleanupMs`,
 * then the group is killed and the pipes are dropped. Resolves only after that, never earlier.
 * An aborted `signal` does exactly the same as the timeout and answers `git aborted`; a signal that is already
 * aborted answers at once without a spawn. The first stop cause (timeout or abort) names the result: a later
 * one, during the cleanup, never relabels it. The bounded cleanup starts when the group is killed, not when
 * git's exit is noticed, so a stopped read settles within `cleanupMs` of the stop. `env` replaces the default
 * environment (the HTTPS read passes its own isolated one).
 */
export function runGit(clone: string, args: string[], timeoutMs: number, cleanupMs = LIMITS.cleanup, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise(done => {
    if (signal?.aborted) return done({ code: -1, out: "", err: "git aborted" });
    if (timeoutMs <= 0) return done({ code: -1, out: "", err: "git timed out" });
    const child = spawn("git", ["-C", clone, ...args], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: env ?? gitEnv() });
    let out = "", err = "", stopped: "git timed out" | "git aborted" | undefined, settled = false, grace: ReturnType<typeof setTimeout> | undefined, exitCode: number | null = null;
    const killGroup = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* the group is already gone */ } };
    // Bounded cleanup: after `cleanupMs` the group is killed again, the pipes are dropped and the call settles.
    const startGrace = () => { if (!grace) grace = setTimeout(() => { killGroup(); child.stdout!.destroy(); child.stderr!.destroy(); finish(exitCode); }, cleanupMs); };
    const stop = (cause: "git timed out" | "git aborted") => { if (stopped || settled) return; stopped = cause; killGroup(); startGrace(); };
    const onAbort = () => stop("git aborted");
    const timer = setTimeout(() => stop("git timed out"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(grace); signal?.removeEventListener("abort", onAbort);
      done(stopped ? { code: -1, out: "", err: stopped } : code === 0 ? { code: 0, out, err: "" } : { code: code ?? -1, out: "", err: err.trim().split("\n")[0]!.slice(0, 200) });
    };
    child.stdout!.setEncoding("utf8").on("data", d => { out += d; });
    child.stderr!.setEncoding("utf8").on("data", d => { err += d; });
    child.on("error", e => { if (!settled) { settled = true; clearTimeout(timer); clearTimeout(grace); signal?.removeEventListener("abort", onAbort); done(gitFailure(e)); } });
    child.on("exit", code => { exitCode = code; startGrace(); });
    child.on("close", code => finish(code));
  });
}

/** Every filesystem, git and clock access of sourceGet, so tests can count and steer them. */
export type Probes = {
  realpath(path: string): string;
  run(clone: string, args: string[], timeoutMs: number, cleanupMs: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<GitResult>;
  mtime(path: string): number | null;
  now(): number;
  /** The `gh` executable, or null; a probe without it never reads over HTTPS. */
  ghPath?(): string | null;
  /** Removes the temporary directory of an HTTPS read; may fail, and a failure never changes a result. */
  removeDir?(dir: string): Promise<void> | void;
  /** Creates the temporary directory of an HTTPS read under `base`. */
  makeReadDir?(base: string): Promise<string>;
};
export const realProbes: Probes = {
  realpath: p => realpathSync(p),
  run: (clone, args, timeoutMs, cleanupMs, signal, env) => runGit(clone, args, timeoutMs, cleanupMs, signal, env),
  mtime: p => { try { return Math.round(statSync(p).mtimeMs); } catch { return null; } },
  now: () => Date.now(),
  ghPath: () => findGh(),
};

/** `gh` on PATH or in the usual Homebrew directories; null when there is none. */
export function findGh(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of [...(env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", "/usr/local/bin"]) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, "gh");
    try { if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file; } } catch { /* not here */ }
  }
  return null;
}

/** In-process state of syncs: one at a time per clone, and when each clone was last fetched. */
export type SyncState = { locks: Map<string, Promise<void>>; lastFetch: Map<string, number>; verified: Map<string, { clone: string; branch: string; form: string; head: string; at: number }> };
export const newSyncState = (): SyncState => ({ locks: new Map(), lastFetch: new Map(), verified: new Map() });

export const SOURCE_STATES = ["not_configured", "disabled", "missing", "wrong_branch", "dirty", "unreachable", "stale", "fresh", "error"] as const;
export type SourceResult = {
  projectId: string; configured: boolean; enabled: boolean;
  clonePath: string | null; branch: string | null; head: string | null; originHead: string | null;
  state: (typeof SOURCE_STATES)[number]; reason: string | null; fetchedAt: number | null;
  synced: { from: string; to: string } | null;
};
export type SourceOptions = { sync?: boolean; state?: SyncState; allowRecent?: boolean; limits?: Partial<Limits>; log?: (line: string) => void };

/** Waits for the clone's previous sync, at most `waitMs`; false when the wait ran out (our turn still passes on in order). */
async function withLock<T>(locks: Map<string, Promise<void>>, key: string, waitMs: number, fn: () => Promise<T>): Promise<T | typeof LOCK_TIMEOUT> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = prev.then(() => new Promise<void>(r => { release = r; }));
  locks.set(key, mine);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const got = await Promise.race([prev.then(() => true), new Promise<false>(r => { timer = setTimeout(() => r(false), Math.max(0, waitMs)); })]);
  clearTimeout(timer);
  const free = () => { void prev.then(() => { release(); if (locks.get(key) === mine) locks.delete(key); }); };
  if (!got) { free(); return LOCK_TIMEOUT; }
  try { return await fn(); } finally { free(); }
}
const LOCK_TIMEOUT = Symbol("lock timeout");

/** The HTTPS URL of a GitHub remote URL, or null for any other host, shape, port or embedded credential. */
export function githubHttps(url: string): string | null {
  const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(url);
  if (!m || m[2] === "." || m[2] === "..") return null;
  return `https://github.com/${m[1]}/${m[2]}`;
}

/**
 * The HTTPS URL of the repository that a read of `origin` would read: built from the effective URL that git
 * resolves for `origin` (after every `insteadOf` rule), never from `remote.origin.url` alone. Three local reads, no
 * network; `run` bounds each by what is left of the preparation budget. Null means "read over SSH only". The values
 * are read NUL-delimited and the effective URL is stripped of its terminating newline only, so whitespace that
 * belongs to a configured URL is never lost (such a URL is rejected, not repaired).
 */
export async function httpsOrigin(run: (args: string[]) => Promise<GitResult>): Promise<string | null> {
  const urls = await run(["config", "--get-all", "-z", "remote.origin.url"]);
  if (urls.code !== 0) return null;
  const values = urls.out.endsWith("\0") ? urls.out.slice(0, -1).split("\0") : urls.out.split("\0");
  if (values.length !== 1 || values[0] === "") return null;
  // `remote.origin.vcs` hands `origin` to a remote helper, which a direct HTTPS read would bypass: any value, or no answer, means SSH only.
  const vcs = await run(["config", "--get-all", "-z", "remote.origin.vcs"]);
  if (vcs.code !== 1 || vcs.out !== "") return null;
  const eff = await run(["ls-remote", "--get-url", "origin"]);
  return eff.code === 0 ? githubHttps(eff.out.replace(/\n$/, "")) : null;
}

/**
 * The environment of the local preparation reads: the default one without `GIT_CONFIG`, which `git config` obeys
 * and `ls-remote` ignores, so both reads see the configuration that the read of `origin` sees.
 */
export function prepEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_CONFIG;
  return env;
}

/**
 * A fresh empty directory for the HTTPS read to run in; the caller removes it. Its parent becomes the one entry of
 * `GIT_CEILING_DIRECTORIES`, a path list, so a parent that contains the list separator is refused: such a list
 * would be read as several entries and could let git discover a surrounding repository.
 */
export async function makeReadDir(base = tmpdir()): Promise<string> {
  if (!usableReadBase(base)) throw new Error("the temporary directory cannot be one ceiling entry");
  return mkdtemp(join(base, "pi-https-"));
}
/** One entry of the ceiling list: an absolute path without the list separator. Decides both whether HTTPS is offered and what `makeReadDir` accepts. */
export const usableReadBase = (base: string) => isAbsolute(base) && !base.includes(delimiter);

const ISOLATED_DROP = /^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_CONFIG|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_(?:KEY|VALUE)_\d+|GIT_SSH)$/;
/**
 * The environment of the HTTPS read, built for it and not inherited: nothing that redirects git to another
 * repository or injects configuration, no global or system configuration, only the given transport, no SSH and no
 * prompt of any kind. `protocol` is `https` in production; a test may allow another one for a local repository.
 * `cwd` is the empty directory the read runs in: its parent becomes `GIT_CEILING_DIRECTORIES`, so git never looks
 * for a repository above it, however the temporary directory is placed.
 */
export function httpsReadEnv(base: NodeJS.ProcessEnv, protocol = "https", cwd?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!ISOLATED_DROP.test(k)) env[k] = v;
  return {
    ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: protocol, GIT_SSH_COMMAND: "false", GIT_ASKPASS: "/usr/bin/false", SSH_ASKPASS: "/usr/bin/false",
    ...(cwd ? { GIT_CEILING_DIRECTORIES: dirname(cwd) } : {}),
  };
}

/** The arguments (after `-C <dir>`) of the HTTPS read: the existing `gh` login is the credential helper. Null when `gh` cannot be quoted as one word. */
export function httpsReadArgs(url: string, ref: string, gh: string): string[] | null {
  if (/[\n\r\0]/.test(gh)) return null;
  const word = "'" + gh.replaceAll("'", "'\\''") + "'";
  return ["-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", `credential.helper=!${word} auth git-credential`, "-c", "core.askPass=/usr/bin/false", "ls-remote", "--exit-code", url, ref];
}

type LsKind = "tip" | "missing" | "error" | "timeout" | "aborted";
type LsSeen = { kind: LsKind; ms: number; tip?: string; err: string };
type LsRemote = { tip: string } | { missing: true } | { fail: string };

function classifyLs(g: GitResult, ref: string, ms: number): LsSeen {
  if (g.code === 0) {
    const tip = g.out.split("\n").map(l => l.split("\t")).find(([, name]) => name === ref)?.[0];
    return tip ? { kind: "tip", ms, tip, err: "" } : { kind: "missing", ms, err: "" };
  }
  if (g.code === 2) return { kind: "missing", ms, err: "" };
  const err = g.err || "exit " + g.code;
  return { kind: g.code === -1 && g.err === "git aborted" ? "aborted" : g.code === -1 && g.err === "git timed out" ? "timeout" : "error", ms, err };
}
const lsVerdict = (x: LsSeen): LsRemote => x.kind === "tip" ? { tip: x.tip! } : x.kind === "missing" ? { missing: true } : { fail: x.err };
const definitive = (x: LsSeen) => x.kind === "tip" || x.kind === "missing";

/**
 * What an HTTPS read may report: git's own error text names the repository address (a refused request puts the whole
 * URL in its first line), so a failed HTTPS read carries a fixed neutral text with its exit code instead. A success, the
 * "branch missing" answer and the timeout and abort causes pass unchanged: none of them carries an address.
 */
export function neutralHttps(g: GitResult): GitResult {
  if (g.code === 0 || g.code === 2 || (g.code === -1 && (g.err === "git timed out" || g.err === "git aborted"))) return g;
  return { code: g.code, out: "", err: `the HTTPS read failed (exit ${g.code})` };
}

/** The HTTPS side of the ls-remote step: `prepare` finds the URL within the budget left (null: SSH only); `read` is the read over it. */
export type HttpsRead = {
  prepare(left: () => number, signal: AbortSignal): Promise<string | null>;
  read(url: string, limit: number, signal: AbortSignal): Promise<GitResult>;
  /** Cleanups that `read` left running in the background (they never reject); the call awaits them, bounded, only after it has decided. */
  background: Promise<unknown>[];
};

/**
 * The ls-remote step. The SSH read S of `origin` starts at once with the whole window `first`; the end of that window
 * is fixed once, on the monotonic clock, so a step of the wall clock cannot move it. When `L.lsRemoteHedge` leaves no
 * room, S is the only read. Otherwise the HTTPS preparation P (absent without an HTTPS side: the same as null) runs
 * next to S for at most `L.lsRemoteHedge`, and one of three things happens:
 *  - P yields an HTTPS URL: the HTTPS read H starts with what is left of the window. There is no second SSH read.
 *  - P yields null: SSH-only, as before: if S has not answered at `L.lsRemoteHedge`, a second SSH read B starts with
 *    the rest of the window, and a fast S error is final.
 *  - P is still running at `L.lsRemoteHedge`: P is aborted, HTTPS is off for this call, and B starts as above.
 * The first definitive answer (the ref's sha, or the branch missing) wins and every other read is aborted and awaited:
 * runGit settles an aborted read within its cleanup time, and the call returns only after that. An error while
 * another read still runs is not final: that read decides, and when neither answers, the first error text is reported
 * before a timeout (it names the cause). Processes and timers never outlive the call. The removal of an HTTPS read's
 * empty temporary directory is awaited only for the time left until the cutoff of this step (never more than the
 * bound of the process cleanup): when that time is gone the call returns and the removal finishes in the background.
 */
async function lsRemoteStep(read: (limit: number, signal: AbortSignal) => Promise<GitResult>, https: HttpsRead | undefined, ref: string, first: number, L: Limits): Promise<{ result: LsRemote; hedge: string | null }> {
  type Who = "S" | "B" | "H";
  type Tagged = { who: Who; x: LsSeen };
  const ac = { S: new AbortController(), B: new AbortController(), H: new AbortController(), P: new AbortController() };
  const t0 = performance.now(), cutoff = t0 + first;
  const seen: Partial<Record<Who, LsSeen>> = {}, runs: Promise<unknown>[] = [], began = new Set<Who>();
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  const begin = (who: Who, limit: number, fn: (limit: number, signal: AbortSignal) => Promise<GitResult>): Promise<Tagged> => {
    const t = performance.now();
    began.add(who);
    // A throw or rejection of the HTTPS runner is an ordinary read error, so SSH keeps deciding; the SSH read is left as it was.
    const guarded = who === "H" ? async (l: number, sig: AbortSignal): Promise<GitResult> => { try { return neutralHttps(await fn(l, sig)); } catch { return { code: 128, out: "", err: "the HTTPS read could not run" }; } } : fn;
    const run = (async (): Promise<Tagged> => { const x = classifyLs(await guarded(limit, ac[who].signal), ref, Math.round(performance.now() - t)); seen[who] = x; return { who, x }; })();
    runs.push(run);
    return run;
  };
  // Two reads, the first to finish decides; the other is awaited only when the first one did not answer.
  const decide = async (a: Promise<Tagged>, b: Promise<Tagged>): Promise<{ result: LsRemote; winner: Who | "none" }> => {
    const f = await Promise.race([a, b]);
    if (definitive(f.x)) return { result: lsVerdict(f.x), winner: f.who };
    const [ra, rb] = await Promise.all([a, b]), o = f === ra ? rb : ra;
    if (definitive(o.x)) return { result: lsVerdict(o.x), winner: o.who };
    return { result: lsVerdict(f.x.kind === "error" ? f.x : o.x.kind === "error" ? o.x : f.x), winner: "none" };
  };
  let result: LsRemote, winner: Who | "none" = "none";
  try {
    const s = begin("S", first, read);
    if (L.lsRemoteHedge >= first) return { result: lsVerdict((await s).x), hedge: null };
    const wake = new Promise<{ who: "wake" }>(r => { wakeTimer = setTimeout(() => r({ who: "wake" }), L.lsRemoteHedge); });
    const prepared = (https ? (async () => https.prepare(() => t0 + L.lsRemoteHedge - performance.now(), ac.P.signal))() : Promise.resolve(null)).catch(() => null);
    runs.push(prepared);
    const ready = prepared.then(url => ({ who: "P" as const, url }));
    let url: string | null = null, staggered = false, ended: Tagged | undefined;
    // A URL is accepted only before the preparation deadline, on the monotonic clock: the timer callback may run later than the deadline.
    const prepDeadline = t0 + L.lsRemoteHedge;
    const e1 = await Promise.race([s, ready, wake]);
    if (e1.who === "S") {
      // A definitive S answer ends the call; an S error is not final while P can still yield a URL.
      if (definitive(e1.x)) return { result: lsVerdict(e1.x), hedge: null };
      ended = e1;
      const e2 = await Promise.race([ready, wake]);
      url = e2.who === "P" ? e2.url : null;
    } else if (e1.who === "P") url = e1.url;
    else { staggered = true; ac.P.abort(); }
    if (url && performance.now() >= prepDeadline) { url = null; staggered = true; ac.P.abort(); }
    if (url) {
      const limit = Math.floor(cutoff - performance.now());
      if (limit <= 0) result = lsVerdict((ended ?? await s).x);
      else {
        ({ result, winner } = await decide(s, begin("H", limit, (l, signal) => https!.read(url!, l, signal))));
      }
    } else if (ended) result = lsVerdict(ended.x);
    else {
      if (!staggered) { const e = await Promise.race([s, wake]); if (e.who === "wake") staggered = true; else return { result: lsVerdict(e.x), hedge: null }; }
      const limit = Math.floor(cutoff - performance.now());
      if (limit <= 0) result = lsVerdict((await s).x);
      else ({ result, winner } = await decide(s, begin("B", limit, read)));
    }
  } finally {
    clearTimeout(wakeTimer);
    for (const c of Object.values(ac)) c.abort();
    // Await the stopped reads: runGit settles an aborted read within its cleanup time. The bound below only
    // covers a probe that ignores the signal, so that one cannot hold the call forever.
    const bound = L.cleanup * 2 + 500;
    let guard: ReturnType<typeof setTimeout> | undefined, rmGuard: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled(runs), new Promise(r => { guard = setTimeout(r, bound); })]);
    clearTimeout(guard);
    // Only now is the list of removals complete (an aborted read registers its removal when it ends). They are an
    // extra: awaited for the time left until the cutoff, never past it; a removal still running then finishes on its own.
    const left = Math.min(bound, cutoff - performance.now());
    if (left > 0 && https?.background.length) await Promise.race([Promise.allSettled(https.background), new Promise(r => { rmGuard = setTimeout(r, left); })]);
    clearTimeout(rmGuard);
  }
  const text = (x: LsSeen | undefined) => `${x ? x.ms : "?"}ms ${x?.kind ?? "aborted"}`;
  // HTTPS started: A is the HTTPS read, B the SSH read. SSH-only calls keep the old line (A and B both SSH).
  if (began.has("H")) return { result, hedge: `ls-remote hedged, A https ${text(seen.H)}, B ssh ${text(seen.S)}, winner ${winner === "H" ? "A" : winner === "S" ? "B" : winner}` };
  if (began.has("B")) return { result, hedge: `ls-remote hedged, A ${text(seen.S)}, B ${text(seen.B)}, winner ${winner === "S" ? "A" : winner}` };
  return { result, hedge: null };
}

/**
 * The resolved process source for launch material: `fresh` requires a live origin tip, except when an internal
 * launch explicitly permits a recent live verification after a failed read. Read-only unless `sync` is asked and the project
 * allows it: then a clean clone on its branch that is strictly behind is fetched and moved to that tip.
 */
export async function sourceGet(projectId: string, c: ProjectConfig, p: Probes = realProbes, o: SourceOptions = {}): Promise<SourceResult> {
  const L = { ...LIMITS, ...o.limits }, configured = Boolean(c.clonePath && c.branch), enabled = c.enabled ?? false;
  const r: SourceResult = { projectId, configured, enabled, clonePath: c.clonePath ?? null, branch: c.branch ?? null, head: null, originHead: null, state: "not_configured", reason: "clonePath and branch are not both set", fetchedAt: null, synced: null };
  if (!configured) return r;
  // Disabled projects keep their legacy launch source: answer before any filesystem or git probe.
  if (!enabled) return { ...r, state: "disabled", reason: "the own rules source is not enabled for this project" };
  const branch = c.branch!, ref = "refs/heads/" + branch, deadline = p.now() + L.deadline, log = o.log ?? (() => {});
  const done = (state: SourceResult["state"], reason: string | null): SourceResult => ({ ...r, state, reason });
  try {
    let clone: string;
    try { clone = p.realpath(c.clonePath!); } catch { return done("missing", `${c.clonePath} does not exist`); }
    // Every git process gets the smaller of its own limit and what is left of this call's deadline once its own
    // cleanup is set aside, so timeout plus cleanup of every step stays inside the deadline.
    const budget = (limit: number, reserve = 0) => Math.min(limit, deadline - p.now() - L.cleanup - reserve);
    const git = (args: string[], limit = L.local) => p.run(clone, args, budget(limit), L.cleanup);
    const must = async (args: string[]) => {
      const g = await git(args);
      if (g.code !== 0) throw new Error(`git ${args.join(" ")} failed in ${clone}: ${g.err || "exit " + g.code}`);
      return g.out.trim();
    };
    // Exit 0 is yes and 1 is no; any other exit (timeout, broken repository) is an error, never a diagnosis.
    const yes = async (args: string[]) => {
      const g = await git(args);
      if (g.code === 0 || g.code === 1) return g.code === 0;
      throw new Error(`git ${args[0]} failed in ${clone}: ${g.err || "exit " + g.code}`);
    };
    const identity = async (): Promise<{ form: string } | { wrong: string }> => {
      const form = await must(["rev-parse", "--symbolic-full-name", "HEAD"]);
      if (form === "HEAD") return (await yes(["merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/" + branch])) ? { form } : { wrong: `the clone ${clone} is detached at a commit that is not on origin/${branch}` };
      return form === ref ? { form } : { wrong: `the clone ${clone} is on ${form}, not ${branch}` };
    };
    const changedFiles = async () => (await must(["status", "--porcelain", "--untracked-files=no"])).split("\n").filter(Boolean).length;

    // Set when a second ls-remote read was started; logged once the state of the call is known.
    let hedged: string | undefined;
    const evaluate = async (): Promise<SourceResult> => {
      hedged = undefined;
      let outcome = "error";
      try { const res = await probe(); outcome = res.state; return res; } finally { if (hedged) log(`source.get ${projectId}: ${hedged}, outcome ${outcome}`); }
    };
    const probe = async (): Promise<SourceResult> => {
      const inside = await git(["rev-parse", "--is-inside-work-tree"]);
      if (inside.code !== 0 || inside.out.trim() !== "true") return done("missing", `${clone} is not a git work tree`);
      r.clonePath = clone;
      const head = await must(["rev-parse", "HEAD"]);
      r.head = head;
      const common = await git(["rev-parse", "--git-common-dir"]);
      if (common.code === 0) r.fetchedAt = p.mtime(resolve(clone, common.out.trim(), "FETCH_HEAD"));
      const id = await identity();
      if ("wrong" in id) { o.state?.verified.delete(projectId); return done("wrong_branch", id.wrong); }
      const changed = await changedFiles();
      if (changed) { o.state?.verified.delete(projectId); return done("dirty", `${changed} tracked file${changed === 1 ? "" : "s"} changed in ${clone}`); }
      const previous = o.state?.verified.get(projectId);
      if (previous && (previous.clone !== clone || previous.branch !== branch || previous.form !== id.form || previous.head !== head)) o.state?.verified.delete(projectId);
      const lsArgs = ["ls-remote", "--exit-code", "origin", ref];
      const gh = p.ghPath?.() ?? null, readUrl = (url: string) => gh ? httpsReadArgs(url, ref, gh) : null;
      // The read directory's parent is the one `GIT_CEILING_DIRECTORIES` entry: a temp path that is relative or has the list separator means SSH only.
      const readBase = tmpdir(); // read once: the same base decides whether HTTPS is offered and is the one the read uses
      const background: Promise<unknown>[] = [];
      const https: HttpsRead | undefined = gh && readUrl("https://github.com/o/r") && usableReadBase(readBase) ? {
        background,
        prepare: (left, signal) => httpsOrigin(args => { const limit = Math.min(L.local, Math.floor(left())); return limit > 0 ? p.run(clone, args, limit, L.cleanup, signal, prepEnv()) : Promise.resolve({ code: -1, out: "", err: "git timed out" }); }),
        read: async (url, limit, signal) => {
          const end = performance.now() + limit, args = readUrl(url)!;
          const remove = async (dir: string) => { try { await (p.removeDir ?? (d => rm(d, { recursive: true, force: true })))(dir); } catch { /* a cleanup failure never changes what the read found */ } };
          if (signal.aborted) return { code: -1, out: "", err: "git aborted" };
          // The directory is made asynchronously and the wait is bounded by the budget and the abort: a slow temporary
          // filesystem can neither block the event loop nor hold the call; a directory that arrives late is removed.
          const made = (p.makeReadDir ?? makeReadDir)(readBase);
          let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
          const gate = await Promise.race([
            made.then(dir => ({ dir }), () => ({ failed: true as const })),
            new Promise<{ stop: string }>(r => { timer = setTimeout(() => r({ stop: "git timed out" }), Math.max(0, limit)); onAbort = () => r({ stop: "git aborted" }); signal.addEventListener("abort", onAbort, { once: true }); }),
          ]);
          clearTimeout(timer); signal.removeEventListener("abort", onAbort!);
          if ("stop" in gate) { void made.then(remove, () => {}); return { code: -1, out: "", err: gate.stop }; }
          if ("failed" in gate) return { code: -1, out: "", err: "cannot create a temporary directory" };
          const dir = gate.dir, left = Math.floor(end - performance.now());
          try {
            // Decided or out of time meanwhile: git is not started.
            if (signal.aborted) return { code: -1, out: "", err: "git aborted" };
            if (left <= 0) return { code: -1, out: "", err: "git timed out" };
            return await p.run(dir, args, left, L.cleanup, signal, httpsReadEnv(process.env, "https", dir));
          } finally { background.push(remove(dir)); } // the outcome of git is published at once; the call awaits the cleanup, bounded, after it has decided
        },
      } : undefined;
      const ls = await lsRemoteStep((limit, signal) => p.run(clone, lsArgs, limit, L.cleanup, signal), https, ref, budget(L.lsRemote), L);
      if (ls.hedge) hedged = ls.hedge;
      if ("missing" in ls.result) { o.state?.verified.delete(projectId); return done("unreachable", `branch ${branch} does not exist on origin`); }
      if ("fail" in ls.result) {
        const saved = o.state?.verified.get(projectId), age = saved && p.now() - saved.at;
        if (o.allowRecent && saved && age !== undefined && age >= 0 && age <= 600_000 && saved.clone === clone && saved.branch === branch && saved.form === id.form && saved.head === head) {
          r.originHead = head;
          log(`source.get ${projectId}: using recently verified source after origin did not answer`);
          return done("fresh", null);
        }
        return done("unreachable", `git ls-remote origin failed: ${ls.result.fail}`);
      }
      const tip = ls.result.tip;
      const verifiedAt = p.now();
      r.originHead = tip;
      if (tip === head) {
        o.state?.verified.set(projectId, { clone, branch, form: id.form, head, at: verifiedAt });
        return done("fresh", null);
      }
      o.state?.verified.delete(projectId);
      const short = tip.slice(0, 12);
      let present = await yes(["rev-parse", "--verify", "--quiet", tip + "^{commit}"]);
      const why = async () => !present ? `the origin tip ${short} of ${branch} is not fetched yet`
        : (await yes(["merge-base", "--is-ancestor", "HEAD", tip])) ? `HEAD is behind the origin tip ${short} of ${branch}`
        : (await yes(["merge-base", "--is-ancestor", tip, "HEAD"])) ? `HEAD is ahead of the origin tip ${short} of ${branch}`
        : `HEAD has diverged from the origin tip ${short} of ${branch}`;
      if (!o.sync) return done("stale", await why());
      if (!c.allowSync) return done("stale", `${await why()}; sync not allowed for this project (allowSync is false)`);
      // Every sync attempt logs one line; the answer stays stale with the reason.
      const note = (kind: "skipped" | "failed", reason: string, text = `sync ${kind}: ${reason}`) => { log(`source.get ${projectId}: sync ${kind}: ${reason}`); return done("stale", text); };
      // 1-2. Fetch unless the tracking ref already is the tip (the identity rule of a detached clone reads that ref,
      // so a tip that is merely local is not enough), at most once per interval; fail closed if origin moved meanwhile.
      const tracking = (await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/" + branch])).out.trim();
      if (tracking !== tip) {
        const last = o.state?.lastFetch.get(clone);
        if (last !== undefined && p.now() - last < L.fetchInterval) return note("skipped", `last fetch ${Math.round((p.now() - last) / 1000)} s ago`);
        o.state?.lastFetch.set(clone, p.now());
        // An explicit forced refspec, so a narrowed remote.origin.fetch or a force-push still lands in the tracking ref.
        const f = await git(["fetch", "--no-tags", "origin", `+${ref}:refs/remotes/origin/${branch}`], L.fetch);
        if (f.code !== 0) return note("failed", f.err || "git fetch exit " + f.code);
        const fetched = await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/" + branch]);
        if (fetched.out.trim() !== tip) { const why = `origin moved during sync (ls-remote ${tip}, fetched ${fetched.out.trim() || "nothing"})`; return note("skipped", why, why); }
        present = true;
      }
      // 3. Only a strict fast-forward.
      if (!(await yes(["merge-base", "--is-ancestor", "HEAD", tip]))) return done("stale", await why());
      // 4. Re-validate right before moving, so a clone changed meanwhile is never moved, least of all backward.
      if ((await must(["rev-parse", "HEAD"])) !== head) return note("skipped", "aborted, HEAD moved", "sync aborted: HEAD moved");
      const again = await identity();
      if ("wrong" in again || again.form !== id.form) return note("skipped", "aborted, the branch changed", "sync aborted: the branch changed");
      if (await changedFiles()) return note("skipped", "aborted, tracked files changed", "sync aborted: tracked files changed");
      // 5. Move, keeping the detached or attached form.
      // The move leaves a reserved slot (a local call and its cleanup), so its result can always be read and logged.
      const moveBudget = budget(L.move, L.local + L.cleanup);
      if (moveBudget <= 0) return note("skipped", "not enough time left to move");
      const mv = await p.run(clone, id.form === "HEAD" ? ["checkout", "-q", "--detach", tip] : ["merge", "--ff-only", "-q", tip], moveBudget, L.cleanup);
      const read = await p.run(clone, ["rev-parse", "HEAD"], budget(L.local), L.cleanup);
      if (read.code !== 0) {
        const why = `the move ran but HEAD could not be read: ${read.err || "exit " + read.code}`;
        log(`source.get ${projectId}: sync failed: ${why} (from ${head}, target ${tip})`);
        return { ...r, head: null, state: "error", reason: why };
      }
      const after = read.out.trim();
      r.head = after;
      if (after !== tip) return note("failed", mv.err || `HEAD is ${after.slice(0, 12)} after the move`);
      r.synced = { from: head, to: tip };
      o.state?.verified.set(projectId, { clone, branch, form: id.form, head: tip, at: verifiedAt });
      log(`source.get ${projectId}: synced ${head} -> ${tip}`);
      return done("fresh", null);
    };

    if (!o.sync || !c.allowSync || !o.state) return await evaluate();
    const result = await withLock(o.state.locks, clone, deadline - p.now(), evaluate);
    if (result === LOCK_TIMEOUT) { log(`source.get ${projectId}: sync skipped: deadline reached while another sync was running`); return done("stale", "sync skipped: deadline reached while another sync was running"); }
    return result;
  } catch (e) {
    return { ...r, clonePath: c.clonePath!, head: null, originHead: null, fetchedAt: null, synced: null, state: "error", reason: (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300) };
  }
}

export type Scan = { name: string; error?: string; ctimeMs: number };

/** The server's own checks on one skill, plus the newest ctime of the directory tree. */
export function scanSkill(skillsRoot: string, name: string): Scan {
  let newest = 0;
  try {
    if (!SKILL_NAME.test(name)) throw new Error("name is not a valid skill name");
    const dir = join(skillsRoot, name), top = lstatSync(dir);
    if (!top.isDirectory()) throw new Error("not a directory");
    newest = top.ctimeMs;
    let count = 0;
    const walk = (d: string, root: boolean) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (++count > MAX_SKILL_ENTRIES) throw new Error("too many files");
        const p = join(d, e.name), st = lstatSync(p);
        newest = Math.max(newest, st.ctimeMs);
        if (st.isSymbolicLink()) {
          if (!root || e.name !== "SKILL.md") throw new Error(`symlink ${relative(dir, p)}`);
          newest = Math.max(newest, statSync(p).ctimeMs);
        } else if (st.isDirectory()) walk(p, false);
        else if (!st.isFile()) throw new Error(`not a regular file: ${relative(dir, p)}`);
      }
    };
    walk(dir, true);
    const fm = matter(readFileSync(join(dir, "SKILL.md"), "utf8")).data as { name?: unknown; description?: unknown };
    if (fm.name !== name) throw new Error("frontmatter name differs from the directory name");
    if (typeof fm.description !== "string" || !fm.description.trim() || fm.description.length > 1024) throw new Error("description is missing or over 1,024 characters");
    return { name, ctimeMs: newest };
  } catch (e) {
    return { name, ctimeMs: newest, error: e instanceof Error ? e.message.split("\n")[0]!.slice(0, 160) : "unreadable" };
  }
}

/** Names of the entries that look like skills: directories, or links, not dotfiles or plain files. */
export function skillNames(skillsRoot: string): string[] {
  try { return readdirSync(skillsRoot, { withFileTypes: true }).filter(e => !e.name.startsWith(".") && (e.isDirectory() || e.isSymbolicLink())).map(e => e.name).sort(); } catch { return []; }
}

/** For one operation: each skills folder is listed once and each skill is scanned once. */
export function skillReads() {
  const listed = new Map<string, string[]>(), scanned = new Map<string, Scan>();
  return {
    names(root: string) {
      let names = listed.get(root);
      if (!names) listed.set(root, names = skillNames(root));
      return names;
    },
    scan(root: string, name: string) {
      const key = join(root, name);
      let scan = scanned.get(key);
      if (!scan) scanned.set(key, scan = scanSkill(root, name));
      return scan;
    },
  };
}
export type SkillReads = ReturnType<typeof skillReads>;

export type Skipped = { name: string; reason: string };
export type Evaluation = { selectable: string[]; skipped: Skipped[] };

/** The reconciliation rule: a name is selectable only if linked here, valid, quiet for the grace period and clash-free. */
export function evaluateSkills(source: Source, linkedDir: string, now: number, clashes: ReadonlyMap<string, string>, graceMs = GRACE_MS, reads = skillReads()): Evaluation {
  const root = skillsRootOf(source), selectable: string[] = [], skipped: Skipped[] = [];
  for (const name of reads.names(root)) {
    if (RESERVED_SKILLS.includes(name)) { skipped.push({ name, reason: "reserved for the plugin's own skill" }); continue; }
    const clash = clashes.get(name);
    if (clash) { skipped.push({ name, reason: `also a skill of another enabled project (${clash})` }); continue; }
    const scan = reads.scan(root, name);
    if (scan.error) { skipped.push({ name, reason: "invalid: " + scan.error }); continue; }
    const link = join(linkedDir, name);
    let linkCtime: number;
    try {
      const st = lstatSync(link);
      if (!st.isSymbolicLink() || resolve(linkedDir, readlinkSync(link)) !== join(root, name)) throw new Error();
      linkCtime = st.ctimeMs;
    } catch { skipped.push({ name, reason: "not linked yet" }); continue; }
    const age = now - Math.max(scan.ctimeMs, linkCtime);
    if (age <= graceMs) { skipped.push({ name, reason: `changed ${Math.max(0, Math.round(age / 1000))} s ago, waits ${graceMs / 1000} s` }); continue; }
    selectable.push(name);
  }
  return { selectable, skipped };
}

/** Make linkedDir hold exactly the wanted symlinks (name -> target). Only symlinks are ever removed. */
export function syncLinks(linkedDir: string, wanted: ReadonlyMap<string, string>) {
  mkdirSync(linkedDir, { recursive: true });
  for (const entry of readdirSync(linkedDir)) {
    const path = join(linkedDir, entry);
    try {
      if (!lstatSync(path).isSymbolicLink()) continue;
      if (wanted.get(entry) === readlinkSync(path)) continue;
      unlinkSync(path);
    } catch { /* another resolution removed it first */ }
  }
  for (const [name, target] of wanted) {
    try { lstatSync(join(linkedDir, name)); } catch {
      try { symlinkSync(target, join(linkedDir, name), "dir"); } catch (e) { if ((e as { code?: string }).code !== "EEXIST") throw e; }
    }
  }
}
