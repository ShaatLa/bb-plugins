import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { mkdtemp, writeFile, chmod, readFile, readdir, rm, mkdir, stat, utimes, lutimes, symlink, realpath, truncate, readlink } from "node:fs/promises";
import { openSync, closeSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { parseStart } from "./orphans.js";

// A remote-run test uploads the whole worktree; on a loaded machine that exceeds the 5 s default.
vi.setConfig({ testTimeout: 30000 });

const dirs: string[] = [];
afterEach(async () => { await reapFixtures(); for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
// The wrapper keeps state under HOME, so no fixture here may launch it with the developer's: a fixture that sets none of its own inherits this one.
const testHome = realpathSync(mkdtempSync(join(tmpdir(), "slots-local-home-")));
process.env.HOME = testHome;
afterAll(() => rmSync(testHome, { recursive: true, force: true }));

// --- Fixture process harness: each slots-run.sh fixture owns one process group, and every group is reaped ---
// The fixture runs under `launch` (its own detached group, registered before anything waits on it). Descendants that move
// to another group are found through the PID/PPID/PGID tree before any signal. A group that may outlive its parent is
// registered, so it is found even after the parent has exited: a fixture command that detaches itself on purpose appends
// "<pid> <pgid>" to $SLOTS_TEST_REG, and the fake `terminal run` does it for the command the real runner moves into its own
// group (the runner's setpgrp) before that command starts. Nothing is signaled by name, and never the group of this test
// process. Without a usable `ps` the reaper still signals the root and registered groups.
const fixtures = new Map<ChildProcess, string>(); // root child -> its registration file
let regSeq = 0;
let psBin = "ps", psTimeoutMs = 5000; // the process table query is bounded; a test may point these at a missing or hung ps
// Prefixed to the command of a fake `terminal run` (see TRACK_COMMAND): registers that shell and its group.
const REGISTER_SELF = `perl -e 'open F, ">>", $ENV{SLOTS_TEST_REG}; print F getppid(), " ", getpgrp(), $/'; `;
/** Shell for a fake `terminal run`, before it runs the runner: a trailing `sh -c <text>` command registers its own group first. */
const TRACK_COMMAND = `if [ -n "$SLOTS_TEST_PRELUDE" ]; then
      t_n=$#; t1=; t2=; t3=
      for t_a; do t3=$t2; t2=$t1; t1=$t_a; done
      if [ "$t2" = -c ] && [ "$t3" = sh ]; then
        t_i=0
        for t_a; do t_i=$((t_i + 1)); if [ "$t_i" -eq "$t_n" ]; then set -- "$@" "$SLOTS_TEST_PRELUDE$t_a"; else set -- "$@" "$t_a"; fi; done
        shift "$t_n"
      fi
    fi
    `;
/** Shell for a fake `terminal run`, after its `--` is shifted off: the nonce and the upload path of the runner arguments, past the loader's own (`sh -c LOADER sh rc pc rsum psum <rc + pc chunks>`). */
const NONCE_ARG = '$(shift $((8 + $5 + $6)); echo "$5")';
const UPLOAD_ARG = '$(shift $((8 + $5 + $6)); echo "$4")';
/** The per-attempt id the wrapper passes after the 13 older runner arguments (key, rel, hash, upload, nonce, retmax, git mode, parts, reg, iuse, ilease, input token, input file). */
const ATTEMPT_ARG = '$(shift $((8 + $5 + $6)); echo "${14}")';
/** The mirror key the wrapper passes to the runner (the first runner argument). */
const KEY_ARG = '$(shift $((8 + $5 + $6)); echo "$1")';
function launch(args: string[], opts: SpawnOptions = {}) {
  const reg = join(tmpdir(), `slots-fixture-${process.pid}-${++regSeq}.reg`); dirs.push(reg);
  const child = spawn("sh", args, { ...opts, detached: true, env: { ...(opts.env ?? process.env), SLOTS_TEST_REG: reg, SLOTS_TEST_PRELUDE: REGISTER_SELF } });
  fixtures.set(child, reg);
  return child;
}
type Proc = { pid: number; ppid: number; pgid: number; zombie: boolean };
/** The process table, or undefined where `ps` cannot run; the reaper then falls back to the registered groups alone. */
const procTable = (): Proc[] | undefined => {
  const ran = spawnSync(psBin, ["-axo", "pid=,ppid=,pgid=,stat="], { encoding: "utf8", timeout: psTimeoutMs, killSignal: "SIGKILL", maxBuffer: 32 << 20 });
  const out = ran.error || ran.status !== 0 ? undefined : ran.stdout;
  return out === undefined ? undefined : out.split("\n").flatMap(line => {
    const [pid, ppid, pgid, stat] = line.trim().split(/\s+/);
    return stat && [pid, ppid, pgid].every(n => Number.isInteger(Number(n))) ? [{ pid: +pid, ppid: +ppid, pgid: +pgid, zombie: stat.startsWith("Z") }] : [];
  });
};
// EPERM means the group exists but cannot be signaled (or only a zombie is left): not gone.
const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
async function registered(reg: string) {
  return (await readFile(reg, "utf8").catch(() => "")).split("\n").flatMap(line => { const [pid, pgid] = line.split(" ").map(Number); return pid > 0 && pgid > 0 ? [{ pid, pgid }] : []; });
}
/** The groups of these fixtures and every transitive descendant outside them, wherever it has moved. */
async function ownedBy(roots: ChildProcess[]) {
  const procs = procTable(), own = procs?.find(p => p.pid === process.pid)?.pgid;
  const groups = new Set<number>(), mine = new Map<number, Proc>();
  for (const child of roots) {
    if (child.pid) groups.add(child.pid);
    // A registered group counts while any live process is in it (its leader may be gone), or when there is no table.
    for (const r of await registered(fixtures.get(child)!)) if (!procs || procs.some(p => p.pgid === r.pgid && !p.zombie)) groups.add(r.pgid);
  }
  groups.delete(own ?? -1);
  for (let grew = true; procs && grew;) {
    grew = false;
    for (const p of procs) if (!mine.has(p.pid) && p.pid !== process.pid && !p.zombie && (groups.has(p.pgid) || mine.has(p.ppid))) { mine.set(p.pid, p); grew = true; }
  }
  for (const p of mine.values()) if (mine.has(p.pgid) && p.pgid !== own) groups.add(p.pgid); // a group led by a descendant is theirs too
  return { mine, groups, table: procs !== undefined };
}
/** TERM, bounded wait, KILL for what is left, then confirm; idempotent. Throws if something outlives the KILL. */
async function reap(roots: ChildProcess[]) {
  const recorded = (await Promise.all(roots.map(c => registered(fixtures.get(c)!)))).flat();
  if (!roots.some(c => c.pid && groupAlive(c.pid)) && !recorded.some(r => groupAlive(r.pgid))) return; // the common case: nothing left, no ps
  const { mine, groups, table } = await ownedBy(roots); // taken while parents are alive, before any signal
  // Still running: members of an owned group, or a recorded descendant of the same identity (pid and group).
  const left = () => (table ? procTable() ?? [] : []).filter(p => mine.get(p.pid)?.pgid === p.pgid && !p.zombie);
  const pending = () => [...groups].some(groupAlive) || left().length > 0;
  const send = (signal: NodeJS.Signals) => {
    for (const g of groups) try { process.kill(-g, signal); } catch { /* group gone */ }
    for (const p of left()) if (!groups.has(p.pgid)) try { process.kill(p.pid, signal); } catch { /* already gone */ }
  };
  const settle = async (ms: number) => { for (const end = Date.now() + ms; pending() && Date.now() < end;) await sleep(20); };
  if (!pending()) return;
  send("SIGTERM"); await settle(1000);
  send("SIGKILL"); await settle(2000);
  if (pending()) throw new Error("fixture processes survived SIGKILL: " + [...groups].filter(groupAlive).map(g => `group ${g}`).concat(left().map(p => `pid ${p.pid}`)).join(" "));
}
async function reapFixtures() { const roots = [...fixtures.keys()]; try { await reap(roots); } finally { for (const c of roots) fixtures.delete(c); } }
/** ESRCH for a pid or (negative) group, allowing the moment the kernel needs to reap an orphaned zombie. */
const esrch = async (id: number) => { for (let i = 0; i < 300; i++) { try { process.kill(id, 0); } catch (e) { return (e as NodeJS.ErrnoException).code; } await sleep(10); } return "alive"; };
const within = async <T,>(p: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([p, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]); } finally { clearTimeout(timer); }
};
type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number; encoding?: string };
/** Run slots-run.sh (or any `sh` argument list) as a fixture: stdout/stderr collected, result at exit, bounded by `timeout`. */
async function runSh(args: string[], { input = "", timeout = 60000, cwd, env }: RunOptions = {}) {
  const child = launch(args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.setEncoding("utf8").on("data", d => { stdout += d; });
  child.stderr!.setEncoding("utf8").on("data", d => { stderr += d; });
  child.stdin!.on("error", () => {}); child.stdin!.end(input);
  const closed = new Promise<true>(resolve => child.once("close", () => resolve(true)));
  const exit = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("exit", (status, signal) => resolve({ status, signal })); child.once("error", reject);
  });
  try {
    const done = await within(exit, timeout);
    if (!done) throw new Error(`fixture still running after ${timeout} ms: ${args.slice(0, 1)}`);
    // A grandchild holding the pipes must not hang the helper: give them a moment, then cut them and reap the group.
    if (!(await within(closed, 2000))) { child.stdout!.destroy(); child.stderr!.destroy(); await reap([child]); }
    return { ...done, stdout, stderr };
  } catch (error) { await reap([child]); throw error; }
}
/** Wait independently of the simulated product clock; timeout must never release the fixture. */
const boundedWait = (path: string, { predicate, maxMs = 30000, step = 10000 }: { predicate: "-e" | "-s"; maxMs?: number; step?: number }) => {
  if (maxMs <= 0 || maxMs > 60000) throw new Error("invalid fixture deadline");
  return `perl -MTime::HiRes=clock_gettime,usleep,CLOCK_MONOTONIC -e 'my ($path,$pred,$ms,$step)=@ARGV; my $end=clock_gettime(CLOCK_MONOTONIC)+$ms/1000; while (1) { exit 0 if $pred eq "-e" ? -e $path : -s $path; if (clock_gettime(CLOCK_MONOTONIC) >= $end) { print STDERR "bounded-wait-timeout $path\\n"; exit 97; } usleep($step); }' -- "${path}" "${predicate}" ${maxMs} ${step} || exit $?`;
};
const receiptWait = (maxMs = 30000, predicate: "-e" | "-s" = "-e") => `: > "$READY"; ${boundedWait("$STOP", { predicate, maxMs })}; `;

/** A command that waits until the log holds `count` heartbeats (at most 10 s), then runs `then`: a heartbeat cycle is slower on some hosts. */
const waitLog = (count: number, then = ":") => `i=0; until [ "$(grep -c "slots heartbeat" "$LOG")" -ge ${count} ] || [ $i -ge 1000 ]; do i=$((i + 1)); sleep 0.01; done; ${then}`;
async function run(body: string, command: string, input = "", args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), "slots-wrapper-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log");
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\n${body}\n`); await chmod(bb, 0o755);
  const result = await runSh(["./slots-run.sh", ...args, "--est", "1m", "--job", "test", "--", "sh", "-c", command], {
    cwd: import.meta.dirname, input, encoding: "utf8", env: { ...process.env, LOG: log, SLOTS_RUN_TEST_STEP: "0.01", ...extraEnv, PATH: `${dir}:${extraEnv.PATH ?? process.env.PATH}` }, timeout: 30000,
  });
  return { result, log: await readFile(log, "utf8") };
}
it("passes stdin and command status and cleans up once", async () => {
  const { result, log } = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', 'cat; exit 7', 'hello\n');
  expect(result.status).toBe(7); expect(result.stdout).toBe('hello\n');
  expect(result.stderr).toBe('slots-run: grant use use-1 lease lease-2 host host_local\n'); expect(log.match(/slots done use-1/g)).toHaveLength(1);
});
const REG_ID = "reg-" + "q".repeat(24);
const registering = (reply: string) => `case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) echo "${reply}" ;; esac`;
it("asks the host to bind when ps cannot record a local process proof", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const bin = await mkdtemp(join(tmpdir(), "slots-ps-")); dirs.push(bin);
  await writeFile(join(bin, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(bin, "ps"), 0o755);
  const body = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) exit 0 ;; esac ;; esac`;
  const { result, log } = await run(body, "echo ran; exit 3", "", [], { HOME: home, PATH: `${bin}:${process.env.PATH}` });
  expect(result.status).toBe(3); expect(result.stdout).toBe("ran\n");
  expect(log).toMatch(/slots run bind --use use-1 --reg reg-q{24} --pid [0-9]+ --launcher [0-9]+ --why ps/);
  expect(result.stderr).not.toContain("process proof not recorded");
});
it("warns once when the host refuses the missing proof while preserving command output and status", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const bin = await mkdtemp(join(tmpdir(), "slots-ps-")); dirs.push(bin);
  await writeFile(join(bin, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(bin, "ps"), 0o755);
  const body = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) exit 1 ;; esac ;; esac`;
  const { result } = await run(body, "echo ran; exit 7", "", [], { HOME: home, PATH: `${bin}:${process.env.PATH}` });
  expect(result.status).toBe(7); expect(result.stdout).toBe("ran\n");
  expect(result.stderr.match(/slots-run: process proof not recorded \(ps\); an abandoned process of this run will not be found/g)).toHaveLength(1);
});
it("times out a host bind and still starts the command", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const bin = await mkdtemp(join(tmpdir(), "slots-ps-")); dirs.push(bin);
  await writeFile(join(bin, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(bin, "ps"), 0o755);
  const body = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) exec sleep 30 ;; esac ;; esac`;
  const { result } = await run(body, "echo ran; exit 4", "", [], { HOME: home, PATH: `${bin}:${process.env.PATH}` });
  expect(result.status).toBe(4); expect(result.stdout).toBe("ran\n");
  expect(result.stderr.match(/process proof not recorded \(ps\)/g)).toHaveLength(1);
});
it("warns with unknown when the status file cannot be written", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const bin = await mkdtemp(join(tmpdir(), "slots-ps-")); dirs.push(bin);
  await writeFile(join(bin, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(bin, "ps"), 0o755);
  const { result } = await run(registering(`${REG_ID} host_local`), "echo ran; exit 4", "", [], { HOME: home, PATH: `${bin}:${process.env.PATH}`, SLOTS_RUN_TEST_PROOF_STATUS: join(home, "absent", "status") });
  expect(result.status).toBe(4); expect(result.stdout).toBe("ran\n");
  expect(result.stderr.match(/process proof not recorded \(unknown\)/g)).toHaveLength(1);
});
it("preserves a running command's successful SIGTERM status after host binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-signal-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log"), ready = join(dir, "ready");
  await writeFile(join(dir, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(dir, "ps"), 0o755);
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) exit 0 ;; esac ;; esac\n`); await chmod(bb, 0o755);
  const child = launch(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", 'trap "exit 0" TERM; : > "$READY"; while :; do sleep 0.1; done'], { cwd: import.meta.dirname, stdio: "ignore", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir, LOG: log, READY: ready, SLOTS_RUN_TEST_STEP: "0.01" } });
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  try { await waitFor(ready); process.kill(child.pid!, "SIGTERM"); expect(await within(exited, 10000)).toBe(0); }
  finally { await reap([child]); }
});
it("stops the helper and bind call when interrupted during the handshake", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-signal-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log"), pidfile = join(dir, "bindpid");
  await writeFile(join(dir, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(dir, "ps"), 0o755);
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) echo $$ > "$BINDPID"; exec sleep 30 ;; esac ;; esac\n`); await chmod(bb, 0o755);
  // pkill returns late: the helper is past its killed bind call before the wrapper goes on, and the command still must not start.
  await writeFile(join(dir, "pkill"), `#!/bin/sh\nPATH=\${PATH#*:} pkill "$@"\nsleep 0.5\n`); await chmod(join(dir, "pkill"), 0o755);
  const child = launch(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", ': > "$RAN"'], { cwd: import.meta.dirname, stdio: "ignore", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir, LOG: log, RAN: join(dir, "ran"), BINDPID: pidfile, SLOTS_RUN_TEST_STEP: "0.01" } });
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  let pid = 0;
  for (let i = 0; i < 500 && !pid; i++) { pid = Number(await readFile(pidfile, "utf8").catch(() => "")) || 0; if (!pid) await sleep(20); }
  try {
    expect(pid).toBeGreaterThan(1); process.kill(child.pid!, "SIGTERM");
    expect(await within(exited, 10000)).toBe(130); expect(await esrch(pid)).toBe("ESRCH");
    await expect(stat(join(dir, "ran"))).rejects.toThrow();
  } finally { if (pid > 1) try { process.kill(pid, "SIGKILL"); } catch { /* already ended */ } }
});
it("asks the host to bind when the runs directory cannot be created", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  await mkdir(join(home, ".bb-slots")); await writeFile(join(home, ".bb-slots", "runs"), "blocked");
  const body = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) exit 0 ;; esac ;; esac`;
  const { result, log } = await run(body, "echo ran", "", [], { HOME: home });
  expect(result.status).toBe(0); expect(result.stdout).toBe("ran\n");
  expect(log).toMatch(/slots run bind .*--why runs-dir/);
  expect(result.stderr).not.toContain("process proof not recorded");
});
it("asks the host to bind when the runs directory is read-only", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const runs = join(home, ".bb-slots", "runs"); await mkdir(runs, { recursive: true }); await chmod(runs, 0o500);
  const body = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) exit 0 ;; esac ;; esac`;
  try {
    const { result, log } = await run(body, "echo ran", "", [], { HOME: home });
    expect(result.status).toBe(0); expect(result.stdout).toBe("ran\n");
    expect(log).toMatch(/slots run bind .*--why write/); expect(result.stderr).not.toContain("process proof not recorded");
  } finally { await chmod(runs, 0o700); }
});
it("binds while the leader is alive before a command leaves a background child", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const bin = await mkdtemp(join(tmpdir(), "slots-ps-")); dirs.push(bin);
  await writeFile(join(bin, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(bin, "ps"), 0o755);
  const body = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) kill -0 "$9" || exit 1 ;; esac ;; esac`;
  const { result, log } = await run(body, "sleep 30 >/dev/null 2>&1 &", "", [], { HOME: home, PATH: `${bin}:${process.env.PATH}` });
  const pid = Number(log.match(/slots run bind .*--pid (\d+)/)?.[1]);
  try { expect(pid).toBeGreaterThan(1); expect(result.status).toBe(0); expect(result.stderr).not.toContain("process proof not recorded"); }
  finally { if (pid > 1) { try { process.kill(-pid, "SIGKILL"); } catch { /* already ended */ } expect(await esrch(-pid)).toBe("ESRCH"); } }
});
it("runs a registered local command under a supervisor that leads its own process group, passes its status and stdin, and writes the launcher proof first", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const { result, log } = await run(registering(`${REG_ID} host_local`), 'cat; ps -o pgid= -p $$; echo $$; exit 3', 'hi\n', [], { HOME: home, TZ: "Asia/Kolkata" });
  expect(log).not.toContain("slots run bind");
  const [echoed, pgid, pid] = result.stdout.trim().split(/\s+/);
  expect(result.status).toBe(3); expect(echoed).toBe("hi"); expect(pid).not.toBe(pgid);
  expect(log).toContain("slots run register --use use-1");
  const proof = JSON.parse(await readFile(join(home, ".bb-slots", "runs", `${REG_ID}.json`), "utf8"));
  // The supervisor leads the group (its pid is the group id) and the command is its child, in that group.
  expect(proof).toMatchObject({ regId: REG_ID, uid: process.getuid!(), leaderPid: Number(pgid), pgid: Number(pgid) });
  expect(proof.launcherPid).toBeGreaterThan(1); expect(proof.launcherPid).not.toBe(proof.leaderPid);
  // Start times are written in UTC whatever the command's own TZ is: read as UTC they are now, not hours away.
  for (const start of [proof.leaderStart, proof.launcherStart]) expect(Math.abs(parseStart(start) - Date.now())).toBeLessThan(5 * 60_000);
  expect(log.match(/slots done use-1/g)).toHaveLength(1);
});
// The supervisor must get the caller's stdin: dash replaces fd 0 of a background command before `<&0` is read. The command sees no
// copy of the stdin at fd 9; with a closed fd 0 the command still runs and its status comes back. Run by the system sh and by dash.
const dashPath = spawnSync("sh", ["-c", "command -v dash"], { encoding: "utf8" }).stdout.trim();
const stdinShells = [["sh", "sh"], ["dash", dashPath]] as const;
async function registeredShell(shell: string, command: string, { input, closed }: { input?: string; closed?: boolean }) {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const dir = await mkdtemp(join(tmpdir(), "slots-wrapper-")); dirs.push(dir);
  const bb = join(dir, "bb");
  await writeFile(bb, `#!/bin/sh\n${registering(`${REG_ID} host_local`)}\n`); await chmod(bb, 0o755);
  const wrapper = ["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", command];
  const args = closed ? ["-c", 'exec 0<&-; exec "$@"', "closed-stdin", shell, ...wrapper] : wrapper;
  return spawnSync(closed ? "sh" : shell, args, {
    cwd: import.meta.dirname, input, encoding: "utf8", timeout: 30000,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: home, SLOTS_RUN_TEST_STEP: "0.01" },
  });
}
for (const [name, shell] of stdinShells) {
  it.skipIf(!shell)(`a registered local run under ${name} passes the exact stdin and status, and the command has no fd 9`, async () => {
    const result = await registeredShell(shell, 'cat; (: <&9) 2>/dev/null && echo fd9 || echo nofd9; exit 3', { input: "exact\ninput" });
    expect(result.status, result.stderr).toBe(3); expect(result.stdout).toBe("exact\ninputnofd9\n");
  });
  it.skipIf(!shell)(`a registered local run under ${name} with a closed stdin still runs the command and returns its status`, async () => {
    const result = await registeredShell(shell, 'echo ran; exit 3', { closed: true });
    expect(result.status, result.stderr).toBe(3); expect(result.stdout).toBe("ran\n");
  });
}
// A pty (through python3) gives the wrapper a terminal on stdin: such a run keeps the plain, ungrouped execution, so no proof
// would ever be written and no registration is asked for.
// python ignores SIGPIPE and its children inherit that, which makes `tr | head` spin forever; a real terminal does not.
const PTY = "import os,pty,signal,sys; signal.signal(signal.SIGPIPE, signal.SIG_DFL); sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";
it.skipIf(spawnSync("python3", ["--version"]).status !== 0)("a local run on a terminal is not registered, since it would never write a proof", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const dir = await mkdtemp(join(tmpdir(), "slots-wrapper-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log");
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\n${registering(`${REG_ID} host_local`)}\n`); await chmod(bb, 0o755);
  const result = spawnSync("python3", ["-I", "-c", PTY, "sh", "./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", "exit 5"], {
    cwd: import.meta.dirname, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, HOME: home, SLOTS_RUN_TEST_STEP: "0.01" }, timeout: 30000,
  });
  const text = await readFile(log, "utf8");
  expect(result.status).toBe(5); expect(text).toContain("slots done use-1"); expect(text).not.toContain("slots run register");
  await expect(readdir(join(home, ".bb-slots", "runs"))).rejects.toThrow();
});
it.each(["none off", "", "garbage", "reg-short"])("runs as before, in the wrapper's group and without a proof, when registration answers %j", async reply => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const { result } = await run(registering(reply), 'ps -o pgid= -p $$; echo $$; exit 4', '', [], { HOME: home });
  const [pgid, pid] = result.stdout.trim().split(/\s+/);
  expect(result.status).toBe(4); expect(pgid).not.toBe(pid);
  await expect(readdir(join(home, ".bb-slots", "runs"))).rejects.toThrow();
});
it("a failing registration command never changes the run", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const { result } = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) exit 9 ;; esac', 'echo ran; exit 0', '', [], { HOME: home });
  expect(result.status).toBe(0); expect(result.stdout).toBe("ran\n");
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
it.each([["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]] as const)("a %s sent to the wrapper's group stops a registered command exactly like an unregistered one", async (signal, status) => {
  for (const reply of ["none off", `${REG_ID} host_local`]) {
    const dir = await mkdtemp(join(tmpdir(), "slots-signal-")); dirs.push(dir);
    const log = join(dir, "log"), pidfile = join(dir, "pid"), bb = join(dir, "bb");
    await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) echo "${reply}" ;; esac\n`); await chmod(bb, 0o755);
    const child = launch(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", 'echo $$ > "$PIDFILE"; exec sleep 30'], { cwd: import.meta.dirname, detached: true, stdio: "ignore",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, PIDFILE: pidfile, HOME: dir, SLOTS_RUN_TEST_STEP: "0.01" } });
    const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
    let pid = 0;
    for (let i = 0; i < 500 && !pid; i++) { pid = Number((await readFile(pidfile, "utf8").catch(() => "")).trim()) || 0; if (!pid) await sleep(20); }
    expect(pid, reply).toBeGreaterThan(0);
    process.kill(-child.pid!, signal);
    expect(await within(exited, 10000), reply).toBe(status);
    expect(alive(pid), reply).toBe(false);
    expect((await readFile(log, "utf8")).match(/slots done use-1/g), reply).toHaveLength(1);
  }
});
it("a command killed by a signal and one that fails keep their exit status when registered", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  for (const [command, expected] of [["kill -TERM $$", 143], ["kill -INT $$", 130], ["exit 0", 0], ["exit 69", 69], ["exit 255", 255]] as const) {
    const { result, log } = await run(registering(`${REG_ID} host_local`), command, "", [], { HOME: home });
    expect(result.status, command).toBe(expected); expect(log.match(/slots done use-1/g), command).toHaveLength(1);
  }
});
/** Waits for a pid or (negative) group to disappear; the supervisor needs about a second to notice a lost wrapper, three more to insist. */
const vanished = async (id: number, ms = 12_000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { process.kill(id, 0); } catch { return true; } await sleep(50); } return false; };
it.each([
  ["a plain command", 'echo "$$ $(ps -o pgid= -p $$)" > "$PIDFILE"; exec sleep 60'],
  ["a command and a child that both ignore TERM", 'trap "" TERM; sleep 60 & echo "$$ $(ps -o pgid= -p $$)" > "$PIDFILE"; wait'],
])("a SIGKILL of the wrapper's own group ends %s, registered or not, and nothing of the run stays behind", async (_name, command) => {
  for (const reply of ["none off", `${REG_ID} host_local`]) {
    const dir = await mkdtemp(join(tmpdir(), "slots-kill-")); dirs.push(dir);
    const log = join(dir, "log"), pidfile = join(dir, "pid"), bb = join(dir, "bb");
    await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) echo "${reply}" ;; esac\n`); await chmod(bb, 0o755);
    const child = launch(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", command], { cwd: import.meta.dirname, detached: true, stdio: "ignore",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, PIDFILE: pidfile, HOME: dir, SLOTS_RUN_TEST_STEP: "0.01" } });
    const exited = new Promise<NodeJS.Signals | null>(resolve => child.once("exit", (_code, signal) => resolve(signal)));
    let pid = 0, pgid = 0;
    for (let i = 0; i < 500 && !pid; i++) { [pid = 0, pgid = 0] = (await readFile(pidfile, "utf8").catch(() => "")).trim().split(/\s+/).map(Number).filter(Number.isFinite); if (!pid) await sleep(20); }
    try {
      expect(pid, reply).toBeGreaterThan(0);
      // The registered command is in a group of its own: the kill below does not reach it directly.
      if (reply === "none off") expect(pgid).toBe(child.pid); else expect(pgid).not.toBe(child.pid);
      process.kill(-child.pid!, "SIGKILL");
      expect(await within(exited, 10_000), reply).toBe("SIGKILL"); // the wrapper itself received it
      expect(await vanished(pid), `${reply}: command still running`).toBe(true);
      expect(await vanished(-pgid), `${reply}: group still running`).toBe(true);
    } finally { try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ } try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  }
}, 40_000);
const SUPERVISOR = async () => (await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8")).match(/^PL='\n([\s\S]*?)\n'$/m)![1]!;

it.each(["exec", "execreg"])("remote %s defaults pagers only when absent", async mode => {
  const pl = await SUPERVISOR();
  const home = await mkdtemp(join(tmpdir(), "slots-pager-")); dirs.push(home);
  const prefix = mode === "execreg" ? [REG_ID] : [];
  for (const value of [undefined, "", "user-pager"]) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.GIT_PAGER; delete env.PAGER;
    if (value !== undefined) { env.GIT_PAGER = value; env.PAGER = value; }
    const r = spawnSync("perl", ["-e", pl, mode, ...prefix, "sh", "-c", 'printf "<%s><%s>" "$GIT_PAGER" "$PAGER"'], { env, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`<${value ?? "cat"}><${value ?? "cat"}>`);
  }
  const r = spawnSync("perl", ["-e", pl, mode, ...prefix, "sh", "-c", 'GIT_PAGER=inside PAGER=inside sh -c \'printf "%s %s" "$GIT_PAGER" "$PAGER"\''], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  expect(r.stdout).toBe("inside inside");
});

const REMOTE_PTY = `import os,pty,sys,select,time,signal
pid,fd=pty.fork()
if pid == 0:
 os.execvp(sys.argv[1],sys.argv[1:])
end=time.monotonic()+4
out=b''
status=None
while time.monotonic()<end:
 r,_,_=select.select([fd],[],[],0.1)
 if r:
  try: out+=os.read(fd,65536)
  except OSError: break
 done,status_now=os.waitpid(pid,os.WNOHANG)
 if done:
  status=status_now
  break
else:
 try:
  with open(os.environ['SLOTS_TEST_REG']) as f:
   for line in f:
    group=int(line.split()[1])
    if group > 1 and group != os.getpgrp():
     try: os.killpg(group,signal.SIGKILL)
     except ProcessLookupError: pass
 except (OSError,ValueError,IndexError): pass
 try: os.kill(pid,signal.SIGKILL)
 except ProcessLookupError: pass
 os.waitpid(pid,0)
 sys.stderr.write('remote pty timed out\\n')
 sys.exit(124)
if status is None: _,status=os.waitpid(pid,0)
sys.stdout.buffer.write(out.replace(b'\\r\\n',b'\\n'))
sys.exit(os.waitstatus_to_exitcode(status))`;
it("the supervisor starts nothing for a wrapper that is already gone, and relays status and signals when the wrapper lives", async () => {
  const pl = await SUPERVISOR(), home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const mark = join(home, "ran"), env = { ...process.env, HOME: home };
  // A pid that is not this process's: the caller was never the parent, as if the wrapper had died before the supervisor began.
  const gone = spawnSync("perl", ["-e", pl, "execsup", REG_ID, "999999", join(home, "status"), "sh", "-c", `echo ran > ${mark}`], { env, encoding: "utf8" });
  expect(gone.status).toBe(1);
  await expect(readFile(mark, "utf8")).rejects.toThrow(); await expect(readdir(join(home, ".bb-slots", "runs"))).rejects.toThrow();
  const run = (command: string) => spawnSync("perl", ["-e", pl, "execsup", REG_ID, String(process.pid), join(home, "status"), "sh", "-c", command], { env, encoding: "utf8" });
  expect(run("exit 6").status).toBe(6);
  expect(run("kill -TERM $$").signal).toBe("SIGTERM");
  expect(run("kill -KILL $$").signal).toBe("SIGKILL");
  expect(run("echo $0 x; exit 0").stdout).toBe("sh x\n");
  expect(JSON.parse(await readFile(join(home, ".bb-slots", "runs", `${REG_ID}.json`), "utf8")).launcherPid).toBe(process.pid);
  const missing = spawnSync("perl", ["-e", pl, "execsup", "reg-" + "z".repeat(24), String(process.pid), join(home, "status"), "/nonexistent/command"], { env, encoding: "utf8" });
  expect(missing.status).toBe(127); expect(missing.stderr).toContain("cannot run /nonexistent/command");
});
/** The remote scenario of the spill test with a fake `slots run register`: the fake machine runs the runner locally under its own HOME. */
async function remoteWorld(register: string, acquireOut = "use use-1 lease lease-2 renew 30 host host_example") {
  const dir = await mkdtemp(join(tmpdir(), "slots-spill-")); dirs.push(dir);
  const repo = join(dir, "repo"), home = join(dir, "home"), log = join(dir, "log"), bb = join(dir, "bin", "bb");
  spawnSync("mkdir", ["-p", join(repo, "pkg"), join(dir, "bin"), home]);
  spawnSync("git", ["init", "-q", repo]); await writeFile(join(repo, "pkg", "a.txt"), "tracked");
  spawnSync("git", ["-C", repo, "add", "."]); spawnSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init"]);
  await writeFile(join(dir, "terminal-helper.py"), REMOTE_PTY);
  await writeFile(bb, `#!/bin/sh
printf '%s\n' "$*" >> "$LOG"
case "$1 $2" in
  "slots acquire") echo "${acquireOut}" ;;
  "slots run") ${register} ;;
  "file write") for a; do p=$a; done; mkdir -p "$(dirname "$p")"; cat > "$p" ;;
  "file read") for a; do p=$a; done; cat "$p" ;;
  "file remove") for a; do p=$a; done; rm -rf "$p" ;;
  "terminal run") case "$*" in *slots-home*) printf '%s\\n' "\${FAKE_HOME:-/home/example}"; exit 0 ;; esac; shift 2; while [ "$1" != -- ]; do [ "$1" = --id ] && id=$2; shift; done; shift
    ${TRACK_COMMAND}if [ -n "$USE_PTY" ]; then HOME="$FAKE_HOME" python3 "$PTY_HELPER" "$@"; else HOME="$FAKE_HOME" "$@"; fi; rc=$?; echo "Terminal $id exited with code $rc."; exit "$rc" ;;
esac
`); await chmod(bb, 0o755);
  const run = (command: string, extra: NodeJS.ProcessEnv = {}, options: string[] = [], raw = false) => runSh([join(import.meta.dirname, "slots-run.sh"), "--spill", ...options, "--est", "1m", "--job", "t", "--", ...(raw ? [command] : ["sh", "-c", command])], {
    cwd: join(repo, "pkg"), encoding: "utf8", timeout: 20000,
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, LOG: log, FAKE_HOME: home, PTY_HELPER: join(dir, "terminal-helper.py"), SLOTS_RUN_UPLOAD_DIR: dir, SLOTS_RUN_TEST_STEP: "0.01", ...extra, HOME: home } });
  return { run, home, repo, dir, log: () => readFile(log, "utf8") };
}
it("remote runner git diff uses pager defaults on a controlling pty", async () => {
  expect(spawnSync("python3", ["--version"]).status, "python3 is required for the pty test").toBe(0);
  const w = await remoteWorld('echo "none off"');
  await writeFile(join(w.repo, "pkg", "a.txt"), "changed\n");
  const pager = join(w.dir, "pager");
  await writeFile(pager, `#!/bin/sh\necho invoked > '${join(w.dir, "pager-invoked")}'\nstty tostop </dev/tty\nkill -STOP $$\ncat\n`); await chmod(pager, 0o755);
  const env: NodeJS.ProcessEnv = { TERM: "xterm", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_PAGER: undefined, PAGER: undefined };
  const command = `git -c color.ui=never -c core.pager='${pager}' diff`;
  const baseline = await w.run(command, env, ["--git"]);
  const result = await w.run(command, { ...env, USE_PTY: "1" }, ["--git"]);
  expect(baseline.status, baseline.stderr).toBe(0);
  expect(result.status, result.stderr + result.stdout).toBe(baseline.status);
  expect(result.stdout.replace(/\r\n/g, "\n")).toBe(baseline.stdout);
  expect(result.stdout).toContain("+changed");
  const regression = await w.run(command, { ...env, USE_PTY: "1", GIT_PAGER: pager, PAGER: pager }, ["--git"]);
  expect(await readFile(join(w.dir, "pager-invoked"), "utf8")).toBe("invoked\n");
  expect(regression.status).not.toBe(0);
  expect(regression.stderr + regression.stdout).toContain("remote pty timed out");
});
it("registers a remote run for its lease's machine and starts the command as the leader of its own group with a proof on that machine", async () => {
  const w = await remoteWorld(`echo "${REG_ID} host_example"`);
  const result = await w.run('echo $$; ps -o pgid= -p $$; exit 7');
  const [pid, pgid] = result.stdout.trim().split(/\s+/);
  expect(result.status).toBe(7); expect(pgid).toBe(pid);
  const log = await w.log();
  expect(log).toContain("slots run register --use use-1 --host host_example"); expect(log).not.toContain("slots run bind"); expect(log).toMatch(/slots acquire .*--place auto/);
  expect(result.stderr).toContain("running on");
  const proof = JSON.parse(await readFile(join(w.home, ".bb-slots", "runs", `${REG_ID}.json`), "utf8"));
  expect(proof).toMatchObject({ regId: REG_ID, uid: process.getuid!(), leaderPid: Number(pid), pgid: Number(pid) });
  expect(proof.launcherPid).toBeGreaterThan(1); expect(proof.launcherPid).not.toBe(Number(pid));
  expect(JSON.stringify(proof)).not.toMatch(/argv|cwd|env/);
});
it.each([
  ["an unsupported Slots (no such command)", "exit 64"], ["a refused registration", 'echo "none host-mismatch"'], ["an unavailable Slots", "exit 1"], ["garbage output", 'echo "reg-short x"'], ["an empty answer", ":"],
])("remote registration failing with %s falls through to the normal remote run without a proof", async (_name, register) => {
  const w = await remoteWorld(register);
  const result = await w.run("echo $$; ps -o pgid= -p $$; exit 7");
  const [pid, pgid] = result.stdout.trim().split(/\s+/);
  expect(result.status).toBe(7); expect(pgid).toBe(pid); // the runner's own setpgrp, as before
  expect(result.stderr).toContain("running on");
  expect((await w.log()).match(/slots done use-1/g)).toHaveLength(1);
  await expect(readdir(join(w.home, ".bb-slots", "runs"))).rejects.toThrow();
});
it("a remote command's exit status is the same with and without a registration", async () => {
  const registered = await remoteWorld(`echo "${REG_ID} host_example"`), plain = await remoteWorld('echo "none off"');
  for (const [command, expected] of [["kill -TERM $$", 143], ["kill -INT $$", 130], ["exit 0", 0], ["exit 69", 69]] as const) {
    expect((await registered.run(command)).status, command).toBe(expected);
    expect((await plain.run(command)).status, command).toBe(expected);
  }
});
it.each([`echo "${REG_ID} host_example"`, 'echo "none off"'])("remote runner passes pager defaults for registration %s", async register => {
  const w = await remoteWorld(register);
  const result = await w.run('printf "%s %s\\n" "$GIT_PAGER" "$PAGER"');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(`${process.env.GIT_PAGER ?? "cat"} ${process.env.PAGER ?? "cat"}\n`);
});
it("never registers a run kept on this machine as remote, and registers a local retry for its own use", async () => {
  const w = await remoteWorld(`echo "${REG_ID} host_example"`);
  // A setup failure retries locally under a new local use; the registration is asked again for that use, without a host.
  await writeFile(join(w.home, "..", "bin", "bb"), `#!/bin/sh
printf '%s\\n' "$*" >> "$LOG"
case "$1 $2" in
  "slots acquire") case "$*" in *"--place local"*) echo "use use-3 lease lease-4 renew 30 local-host host_local" ;; *) echo "use use-1 lease lease-2 renew 30 host host_example" ;; esac ;;
  "slots run") echo "${REG_ID} host_local" ;;
  "file write") cat >/dev/null ;;
  "terminal run") case "$*" in *slots-home*) printf '%s\\n' "\${FAKE_HOME:-/home/example}"; exit 0 ;; esac; shift 2; while [ "$1" != -- ]; do [ "$1" = --id ] && id=$2; shift; done; shift; echo "slots-run setup-failed ${NONCE_ARG}"; echo "Terminal $id exited with code 69."; exit 69 ;;
esac
`);
  const result = await w.run("echo retried");
  expect(result.status).toBe(0); expect(result.stdout).toContain("retried");
  const registers = (await w.log()).split("\n").filter(l => l.startsWith("slots run register"));
  expect(registers).toEqual(["slots run register --use use-1 --host host_example", "slots run register --use use-3"]);
});
it("pins this Mac for a local-model use because the command runs here", async () => {
  const acquire = 'case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac';
  expect((await run(acquire, 'true', '', ['--pool', 'local-model'])).log).toContain('slots acquire --pool local-model --job test --est 1m --wrapper-version @SLOTS_WRAPPER_VERSION@ --device local');
  expect((await run(acquire, 'true')).log).not.toContain('--device');
});
it("passes the printed version for service and never retries a refused acquire", async () => {
  const bb = 'case $2 in acquire) echo "Wrapper is older than installed Slots; print a fresh copy with bb slots wrapper" >&2; exit 1 ;; esac';
  const { result, log } = await run(bb, "echo should-not-run", "", ["--pool", "service"]);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("bb slots wrapper");
  expect(log).toContain("--pool service --job test --est 1m --wrapper-version @SLOTS_WRAPPER_VERSION@");
  expect(log.match(/slots acquire/g)).toHaveLength(1);
  expect(log).not.toContain("slots done");
});

it("does not run commands on timeout or malformed acquire output", async () => {
  const timeout = await run('exit 75', 'echo ran'); expect(timeout.result.status).toBe(75); expect(timeout.result.stdout).toBe('');
  const malformed = await run('echo "use use-x lease lease-1 renew 30"', 'echo ran'); expect(malformed.result.status).toBe(70); expect(malformed.log).not.toContain('slots done');
});
it.each([
  ["echo 'Slots reloaded; retry the same command'; exit 75", 75, "Slots reloaded; retry the same command\n"],
  ["echo 'host not found'; exit 1", 1, "host not found\n"],
  ["echo 'plugin not running' >&2; exit 1", 1, "plugin not running\n"],
])("preserves acquire failures and reports the diagnostic once (%s)", async (body, status, stderr) => {
  const { result, log } = await run(body, "echo ran");
  expect(result).toMatchObject({ status, stdout: "", stderr });
  expect(log).not.toContain("slots done");
});
it("passes placement and tool requirements to acquire", async () => {
  const bb = 'case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac';
  expect((await run(bb, 'true')).log).toContain('--place project');
  expect((await run(bb, 'true', '', ['--anywhere', '--needs', 'go,docker'])).log).toContain('--place auto --needs go,docker');
  expect((await run(bb, 'true', '', ['--spill', 'auto'])).log).toContain('--place auto');
  expect((await run(bb, 'true', '', ['--local'])).log).toContain('--place local --local');
  expect((await run(bb, 'true', '', ['--local', '--git'])).result.stderr).toContain('slots-run: placement=local');
});
it("bounds a hung done and ignores its failure", async () => {
  const hung = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; done) exec sleep 20 ;; esac', 'exit 9');
  expect(hung.result.status).toBe(9); expect(hung.log).toContain('slots done use-1');
  const failed = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; done) exit 1 ;; esac', 'exit 4');
  expect(failed.result.status).toBe(4);
});
it("renews during a command and stops on a forbidden heartbeat", async () => {
  const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; heartbeat) exit 2 ;; esac', waitLog(1, "sleep 0.1"));
  expect(r.result.status).toBe(0); expect(r.log.match(/slots heartbeat/g)).toHaveLength(1); expect(r.log.match(/slots done/g)).toHaveLength(1);
});
it("retries failed heartbeats and kills a hung heartbeat before done", async () => {
  const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; heartbeat) exit 1 ;; esac', waitLog(2));
  expect((r.log.match(/slots heartbeat/g) ?? []).length).toBeGreaterThan(1);
  const hung = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; heartbeat) exec sleep 20 ;; esac', 'sleep 0.06');
  expect(hung.result.status).toBe(0); expect(hung.log).toContain('slots done use-1');
});

it.each([[false, "SIGTERM"], [true, "SIGTERM"], [false, "SIGINT"], [true, "SIGINT"]] as const)("keeps renewing until a signaled command exits (group=%s, signal=%s)", async (group, signal) => {
  const dir = await mkdtemp(join(tmpdir(), "slots-signal-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log"), ready = join(dir, "ready"), go = join(dir, "go");
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; esac\n`); await chmod(bb, 0o755);
  const child = launch(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", 'trap "" TERM INT; : > "$READY"; i=0; until [ -e "$GO" ] || [ $i -ge 1000 ]; do i=$((i + 1)); sleep 0.01; done; exit 7'], {
    cwd: import.meta.dirname, detached: true, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, READY: ready, GO: go, SLOTS_RUN_TEST_STEP: "0.02" }, stdio: "ignore",
  });
  const exited = new Promise<number | null>((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
  for (let i = 0; i < 1000; i++) { try { await readFile(ready); break; } catch { await sleep(10); } }
  const beats = async () => ((await readFile(log, "utf8").catch(() => "")).match(/slots heartbeat/g) ?? []).length;
  const before = await beats();
  process.kill(group ? -child.pid! : child.pid!, signal);
  // A heartbeat after the signal proves renewing goes on; the command exits only when the test says so.
  for (let i = 0; i < 500 && await beats() <= before; i++) await sleep(10);
  const during = await readFile(log, "utf8"); expect(during.match(/slots heartbeat/g)?.length ?? 0).toBeGreaterThan(before); expect(during).not.toContain("slots done");
  await writeFile(go, "");
  const code = await exited;
  expect(code).toBe(7); expect((await readFile(log, "utf8")).match(/slots done/g)).toHaveLength(1);
});
it("preserves a signal exit status", async () => {
  const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', 'kill -TERM $$');
  expect(r.result.status).toBe(143); expect(r.log).toContain('slots done use-1');
});
it("falls back to pid liveness when ps is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-no-ps-")); dirs.push(dir);
  const log = join(dir, "log");
  await writeFile(join(dir, "bb"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LOG"\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; esac\n');
  await chmod(join(dir, "bb"), 0o755); await writeFile(join(dir, "ps"), '#!/bin/sh\nexit 1\n'); await chmod(join(dir, "ps"), 0o755);
  const result = await runSh(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sleep", "0.1"], { cwd: import.meta.dirname, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, SLOTS_RUN_TEST_STEP: "0.01" }, timeout: 5000 });
  expect(result.status).toBe(0); expect(await readFile(log, "utf8")).toContain("slots heartbeat");
});
it("stops renewing after the wrapper is killed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-killed-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log");
  await writeFile(bb, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LOG"\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; esac\n'); await chmod(bb, 0o755);
  const child = launch(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sleep", "0.6"], { cwd: import.meta.dirname, detached: true, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, SLOTS_RUN_TEST_STEP: "0.02" }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) { try { if ((await readFile(log, "utf8")).includes("heartbeat")) break; } catch {} await sleep(10); }
  const exited = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGKILL"); await exited;
  await sleep(150); const before = await readFile(log, "utf8"); await sleep(150);
  expect(await readFile(log, "utf8")).toBe(before); expect(before).not.toContain("slots done");
  try { process.kill(-child.pid!, "SIGKILL"); } catch {}
});
it("kills a heartbeat that ignores TERM after the polling deadline", async () => {
  const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; heartbeat) trap "" TERM; echo "heartbeat-pid $$" >> "$LOG"; exec sleep 20 ;; esac', 'sleep 0.5');
  expect(r.result.status).toBe(0);
  const pids = [...r.log.matchAll(/heartbeat-pid (\d+)/g)].map(match => Number(match[1]));
  expect(pids.length).toBeGreaterThan(0);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
});
it.each([true, false])("cleans up around heartbeat %s", async hung => {
  const action = hung ? 'exec sleep 20' : 'exit 0';
  const r = await run(`case $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; heartbeat) echo "helper $$" >> "$LOG"; ${action} ;; esac`, 'i=0; until grep -q helper "$LOG" || [ $i -ge 1000 ]; do i=$((i + 1)); sleep 0.01; done');
  expect(r.result.status).toBe(0); expect(r.log.match(/slots done/g)).toHaveLength(1);
  for (const match of r.log.matchAll(/helper (\d+)/g)) expect(() => process.kill(Number(match[1]), 0)).toThrow();
});


it("creates and removes its run directory inside TMPDIR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-tmp-")); dirs.push(dir);
  const bb = join(dir, "bb"), marker = join(dir, "marker");
  await writeFile(bb, '#!/bin/sh\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac\n');
  await chmod(bb, 0o755);
  const result = await runSh(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", 'find "$SLOTS_TEST_SCRATCH" -maxdepth 1 -type d -name "slots-run.*" > "$MARKER"'], {
    cwd: import.meta.dirname, encoding: "utf8", env: { ...process.env, TMPDIR: dir, SLOTS_TEST_SCRATCH: dir, PATH: `${dir}:${process.env.PATH}`, MARKER: marker, SLOTS_RUN_TEST_STEP: "0.01" }, timeout: 5000,
  });
  expect(result.status).toBe(0);
  const runDir = (await readFile(marker, "utf8")).trim();
  expect(runDir.startsWith(`${dir}/slots-run.`)).toBe(true);
  expect((await readdir(dir)).filter(name => name.startsWith("slots-run."))).toEqual([]);
});

it("runs a spilled lease on the other machine against the current worktree and passes its exit code back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-spill-")); dirs.push(dir);
  const repo = join(dir, "repo"), home = join(dir, "home"), log = join(dir, "log"), bb = join(dir, "bin", "bb");
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  spawnSync("mkdir", ["-p", join(repo, "pkg"), join(dir, "bin"), home]);
  spawnSync("git", ["init", "-q", repo]);
  await writeFile(join(repo, ".gitignore"), "secret.env\n"); await writeFile(join(repo, "secret.env"), "x");
  await writeFile(join(repo, "pkg", "a.txt"), "tracked"); await writeFile(join(repo, "gone.txt"), "old");
  git("add", "."); git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
  await rm(join(repo, "gone.txt")); await writeFile(join(repo, "pkg", "new.txt"), "untracked");
  // Fake bb: file write stores the upload; terminal run executes the runner locally with a separate HOME.
  await writeFile(bb, `#!/bin/sh
printf '%s\\n' "$*" >> "$LOG"
case "$1 $2" in
  "slots acquire") echo "use use-1 lease lease-2 renew 30 host host_example" ;;
  "file write") for a; do p=$a; done; mkdir -p "$(dirname "$p")"; cat > "$p" ;;
  "terminal run") case "$*" in *slots-home*) printf '%s\\n' "\${FAKE_HOME:-/home/example}"; exit 0 ;; esac; shift 2; while [ "$1" != -- ]; do [ "$1" = --id ] && id=$2; shift; done; shift
    ${TRACK_COMMAND}HOME="$FAKE_HOME" "$@"; rc=$?; echo "Terminal $id exited with code $rc."; exit "$rc" ;;
esac
`); await chmod(bb, 0o755);
  const run = (command: string) => runSh([join(import.meta.dirname, "slots-run.sh"), "--spill", "--est", "1m", "--job", "t", "--", "sh", "-c", command], {
    cwd: join(repo, "pkg"), encoding: "utf8", timeout: 10000,
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, LOG: log, FAKE_HOME: home, SLOTS_RUN_UPLOAD_DIR: dir, SLOTS_RUN_TEST_STEP: "0.01" } });
  const first = await run('pwd; ls -a ..; cat a.txt new.txt; [ -t 0 ] || echo no-tty; exit 7');
  expect(first.status).toBe(7);
  expect(first.stdout).toContain("tracked"); expect(first.stdout).toContain("untracked"); expect(first.stdout).toContain("no-tty");
  expect(first.stdout).toMatch(/\.bb-slots\/work\/[0-9a-f]{16}\/pkg/);
  expect(first.stdout).not.toContain("gone.txt"); expect(first.stdout).not.toContain("secret.env");
  expect(first.stdout).not.toContain("exited with code");
  expect((await readFile(log, "utf8")).match(/slots acquire .*--place auto/)).toBeTruthy();
  expect((await readdir(dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]); // the transfer folder is removed
  // An unchanged worktree is not unpacked again; a changed one is, and drops a deleted file.
  const [mirror] = await readdir(join(home, ".bb-slots", "work")).then(names => names.filter(n => !n.includes(".")));
  await writeFile(join(home, ".bb-slots", "work", mirror, "pkg", "a.txt"), "edited in mirror");
  expect((await run("cat a.txt")).stdout).toContain("edited in mirror");
  await rm(join(repo, "pkg", "new.txt"));
  const third = await run("ls; cat a.txt");
  expect(third.status).toBe(0); expect(third.stdout).toContain("tracked"); expect(third.stdout).not.toContain("new.txt");
  // A command exit of 69 is not proof of setup failure.
  expect((await run("exit 69")).status).toBe(69);
  // The nonce marker immediately before the terminal trailer proves setup failed.
  await writeFile(bb, `#!/bin/sh
case "$1 $2" in
  "slots acquire") case "$*" in *"--place local"*) echo "use use-3 lease lease-4 renew 30 local-host host_local" ;; *) echo "use use-1 lease lease-2 renew 30 host host_example" ;; esac ;;
  "file write") cat >/dev/null ;;
  "terminal run") case "$*" in *slots-home*) printf '%s\\n' "\${FAKE_HOME:-/home/example}"; exit 0 ;; esac; shift 2; while [ "$1" != -- ]; do [ "$1" = --id ] && id=$2; shift; done; shift
    echo "slots-run setup-failed ${NONCE_ARG}"; echo "Terminal $id exited with code 69."; exit 69 ;;
esac
`);
  const setupFailed = await run("echo retried");
  expect(setupFailed.status).toBe(0); expect(setupFailed.stdout).toContain("retried");
  expect(setupFailed.stderr).toContain("retrying locally");
  // A failed copy proves that the command did not start and is retried here.

  await writeFile(bb, `#!/bin/sh\ncase "$1 $2" in "slots acquire") case "$*" in *"--place local"*) echo "use use-3 lease lease-4 renew 30 local-host host_local" ;; *) echo "use use-1 lease lease-2 renew 30 host host_example" ;; esac ;; "file write") cat >/dev/null; echo "Error: HTTP 404: Host not found" >&2; exit 1 ;; esac\n`);
  const offline = await run("true");
  expect(offline.status).toBe(0); expect(offline.stderr).toContain("could not copy the worktree to host_example");
}, 30000);

it("queues locally outside a git worktree and never starts a remote copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-no-git-")); dirs.push(dir);
  const log = join(dir, "log"), bb = join(dir, "bb");
  await writeFile(bb, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LOG"\ncase $2 in acquire) exit 75 ;; esac\nexit 1\n');
  await chmod(bb, 0o755);
  const result = await runSh([join(import.meta.dirname, "slots-run.sh"), "--anywhere", "--est", "1m", "--job", "test", "--", "true"], {
    cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log }, timeout: 5000,
  });
  expect(result.status).toBe(75);
  const calls = await readFile(log, "utf8");
  expect(calls).toContain("--place local");
  expect(calls).not.toMatch(/file write|terminal run/);
});

it.each([
  ['glued failure', 'printf "spinTerminal $id exited with code 1.\\n"; exit 1', '', 1, 'spin'],
  ['glued success', 'printf "spinTerminal $id exited with code 0.\\n"; exit 0', '', 0, 'spin'],
  ['success without status line', 'printf "done-no-newline"; exit 0', 'show) exit 1 ;;', 0, 'done-no-newline'],
  ['glued timeout', 'printf "spinTerminal $id is still running\\n"; exit 124', '', 124, 'spin'],
  ['known exit', 'exit 1', 'show) echo \'{"status":"exited","exitCode":3}\' ;; output) echo "scrollTerminal $3 exited with code 3." ;;', 3, 'scroll'],
  ['closed exit', 'exit 1', 'show) echo \'{"status":"closed","exitCode":3}\' ;; output) echo scroll ;;', 3, 'scroll'],
  ['missing scrollback', 'exit 1', 'show) echo \'{"status":"exited","exitCode":3}\' ;; output) exit 1 ;;', 3, 'no longer available'],
  ['running', 'exit 1', 'show) echo \'{"status":"running"}\' ;; wait) printf "spinTerminal $3 exited with code 3.\\n"; exit 3 ;;', 3, 'spin'],
  ['running then success', 'exit 1', 'show) echo \'{"status":"running"}\' ;; wait) printf "waited-ok"; exit 0 ;;', 0, 'waited-ok'],
  ['running, wait without status, then known exit', 'exit 1', 'show) if [ -e "$LOG.w" ]; then echo \'{"status":"exited","exitCode":4}\'; else echo \'{"status":"running"}\'; fi ;; wait) touch "$LOG.w"; printf "partial"; exit 1 ;; output) echo scroll ;;', 4, 'scroll'],
  ['wait keeps failing', 'exit 1', 'show) echo \'{"status":"running"}\' ;; wait) exit 1 ;;', 69, 'lost its machine'],
  ['not found', 'exit 1', 'show) echo \'{"error":"not found"}\' ;;', 69, 'lost its machine'],
  ['no code', 'exit 1', 'show) echo \'{"status":"closed"}\' ;;', 69, 'lost its machine'],
  ['show fails', 'exit 1', 'show) exit 1 ;;', 69, 'lost its machine'],
])('handles remote terminal %s', async (_label, action, extra, expected, output) => {
  const bb = `case "$1 $2" in
    "slots acquire") echo "use use-1 lease lease-2 renew 30 host host_example" ;;
    "file write") cat >/dev/null ;;
    "terminal run") case "$*" in *slots-home*) printf '%s\\n' "\${FAKE_HOME:-/home/example}"; exit 0 ;; esac; shift 2; while [ "$1" != -- ]; do [ "$1" = --id ] && id=$2; shift; done; ${action} ;;
    "terminal "*) case $2 in ${extra} esac ;;
  esac`;
  const { result, log } = await run(bb, 'echo replay', '', ['--anywhere']);
  expect(result.status).toBe(expected);
  expect(result.stdout + result.stderr).toContain(output);
  expect(result.stdout).not.toContain('Terminal term_');
  expect(log.match(/terminal run [^\n]*--timeout 12h/g)).toHaveLength(1);
  expect(log).not.toContain('--place local');
});

// --- Files written by a remote run come back (the fake bb runs the real runner on this machine with a separate HOME) ---
const FAKE_BB = `#!/bin/sh
printf '%s\\n' "$*" >> "$LOG"
for a; do last=$a; done
case "$1 $2" in
  "slots acquire")
    if [ -n "$ACQUIRE_READY" ]; then
      if [ -z "$ACQUIRE_LEAF" ]; then
        ACQUIRE_LEAF=1 sh "$0" "$@"; exit $?
      fi
      cancel_acquire() {
        rm -f "$ACQUIRE_READY"
        : > "$ACQUIRE_CANCELLED"
        if [ -n "$ACQUIRE_RACE_GRANT" ]; then printf '%s\\n' "$ACQUIRE_RACE_GRANT"; exit 0; fi
        exit 143
      }
      trap cancel_acquire TERM
      : > "$ACQUIRE_READY"
      i=0; while [ $i -lt 1500 ]; do i=$((i + 1)); sleep 0.02; done
    fi
    if [ -n "$CHANGE_INPUT" ] && [ ! -e "$LOG.input-changed" ]; then echo changed >> "$CHANGE_INPUT"; : > "$LOG.input-changed"; fi
    if [ -n "$TARGET_GRANT" ]; then
      if [ -n "$CHANGE_INCLUDED" ]; then echo changed > "$REPO/$CHANGE_INCLUDED"; fi
      printf '%s\\n' "$TARGET_GRANT"; exit 0
    fi
    if [ -n "$CHANGE_INCLUDED" ]; then echo changed > "$REPO/$CHANGE_INCLUDED"; fi
    case " $* " in
      *" --why outside-path "*) echo "Ignored --local" >&2; echo "use use-1 lease lease-2 renew 30 local-host host_local" ;;
      *" --local-reason unknown "*|*" --local-reason local-dependency "*) echo "Ignored --local" >&2; echo "use use-1 lease lease-2 renew 30 host host_example" ;;
      *" --place local "*)
        if [ -n "$CLOCK_CONFIG" ]; then echo "use use-3 lease lease-4 renew 30 local-host host_local"
        else echo "use use-1 lease lease-2 renew 30 local-host host_local"; fi ;;
      *) echo "use \${ACQUIRE_USE:-use-1} lease lease-2 renew 30 host host_example" ;;
    esac ;;
  "slots done")
    case " $* " in *" --setup-error "*) [ -z "$DONE_ERROR_FAIL" ] || exit 2 ;; esac
    case " $* " in *" --setup-step "*)
      [ -z "$DONE_STEP_FAIL" ] || exit 2
      [ -z "$DONE_STEP_HANG" ] || exec sleep 20 ;;
    esac ;;
  "slots heartbeat")
    if [ -n "$GRANT_TRACE" ]; then
      if grep -q '^slots-run: grant use use-11 lease lease-12 host host_example$' "$GRANT_TRACE"; then
        echo "target-order heartbeat-after-grant" >> "$LOG"
        : > "$GRANT_TRACE.heartbeat"
      else
        echo "target-order heartbeat-before-grant" >> "$LOG"; exit 99
      fi
    fi ;;
  "slots config") case "$*" in *" show --json"*) printf '%s\\n' "$INPUT_CONFIG" ;; *dockerClockResync*) printf '%s\\n' "$RESYNC_CONFIG" ;; *diskFreeMinGb*) printf '%s\\n' "$DISK_CONFIG" ;; *) printf '%s\\n' "$CLOCK_CONFIG" ;; esac ;;
  "slots clock")
    case $3 in
      begin) n=$(cat "$LOG.begins" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$LOG.begins"
        if [ "$n" -ge 2 ] && [ -n "$CLOCK_BEGIN2" ]; then printf '%s\\n' "$CLOCK_BEGIN2"
        elif [ -n "$CLOCK_BEGIN" ]; then printf '%s\\n' "$CLOCK_BEGIN"
        else echo '{"ok":true,"data":{"kind":"held","token":"abcdefghijklmnopqrstuvwx","canStep":true}}'; fi ;;
      step) if [ -n "$CLOCK_STEP" ]; then printf '%s\\n' "$CLOCK_STEP"; else echo '{"ok":true,"data":{"kind":"stepping"}}'; fi ;;
      end) [ -z "$CLOCK_END_FAIL" ] || exit 1; echo '{"ok":true,"data":null}' ;;
      *) echo '{"ok":true,"data":null}' ;;
    esac ;;
  "file write")
    if [ -n "$GRANT_TRACE" ]; then grep -q '^slots-run: grant use use-11 lease lease-12 host host_example$' "$GRANT_TRACE" || exit 99; fi
    case "$last" in */ready) [ -z "$NO_READY" ] || { cat >/dev/null; exit 0; } ;; esac
    mkdir -p "$(dirname "$last")"; cat > "$last" || exit
    if [ -n "$WRITE_CAP" ] && [ "$(wc -c < "$last")" -gt "$WRITE_CAP" ]; then echo "HTTP 413" >&2; exit 1; fi
    if [ -n "$TERM_AFTER_WRITE" ]; then kill -TERM $PPID; fi
    [ -z "$STALE_UPLOAD" ] || touch -t 202001010000 "$last"
    case "$last" in */input.b64) [ -z "$STALE_INPUT" ] || touch -t 202001010000 "$last" ;; esac
    case "$last" in */ready) [ -z "$CLOCK_AT_READY" ] || echo "$CLOCK_AT_READY" > "$SLOTS_RUN_TEST_CLOCK" ;; esac
    if [ -n "$CHANGE_AT_UPLOAD" ]; then echo mine > "$REPO/$CHANGE_AT_UPLOAD"; fi
    case "$last" in
      *.part.2)
        case "$FAKE_BAD_UPLOAD_PART" in
          failed) echo "upload failed" >&2; exit 1 ;;
          http) echo "HTTP 413 \${FAKE_HTTP_TEXT:-/private/path token=synthetic}" >&2; exit 1 ;;
          raw) echo "$FAKE_HTTP_TEXT" >&2; exit 1 ;;
          missing) rm -f "$last" ;;
        esac ;;
    esac ;;
  "file read")
    if [ -n "$RETURN_READY" ]; then
      case $last in */ret.meta) : > "$RETURN_READY"; ${boundedWait("$RETURN_RESUME", { predicate: "-e" })} ;; esac
    fi
    [ -z "$READ_FAIL" ] || case $last in */ret.[0-9]*) exit 1 ;; esac
    cat "$last"; rc=$?; case $last in $CLOCK_READ_GLOB) [ -z "$CLOCK_READ_GLOB" ] || echo "$CLOCK_AFTER_READ" > "$SLOTS_RUN_TEST_CLOCK" ;; esac; exit $rc ;;
  "file remove") if [ -n "$REMOVE_FAIL" ]; then case $last in *.unreturned.*) exit 1 ;; esac; fi; rm -rf "$last" ;;
  "terminal show") if [ -n "$TARGET_SCROLL$FAKE_RECOVER" ]; then printf '{"exitCode":69}'; fi ;;
  "terminal output")
    # LIVE_OUTPUT: the scrollback of a running terminal; "locked" answers only once the runner holds its mirror, "never" not at all.
    if [ "$LIVE_OUTPUT" = never ]; then :
    elif [ -n "$LIVE_OUTPUT" ]; then
      if [ "$LIVE_OUTPUT" != locked ] || grep -q '^slots-run mirror-locked ' "$LOG.live.$3" 2>/dev/null; then
        printf '{"chunks":[{"seq":0,"dataBase64":"%s"}],"truncated":false}' "$(base64 < "$LOG.live.$3" | tr -d '\\n')"
      fi
    elif [ -n "$TARGET_SCROLL$FAKE_RECOVER" ]; then cat "$LOG.target-scroll"; fi ;;
  "terminal run") case "$*" in *slots-home*) [ ! -e "$LOG.ran" ] || [ -n "$JUMP_AT_END" ] || echo "$AFTER_RUN_CLOCK" > "$SLOTS_RUN_TEST_CLOCK"; shift 2; while [ "$1" != -- ]; do shift; done; shift; HOME="\${FAKE_HOME:-/home/example}" "$@" ; exit 0 ;; esac; shift 2; while [ "$1" != -- ]; do
      if [ "$1" = --json ]; then
        case "$*" in
          *clock-skip*) printf '%s\\n' "$IDENT_RESULT" ;;
          *"date -u -s"*) printf '%s\\n' "$STEP_RESULT" ;;
          *"echo closed"*) n=$(cat "$LOG.closes" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$LOG.closes"
            if [ "$n" -ge 2 ] && [ -n "$CLOSE_RESULT2" ]; then printf '%s\\n' "$CLOSE_RESULT2"; else printf '%s\\n' "$CLOSE_RESULT"; fi ;;
          *)
            if [ -n "$CLOCK_READY" ]; then : > "$CLOCK_READY"; sleep 10; fi
            n=$(cat "$LOG.probes" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$LOG.probes"
            if [ "$n" -ge 2 ] && [ -n "$CLOCK_RESULT2" ]; then printf '%s\\n' "$CLOCK_RESULT2"; else printf '%s\\n' "$CLOCK_RESULT"; fi ;;
        esac
        exit 0
      fi
      [ "$1" = --id ] && id=$2; shift
    done; shift
    # The BB Terminal boundary: an argument over 10000 characters or a command over 256 elements is refused with an HTTP 400 before anything starts.
    if [ "$#" -gt 256 ]; then echo "Error: HTTP 400: too many arguments" >&2; exit 1; fi
    shape_max=0
    for a; do len=$(printf %s "$a" | wc -c | tr -d ' '); [ "$len" -le "$shape_max" ] || shape_max=$len; done
    echo "$# $shape_max" >> "$LOG.shape"
    if [ -n "$TERMINAL_REFUSE" ]; then echo "Error: HTTP 400: refused" >&2; exit 1; fi
    if [ "$shape_max" -gt 10000 ]; then echo "Error: HTTP 400: argument is longer than 10000 characters" >&2; exit 1; fi
    if [ -n "$TAMPER" ]; then
      n=$#; i=0
      for a; do i=$((i + 1)); if [ "$i" -eq 9 ]; then if [ "$TAMPER" = short ]; then a=\${a%?}; else a=X$a; fi; fi; set -- "$@" "$a"; done
      shift "$n"
    fi
    if [ -n "$TARGET_SCROLL" ]; then printf 'slots-run setup-failed %s%s\\n' "${NONCE_ARG}" "\${TARGET_SCROLL_STEP:+ $TARGET_SCROLL_STEP}" > "$LOG.target-scroll"; exit 69; fi
    if [ -n "$TARGET_DIRECT" ]; then printf 'slots-run setup-failed %s%s\\nTerminal %s exited with code 69.\\n' "${NONCE_ARG}" "\${TARGET_SCROLL_STEP:+ $TARGET_SCROLL_STEP}" "$id"; exit 69; fi
    if [ -n "$FORGE" ]; then
      r=$FAKE_HOME/.bb-slots/returns/${ATTEMPT_ARG}/ret; mkdir -p "$(dirname "$r")"; n=${NONCE_ARG}; [ "$FORGE_META" != nonce ] || n=wrong
      if [ "$FORGE_META" != none ]; then
        [ "$FORGE" = - ] || cp "$FORGE" "$r.1"
        d=0; dc=0; db=0; [ -z "$FORGE_DEL" ] || { cp "$FORGE_DEL" "$r.del"; d=1; db=$(base64 -d < "$FORGE_DEL" | wc -c | tr -d ' '); dc=$(base64 -d < "$FORGE_DEL" | tr -cd '\\0' | wc -c | tr -d ' '); }
        cnt=0; byt=0; if [ "$FORGE" != - ]; then cb=$(node "$(dirname "$0")/tarcount.cjs" "$FORGE"); cnt=\${cb% *}; byt=\${cb#* }; fi
        printf 'nonce=%s\\nstatus=%s\\ncount=%s\\nbytes=%s\\nparts=1\\ndel=%s\\ndelcount=%s\\ndelbytes=%s\\n' "$n" "\${FORGE_STATUS:-packed}" "\${FORGE_COUNT:-$cnt}" "\${FORGE_BYTES:-$((byt + db))}" "$d" "\${FORGE_DELCOUNT:-$dc}" "\${FORGE_DELBYTES:-$db}" > "$r.meta"
      fi
      exit 0
    fi
    if [ -n "$FAKE_HIDE_UNTRACKED" ]; then
      export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=status.showUntrackedFiles GIT_CONFIG_VALUE_0=no
    fi
    if [ -n "$TAR_PROBE" ]; then if ls "$TMPDIR"/slots-run.*/upload.tar >/dev/null 2>&1; then echo left; else echo gone; fi > "$LOG.tar"; fi
    if [ -n "$LEGACY_UPLOAD" ]; then
      legacy_upload=${UPLOAD_ARG}; cp "$legacy_upload.part.1" "$legacy_upload" || exit 1
      legacy_index=$((16 + $5 + $6)); legacy_n=$#; legacy_i=0
      for a; do legacy_i=$((legacy_i + 1)); [ "$legacy_i" -ne "$legacy_index" ] || a=0; set -- "$@" "$a"; done
      shift "$legacy_n"
    fi
    if [ -n "$PRE_MARK_DIR" ]; then mkdir -p "$FAKE_HOME/.bb-slots/work/${KEY_ARG}.unreturned.${NONCE_ARG}"; fi
    if [ -n "$TRACE_RUNNER" ]; then
      HOME="$FAKE_HOME" "$@" >"$LOG.runner" 2>&1; rc=$?
      cat "$LOG.runner"; echo "Terminal $id exited with code $rc."; exit "$rc"
    fi
    if [ -n "$FAKE_RECOVER" ]; then
      HOME="$FAKE_HOME" "$@" >"$LOG.target-scroll" 2>&1
      exit 69
    fi
    [ -z "$CLOCK_AT_RUN" ] || echo "$CLOCK_AT_RUN" > "$SLOTS_RUN_TEST_CLOCK"
    if [ -n "$LIVE_OUTPUT" ]; then
      ${TRACK_COMMAND}HOME="$FAKE_HOME" "$@" >"$LOG.live.$id" 2>&1; rc=$?; cat "$LOG.live.$id"; echo "Terminal $id exited with code $rc."; exit "$rc"
    fi
    ${TRACK_COMMAND}HOME="$FAKE_HOME" "$@"; rc=$?; [ -z "$AFTER_RUN_CLOCK" ] || { : > "$LOG.ran"; [ -z "$JUMP_AT_END" ] || echo "$AFTER_RUN_CLOCK" > "$SLOTS_RUN_TEST_CLOCK"; }; echo "Terminal $id exited with code $rc."; exit "$rc" ;;
esac
`;
async function world(setup: Record<string, string> = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-return-"))); dirs.push(dir);
  const repo = join(dir, "repo"), home = join(dir, "home"), bin = join(dir, "bin");
  // The home folder of the machine the wrapper runs on; "home" is that of the other machine.
  const local = join(dir, "local-home"); await mkdir(local);
  await mkdir(join(repo, "pkg"), { recursive: true }); await mkdir(join(repo, "out"), { recursive: true }); await mkdir(home); await mkdir(bin);
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git("init", "-q");
  await writeFile(join(repo, ".gitignore"), "out/\n"); await writeFile(join(repo, "pkg", "a.txt"), "tracked"); await writeFile(join(repo, "edit.txt"), "orig");
  git("add", ".gitignore", "pkg", "edit.txt"); git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
  await writeFile(join(repo, "out", "report.txt"), "old-ignored");
  for (const [name, text] of Object.entries(setup)) { await mkdir(join(repo, name, ".."), { recursive: true }); await writeFile(join(repo, name), text); }
  await writeFile(join(bin, "bb"), FAKE_BB); await chmod(join(bin, "bb"), 0o755);
  // How many entries and file bytes a forged archive holds: what an honest runner announces for it.
  await writeFile(join(bin, "tarcount.cjs"), `const z=require("zlib"),fs=require("fs");const b=z.gunzipSync(Buffer.from(fs.readFileSync(process.argv[2],"latin1"),"base64"));let o=0,c=0,t=0;while(o+512<=b.length&&!b.subarray(o,o+512).every(x=>x===0)){const ty=String.fromCharCode(b[o+156]||48);const sz=parseInt(b.toString("ascii",o+124,o+136).replace(/\\0.*$/s,"").trim()||"0",8);o+=512;if(ty!=="x"){c++;if(ty==="0")t+=sz}o+=Math.ceil(sz/512)*512}console.log(c+" "+t)\n`);
  // Shims: the date of the remote machine follows its test clock; rm, rmdir and mkdir log what they were asked (TRACE_FS), as "<HOME>\t<tool>\t<arguments>".
  await writeFile(join(bin, "date"), `#!/bin/sh\nif [ "$1" = "+%s" ] && [ -n "$SLOTS_RUN_TEST_CLOCK" ]; then cat "$SLOTS_RUN_TEST_CLOCK"; exit 0; fi\nexec /bin/date "$@"\n`); await chmod(join(bin, "date"), 0o755);
  for (const tool of ["rm", "rmdir", "mkdir"]) { await writeFile(join(bin, tool), `#!/bin/sh\n[ -z "$TRACE_FS" ] || printf '%s\\t%s\\t%s\\n' "$HOME" "${tool}" "$*" >> "$TRACE_FS"\nexec /bin/${tool} "$@"\n`); await chmod(join(bin, tool), 0o755); }
  await writeFile(join(bin, "trash"), `#!/bin/sh\nmkdir -p "${dir}/trash"; for a; do echo "$a" >> "${dir}/trashed"; mv "$a" "${dir}/trash/$(echo "$a" | tr / _)"; done\n`); await chmod(join(bin, "trash"), 0o755);
  const log = join(dir, "log");
  const env = (extra: Record<string, string> = {}) => ({ ...process.env, HOME: local, PATH: `${bin}:${process.env.PATH}`, LOG: log, FAKE_HOME: home, REPO: repo, SLOTS_RUN_UPLOAD_DIR: dir,
    SLOTS_RUN_TRASH: join(bin, "trash"), SLOTS_RUN_TEST_STEP: "0.01", ...extra });
  const args = (command: string, options: string[] = []) => [join(import.meta.dirname, "slots-run.sh"), "--anywhere", ...options, "--est", "1m", "--job", "t", "--", "sh", "-c", command];
  const sh = (command: string, extra: Record<string, string> = {}) => runSh(args(command), { cwd: repo, encoding: "utf8", timeout: 60000, env: env(extra) });
  const start = (command: string, extra: Record<string, string> = {}) => launch(args(command), { cwd: repo, detached: true, env: env(extra), stdio: "ignore" });
  const key = createHash("sha1").update(repo).digest("hex").slice(0, 16);
  return { dir, repo, home, local, key, args, env, mirror: join(home, ".bb-slots", "work", key), sh, start, log: () => readFile(log, "utf8"), read: (f: string) => readFile(join(repo, f), "utf8"), bin };
}
const exists = (p: string) => stat(p).then(() => true, () => false);
/** Every file the fake machine still holds in its result folders (~/.bb-slots/returns/<attempt>/...), as "<attempt>/<name>". */
const returnFiles = async (w: { home: string }) => {
  const root = join(w.home, ".bb-slots", "returns"), out: string[] = [];
  for (const a of await readdir(root).catch(() => [] as string[])) for (const f of await readdir(join(root, a)).catch(() => [] as string[])) out.push(`${a}/${f}`);
  return out;
};
/** The return state files of remote runs on this machine, by run id. */
const returnStates = async (w: { local: string }) => {
  const root = join(w.local, ".bb-slots", "return-state");
  return Object.fromEntries(await Promise.all((await readdir(root).catch(() => [] as string[])).map(async f => [f, await readFile(join(root, f), "utf8")] as const)));
};
const unreturned = async (w: { home: string }) => (await readdir(join(w.home, ".bb-slots", "work"))).filter(f => f.includes(".unreturned."));
const waitFor = async (p: string, tries = 1000) => { for (let i = 0; i < tries; i++) { if (await exists(p)) return; await sleep(10); } throw new Error("timeout waiting for " + p); };
const exited = (c: ReturnType<typeof spawn>) => new Promise<number | null>(resolve => { if (c.exitCode !== null) resolve(c.exitCode); else c.once("exit", resolve); });

const targetGrant = (hostId = "host_example", useId = "use-11", leaseId = "lease-12", placement = "remote") =>
  JSON.stringify({ ok: true, data: { kind: "leased", useId, lease: { id: leaseId, hostId, placement }, renewSeconds: 30 } });
const targetArgs = (w: Awaited<ReturnType<typeof world>>, command: string, host = "host_example", extra: string[] = []) => {
  const [script, , ...args] = w.args(command, ["--target-host", host, ...extra]);
  return [script, ...args];
};

it.each([false, true])("cancels a targeted queued acquire on wrapper-only SIGTERM (racing grant=%s)", async racingGrant => {
  const w = await world();
  const ready = join(w.dir, "acquire-queued"), cancelled = join(w.dir, "acquire-cancelled");
  const child = launch(targetArgs(w, "exit 99"), {
    cwd: w.repo, detached: true, stdio: "ignore",
    env: w.env({ ACQUIRE_READY: ready, ACQUIRE_CANCELLED: cancelled, ACQUIRE_RACE_GRANT: racingGrant ? targetGrant() : "" }),
  });
  const result = exited(child);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await waitFor(ready);
    expect(child.kill("SIGTERM")).toBe(true);
    const timedOut = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("acquire did not cancel promptly")), 3000);
    });
    expect(await Promise.race([result, timedOut])).toBe(130);
    expect(await exists(ready)).toBe(false);
    expect(await exists(cancelled)).toBe(true);
    const log = await w.log();
    expect(log).not.toContain("terminal run");
    expect(log.match(/slots done use-11/g) ?? []).toHaveLength(racingGrant ? 1 : 0);
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL");
  }
});

it("cancels the queued acquire when SIGKILL orphans the targeted wrapper supervisor", async () => {
  const w = await world();
  const ready = join(w.dir, "acquire-queued"), cancelled = join(w.dir, "acquire-cancelled");
  const child = launch(targetArgs(w, "exit 99"), {
    cwd: w.repo, detached: true, stdio: "ignore",
    env: w.env({ ACQUIRE_READY: ready, ACQUIRE_CANCELLED: cancelled }),
  });
  const result = new Promise<string | null>(resolve => child.once("exit", (_code, signal) => resolve(signal)));
  try {
    await waitFor(ready);
    expect(child.kill("SIGKILL")).toBe(true);
    expect(await result).toBe("SIGKILL");
    await waitFor(cancelled, 300);
    expect(await exists(ready)).toBe(false);
    expect(await w.log()).not.toContain("terminal run");
  } finally {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL");
  }
});

it("exits 130 on SIGINT during targeted file return after the remote command succeeds", async () => {
  const w = await world();
  const ready = join(w.dir, "return-started"), resume = join(w.dir, "return-resume");
  const args = targetArgs(w, "mkdir -p out; echo remote > out/interrupt.txt; echo command-finished", "host_example", ["--git"]);
  const child = launch(args, {
    cwd: w.repo, detached: true, env: w.env({ TARGET_GRANT: targetGrant(), RETURN_READY: ready, RETURN_RESUME: resume }),
  });
  let stdout = "", stderr = "";
  child.stdout!.on("data", data => { stdout += String(data); });
  child.stderr!.on("data", data => { stderr += String(data); });
  const result = exited(child);
  try {
    await waitFor(ready);
    expect(child.kill("SIGINT")).toBe(true);
    await writeFile(resume, "");
    expect(await result).toBe(130);
    expect(stdout).toBe("command-finished\n");
    expect(stderr).toContain("files written on host_example may not have come back");
    expect(await exists(join(w.repo, "out/interrupt.txt"))).toBe(false);
    expect((await w.log()).match(/slots done use-11/g)).toHaveLength(1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL");
  }
});

it("targets the local host with an explicit clock flag without opening a remote clock check", async () => {
  const w = await world();
  const result = await runSh(targetArgs(w, "echo local-result", "host_local", ["--check-docker-clock", "--timeout", "8m"]), {
    cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant("host_local", "use-21", "lease-22", "local") }), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("local-result\n");
  expect(result.stderr).toBe("slots-run: grant use use-21 lease lease-22 host host_local\n");
  expect(await w.log()).toContain("--wrapper-version @SLOTS_WRAPPER_VERSION@ --command-name sh --timeout 8m --target-host host_local --json --clock-check");
  expect(await w.log()).not.toMatch(/slots clock|terminal run/);
  expect(await w.log()).toContain("slots done use-21");
});

it("reports its targeted grant before copying and returns the job result under that use", async () => {
  const w = await world();
  const trace = join(w.dir, "remote.stderr");
  const result = await runSh(["-c", 'exec sh "$@" 2>"$GRANT_TRACE"', "sh", ...targetArgs(w, `${boundedWait("$GRANT_TRACE.heartbeat", { predicate: "-e" })}; mkdir -p out; echo remote-result; echo result > out/remote.txt`, "host_example", ["--git"])], {
    cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), GRANT_TRACE: trace }), encoding: "utf8",
  });
  expect(result.status, await readFile(trace, "utf8")).toBe(0);
  expect(result.stdout).toBe("remote-result\n");
  expect((await readFile(trace, "utf8")).split("\n")[0]).toBe("slots-run: grant use use-11 lease lease-12 host host_example");
  expect(await w.read("out/remote.txt")).toBe("result\n");
  expect(await w.log()).toContain("slots done use-11");
  expect(await w.log()).toContain("target-order heartbeat-after-grant");
  expect(await w.log()).not.toMatch(/--clock-check|heartbeat-before-grant/);
});

it.each(["neither", "local", "remote"])("tracks two targeted receipts and isolates cancellation of %s", async cancel => {
  const w = await world();
  const localReady = join(w.dir, "local-ready"), localStop = join(w.dir, "local-stop");
  const remoteReady = join(w.dir, "remote-ready"), remoteStop = join(w.dir, "remote-stop");
  const start = (command: string, hostId: string, grant: string, ready: string, stop: string, flags: string[] = []) => {
    const child = launch(targetArgs(w, command, hostId, flags), {
      cwd: w.repo, env: w.env({ TARGET_GRANT: grant, READY: ready, STOP: stop }), detached: true,
    });
    let stdout = "", stderr = "";
    child.stdout!.on("data", data => { stdout += String(data); });
    child.stderr!.on("data", data => { stderr += String(data); });
    return { child, stdout: () => stdout, stderr: () => stderr };
  };
  const wait = receiptWait();
  const local = start(
    "trap 'exit 130' TERM; " + wait + "echo local-result > out/local.txt; echo local-result",
    "host_local", targetGrant("host_local", "use-21", "lease-22", "local"), localReady, localStop,
  );
  const remote = start(
    wait + "mkdir -p out; echo remote-result > out/remote.txt; echo remote-result",
    "host_example", targetGrant(), remoteReady, remoteStop, ["--git"],
  );
  const kill = (child: ReturnType<typeof spawn>) => {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGTERM");
  };
  try {
    await Promise.all([waitFor(localReady), waitFor(remoteReady)]);
    if (cancel === "remote") {
      kill(remote.child);
      expect(await exited(remote.child)).toBe(130);
      expect(await w.log()).toContain("terminal close");
      expect(await w.log()).not.toContain("slots done use-21");
    }
    if (cancel === "local") kill(local.child);
    else await writeFile(localStop, "");
    expect(await exited(local.child)).toBe(cancel === "local" ? 130 : 0);
    expect(await exists(join(w.repo, "out/local.txt"))).toBe(cancel !== "local");
    expect(local.stdout()).toBe(cancel === "local" ? "" : "local-result\n");
    expect(local.stderr()).toContain("slots-run: grant use use-21 lease lease-22 host host_local");
    if (cancel !== "remote") {
      expect(await w.log()).not.toContain("slots done use-11");
      await writeFile(remoteStop, "");
      expect(await exited(remote.child)).toBe(0);
      expect(await w.read("out/remote.txt")).toBe("remote-result\n");
    } else {
      expect(await exists(join(w.repo, "out/remote.txt"))).toBe(false);
    }
    if (cancel === "remote") {
      // The fixture's terminal shell can report a killed child as "Terminated".
      expect(remote.stdout().replace(/^Terminated\r?\n/gm, "")).toBe("");
    } else {
      expect(remote.stdout()).toBe("remote-result\n");
    }
    expect(remote.stderr()).toContain("slots-run: grant use use-11 lease lease-12 host host_example");
    const log = await w.log();
    expect(log.match(/slots done use-11/g)).toHaveLength(1);
    expect(log.match(/slots done use-21/g)).toHaveLength(1);
    expect(log).not.toContain("--setup-step");
  } finally { kill(local.child); kill(remote.child); }
});

it.each([
  "snapshot", "include", "manifest", "archive", "compression", "encoding", "upload",
  "setup marker", "scrollback", "clock", "outside path",
])("does not re-acquire after a targeted %s failure", async failure => {
  const w = await world();
  const env = w.env({ TARGET_GRANT: targetGrant() });
  const flags = ["--git"];
  let command = "echo command-should-not-run";
  if (failure === "snapshot") {
    await rm(join(w.repo, ".git", "refs", "heads"), { recursive: true });
    await mkdir(join(w.repo, ".git", "refs", "heads"));
  }
  if (failure === "include") {
    flags.push("--include", "out/report.txt");
    Object.assign(env, { CHANGE_INCLUDED: "out/report.txt" });
  }
  const failTool = ["manifest", "archive", "compression", "encoding"].includes(failure);
  if (failTool) {
    const tool = { manifest: "awk", archive: "tar", compression: "gzip", encoding: "base64" }[failure]!;
    if (failure === "manifest") flags.push("--include", "out/report.txt");
    const actual = execFileSync("which", [tool], { encoding: "utf8" }).trim();
    const matches = { manifest: "include-files", archive: "upload.tar", compression: "upload.tar", encoding: "" }[failure];
    const stop = matches ? `case "$*" in *"${matches}"*) exit 12 ;; esac` : "exit 12";
    await writeFile(join(w.bin, tool), `#!/bin/sh\n${stop}\nexec "${actual}" "$@"\n`, { mode: 0o755 });
  }
  if (failure === "upload") Object.assign(env, { FAKE_BAD_UPLOAD_PART: "failed", SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "512" });
  if (failure === "setup marker") Object.assign(env, { FAKE_HIDE_UNTRACKED: "1" });
  if (failure === "setup marker") await writeFile(join(w.repo, "untracked.txt"), "fixture");
  if (failure === "scrollback") Object.assign(env, { TARGET_SCROLL: "1" });
  if (failure === "clock") {
    flags.push("--check-docker-clock");
    Object.assign(env, { CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: clockResult("clock-unknown probe image unavailable") });
  }
  if (failure === "outside path") command = ""; // supply a literal path argument below
  const args = targetArgs(w, command, "host_example", flags);
  if (failure === "outside path") args.splice(args.indexOf("--") + 1, 3, "cat", "/etc/hosts");
  const result = await runSh(args, { cwd: w.repo, env, encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(69);
  expect(result.stdout).not.toContain("command-should-not-run");
  const log = await w.log();
  expect(log.match(/slots acquire/g)).toHaveLength(1);
  expect(log).not.toContain("--retry-of");
  expect(log.match(/slots done use-11/g)).toHaveLength(1);
  // Only a phase this wrapper or its runner names is recorded; a path, docker or old-format failure stays unknown.
  const step = { snapshot: "git-snapshot", include: "include-stage", manifest: "include-stage", archive: "archive", compression: "archive", encoding: "archive", upload: "upload", "setup marker": "git-verify" }[failure as string];
  const error = failure === "compression" || failure === "archive" ? " --setup-error archive-failed" : "";
  expect(log).toContain(step ? `slots done use-11 --outcome setup-failed --setup-step ${step}${error}\n` : "slots done use-11 --outcome ");
  if (!step) expect(log).not.toContain("--setup-step");
});

it("runs the targeted remote Docker clock guard under the same use as the command", async () => {
  const w = await world();
  const result = await runSh(targetArgs(w, "echo checked", "host_example", ["--git", "--check-docker-clock"]), {
    cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: clockResult("clock-range 0 1000") }), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("checked\n");
  expect(result.stderr.split("\n")[0]).toBe("slots-run: grant use use-11 lease lease-12 host host_example");
  const log = await w.log();
  expect(log).toContain("--target-host host_example --json --clock-check");
  expect(log).toMatch(/slots clock begin --use use-11/);
  expect(log).toMatch(/slots clock end --use use-11/);
  expect(log).toContain("slots done use-11");
});

it("cleans up the parsed use when a targeted grant names another host", async () => {
  const w = await world();
  const result = await runSh(targetArgs(w, "exit 99"), {
    cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant("host_other") }), encoding: "utf8",
  });
  expect(result.status).toBe(70);
  expect(result.stderr).toContain("did not return a valid grant");
  expect(await w.log()).toContain("slots done use-11");
  expect(await w.log()).not.toContain("terminal run");
});

it("rejects conflicting wrapper placement before acquiring a targeted use", async () => {
  const w = await world();
  const result = await runSh(targetArgs(w, "exit 99", "host_example", ["--local"]), {
    cwd: w.repo, env: w.env(), encoding: "utf8",
  });
  expect(result.status).toBe(64);
  expect(await exists(join(w.dir, "log"))).toBe(false);
});

const clockConfig = (value: number | string = 20) => JSON.stringify({ ok: true, data: { key: "dockerClockSkewLimitMs", value } });
const clockResult = (output: string) => JSON.stringify({ observation: "exited", exitCode: 0, output: "\n" + output + "\n" });
const clockCommand = 'if [ "$HOME" = "$FAKE_HOME" ]; then echo remote; else echo local; fi';

it.each([["across zero", "-1000 1000"], ["a VM wholly ahead within the limit", "5000 10000"], ["a VM wholly behind within the limit", "-10000 -5000"], ["a range exactly at +limit", "19000 20000"], ["a range exactly at -limit", "-20000 -19000"]])("runs remotely with %s", async (_case, range) => {
  const w = await world();
  const result = await runSh(w.args(clockCommand, ["--check-docker-clock"]), {
    cwd: w.repo, encoding: "utf8", env: w.env({ CLOCK_CONFIG: clockConfig(20), CLOCK_RESULT: clockResult(`clock-range ${range}`) }),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("remote\n");
  expect(result.stderr).not.toContain("placement=local");
});

it("runs remotely once when the opt-in Docker clock range fits the configured limit", async () => {
  const w = await world();
  const result = await runSh(w.args(clockCommand, ["--check-docker-clock"]), {
    cwd: w.repo, encoding: "utf8", env: w.env({ CLOCK_CONFIG: clockConfig(7), CLOCK_RESULT: clockResult("clock-range -7000 7000") }),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("remote\n");
  expect(result.stderr).not.toContain("placement=local");
  const log = await w.log();
  expect(log).toContain("slots config get dockerClockSkewLimitMs --json");
  const close = log.indexOf("terminal close ");
  expect(log.indexOf("--timeout 30s")).toBeLessThan(close);
  expect(close).toBeLessThan(log.indexOf("file write"));
  expect(log.match(/^terminal run (?![^\n]*slots-home)/gm)).toHaveLength(2);
  expect(log).not.toContain("--place local");
});

it.each([
  ["a VM ahead beyond the limit", ["--git"], clockResult("clock-range 49000 101000"), "VM ahead of the host beyond the limit: +49.000..+101.000 ms (window 52.000 ms, limit ±20 ms)", false],
  ["a VM behind beyond the limit without Git mode", [], clockResult("clock-range -30000 -20001"), "VM behind the host beyond the limit: -30.000..-20.001 ms", false],
  ["a range crossing +limit", [], clockResult("clock-range 15000 25000"), "VM ahead of the host: range crosses the limit: +15.000..+25.000 ms", false],
  ["a range crossing -limit", [], clockResult("clock-range -25000 -15000"), "VM behind the host: range crosses the limit: -25.000..-15.000 ms", false],
  ["a range crossing both limits", [], clockResult("clock-range -25000 25000"), "unknown: range crosses both limits", false],
  ["missing probe image", [], clockResult("clock-unknown probe image unavailable"), "unknown: probe image unavailable", false],
  ["timeout", [], JSON.stringify({ observation: "timed-out", exitCode: null }), "unknown: remote probe did not complete", true],
  ["malformed range", [], clockResult("clock-range 12 10"), "unknown: invalid clock range", false],
] as const)("falls back locally for %s without copying the worktree", async (_case, args, output, reason, timedOut) => {
  const w = await world();
  const result = await runSh(w.args(clockCommand + "; exit 7", ["--check-docker-clock", ...args]), {
    cwd: w.repo, encoding: "utf8", env: w.env({ CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: output }),
  });
  expect(result.status, result.stderr).toBe(7);
  expect(result.stdout).toBe("local\n");
  expect(result.stderr).toContain("Docker clock skew " + reason);
  expect(result.stderr.match(/placement=local/g)).toHaveLength(1);
  const log = await w.log();
  expect(log).not.toContain("file write");
  expect(log.match(/^terminal run (?![^\n]*slots-home)/gm)).toHaveLength(1);
  expect(log.indexOf("slots done use-1")).toBeLessThan(log.lastIndexOf("--place local"));
  expect(log.match(/slots done use-3/g)).toHaveLength(1);
  if (timedOut) expect(log).toMatch(/^terminal close term_/m);
});

it.each([
  ["unrequested", []],
  ["explicitly local", ["--check-docker-clock", "--local", "--local-reason", "canvas-replay"]],
] as const)("skips the Docker check when %s", async (_case, args) => {
  const w = await world();
  const result = await runSh(w.args(clockCommand, [...args]), { cwd: w.repo, encoding: "utf8", env: w.env() });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(args.length ? "local\n" : "remote\n");
  expect(result.stderr).not.toContain("placement=local");
  const log = await w.log();
  // No Docker-clock setting is read and no clock probe runs; the only setting a remote run reads is the disk minimum for its runner, and a local run reads none.
  expect(log).not.toMatch(/slots config (?!get diskFreeMinGb --json)|--timeout 30s/);
  expect(log.split("\n").filter(line => line.startsWith("slots config "))).toEqual(args.length ? [] : ["slots config get diskFreeMinGb --json"]);
});

it.each(["unknown", "local-dependency"])("runs remotely when acquire ignores the %s local override", async reason => {
  const w = await world();
  const result = await runSh(w.args(clockCommand, ["--local", "--local-reason", reason]), {
    cwd: w.repo, encoding: "utf8", env: w.env(),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("remote\n");
  expect(result.stderr).toContain("Ignored --local");
  expect((await w.log()).match(/slots done use-1/g)).toHaveLength(1);
});

it("treats an invalid configured clock limit as unknown before starting a terminal", async () => {
  const w = await world();
  const result = await runSh(w.args(clockCommand, ["--check-docker-clock"]), {
    cwd: w.repo, encoding: "utf8", env: w.env({ CLOCK_CONFIG: clockConfig("20") }),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("local\n");
  expect(result.stderr).toContain("Docker clock skew unknown: could not read the skew limit");
  expect(await w.log()).not.toContain("terminal run");
});

it("closes the probe terminal and releases only the remote use when interrupted", async () => {
  const w = await world();
  const ready = join(w.dir, "clock-ready");
  const child = launch(w.args(clockCommand, ["--check-docker-clock"]), {
    cwd: w.repo, detached: true, stdio: "ignore",
    env: w.env({ CLOCK_CONFIG: clockConfig(), CLOCK_READY: ready }),
  });
  await waitFor(ready);
  process.kill(-child.pid!, "SIGTERM");
  expect(await exited(child)).toBe(130);
  const log = await w.log();
  expect(log).toMatch(/^terminal close term_/m);
  expect(log.match(/slots done use-1/g)).toHaveLength(1);
  expect(log).not.toMatch(/--place local|file write/);
});

it("runs with a clean detached Git snapshot and its history, returning files without Git metadata", async () => {
  const w = await world();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: w.repo, encoding: "utf8" });
  git("remote", "add", "origin", "https://example.test/owner/repo");
  await writeFile(join(w.repo, "edit.txt"), "parent version\n");
  git("add", "edit.txt");
  git("-c", "user.email=test@example.test", "-c", "user.name=Example", "commit", "-qm", "second commit");
  git("rm", "edit.txt");
  git("-c", "user.email=test@example.test", "-c", "user.name=Example", "commit", "-qm", "third commit");
  const commits = git("rev-parse", "HEAD", "HEAD^");
  const script = 'git rev-parse HEAD HEAD^ && git status --porcelain && git show HEAD^:edit.txt && git rev-list --count HEAD && ! git rev-parse --verify --quiet refs/remotes/origin/main && test -z "$(git remote)" && : > .git/remote-only && mkdir -p out && echo report > out/new.txt';
  const result = await runSh(w.args(script, ["--git"]), {
    cwd: w.repo, env: w.env({ SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "512" }), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(commits + "parent version\n3\n");
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).not.toContain("placement=local");
  expect(await w.log()).toMatch(/file write [^\n]*\.part\.2\n/);
  expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
  expect(await w.read("out/new.txt")).toBe("report\n");
  expect(await exists(join(w.repo, ".git", "remote-only"))).toBe(false);
  expect(await exists(join(w.mirror + "-git", ".git"))).toBe(false);
  const plain = await w.sh('test ! -e .git && ! git rev-parse HEAD >/dev/null 2>&1');
  expect(plain.status, plain.stderr).toBe(0);
});

it("carries full merge history and the exact divergent origin/main without other refs or logs", async () => {
  const w = await world();
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.email=test@example.test", "-c", "user.name=Example", ...args,
  ], { cwd: w.repo, encoding: "utf8" });
  const first = git("rev-parse", "HEAD").trim();
  const headBranch = git("branch", "--show-current").trim();
  git("checkout", "-qb", "remote-side");
  git("commit", "--allow-empty", "-qm", "Remote main commit");
  const main = git("rev-parse", "HEAD").trim();
  git("update-ref", "refs/remotes/origin/main", main);
  git("update-ref", "refs/remotes/origin/other", main);
  git("checkout", "-q", headBranch);
  for (const n of [1, 2, 3]) git("commit", "--allow-empty", "-qm", `Local commit ${n}`);
  git("checkout", "-qb", "merged-side", first);
  git("commit", "--allow-empty", "-qm", "Merged second parent");
  const side = git("rev-parse", "HEAD").trim();
  git("checkout", "-q", headBranch);
  git("merge", "--no-ff", "-qm", "Merge side", "merged-side");
  const expected = git("rev-parse", "HEAD", "HEAD~3", "HEAD^2", "refs/remotes/origin/main");
  expect(expected).toContain(side);
  const result = await runSh(w.args(
    'git rev-parse HEAD HEAD~3 HEAD^2 refs/remotes/origin/main && git rev-parse --is-shallow-repository && ' +
    'test ! -e .git/shallow && test ! -e .git/logs && test -z "$(git remote)" && ' +
    'test "$(git for-each-ref --format=\'%(refname)\')" = refs/remotes/origin/main && git status --porcelain',
    ["--git"],
  ), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(expected + "false\n");
  expect(result.stderr).toContain("running on host_example");
  expect(git("status", "--porcelain")).toBe("");
});

it("preserves the advertised boundary of a shallow source checkout", async () => {
  const w = await world();
  for (const n of [1, 2, 3, 4]) execFileSync("git", [
    "-C", w.repo, "-c", "user.email=test@example.test", "-c", "user.name=Example",
    "commit", "--allow-empty", "-qm", `Local commit ${n}`,
  ]);
  const shallow = join(w.dir, "shallow");
  execFileSync("git", ["clone", "-q", "--depth=3", `file://${w.repo}`, shallow]);
  const boundary = join(shallow, ".git/shallow");
  const expected = await readFile(boundary, "utf8");
  const unrelated = execFileSync("git", [
    "-C", shallow, "-c", "user.email=test@example.test", "-c", "user.name=Example",
    "commit-tree", "HEAD^{tree}", "-m", "Unrelated shallow tip",
  ], { encoding: "utf8" });
  await writeFile(boundary, expected + unrelated);
  const main = execFileSync("git", ["-C", shallow, "rev-parse", "HEAD^"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", shallow, "update-ref", "refs/remotes/origin/main", main]);
  const result = await runSh(w.args(
    "git rev-parse --is-shallow-repository && git rev-list --count HEAD && git rev-parse refs/remotes/origin/main && cat .git/shallow",
    ["--git"],
  ), { cwd: shallow, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(`true\n3\n${main}\n${expected}`);
  expect(result.stderr).toContain("source Git checkout is shallow");
  expect(result.stderr).toContain("running on host_example");
});

it("falls back before upload when history is missing within the declared shallow range", async () => {
  const w = await world();
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.email=test@example.test", "-c", "user.name=Example", ...args,
  ], { cwd: w.repo, encoding: "utf8" });
  git("commit", "--allow-empty", "-qm", "Intermediate");
  git("commit", "--allow-empty", "-qm", "Tip");
  await writeFile(join(w.repo, ".git/shallow"), git("rev-parse", "HEAD~2"));
  const absent = git("rev-parse", "HEAD^").trim();
  await rm(join(w.repo, ".git", "objects", absent.slice(0, 2), absent.slice(2)));
  const result = await runSh(w.args(clockCommand, ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("local\n");
  expect(result.stderr).toContain("could not capture a standalone Git snapshot");
  expect(await w.log()).not.toMatch(/file write|terminal run/);
});

it("falls back before upload if origin/main is not a commit", async () => {
  const w = await world();
  const blob = execFileSync("git", ["-C", w.repo, "rev-parse", "HEAD:edit.txt"], { encoding: "utf8" });
  const dir = join(w.repo, ".git", "refs/remotes/origin");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "main"), blob);
  const result = await runSh(w.args(clockCommand, ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("local\n");
  expect(result.stderr).toContain("origin/main does not identify a commit");
  expect(await w.log()).not.toMatch(/file write|terminal run/);
});

it("does not execute remotely when the mirror fails origin/main verification", async () => {
  const w = await world();
  execFileSync("git", ["-C", w.repo, "update-ref", "refs/remotes/origin/main", "HEAD"]);
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, "git"), `#!/bin/sh
if [ "$HOME" = "$FAKE_HOME" ]; then
  case " $* " in *" rev-parse --verify --quiet refs/remotes/origin/main "*) exit 1 ;; esac
fi
exec "${git}" "$@"
`, { mode: 0o755 });
  const result = await runSh(w.args(clockCommand, ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Git origin/main differs");
  expect(result.stdout.endsWith("local\n")).toBe(true);
  expect(result.stdout).not.toContain("remote\n");
  expect(await w.log()).toContain("--why setup-failed");
});

it("includes ignored files relative to the worktree root from a subdirectory", async () => {
  const script = "#!/bin/sh\nprintf 'included\\n'\n";
  const w = await world({
    ".bb/scripts/run me": script,
    ".bb/scripts/[literal]": "literal",
    ".bb/scripts/.hidden": "hidden",
    ".bb/elsewhere.txt": "do not send",
    "out/gone.txt": "delete remotely",
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: w.repo, encoding: "utf8" });
  git("config", "core.excludesFile", "/dev/null");
  await writeFile(join(w.repo, ".git/info/exclude"), ".bb/\n");
  await chmod(join(w.repo, ".bb/scripts/run me"), 0o755);
  const fromPkg = (code: string, extra: string[]) => runSh(w.args(code, ["--git", ...extra]), {
    cwd: join(w.repo, "pkg"), env: w.env(), encoding: "utf8",
  });
  const tar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, "tar"), `#!/bin/sh
previous=
for arg; do
  [ "$previous" != -T ] || { [ "${"$"}{arg##*/}" != include-files0 ] || tr '\\000' '\\n' < "$arg" > "$LOG.includes"; }
  previous=$arg
done
exec "${tar}" "$@"
`, { mode: 0o755 });
  const statusBefore = git("status", "--porcelain");
  const result = await fromPkg(
    `test -z "$(git status --porcelain)" && '../.bb/scripts/run me' && test -f '../.bb/scripts/[literal]' &&
     test -f ../.bb/scripts/.hidden && test ! -e ../.bb/elsewhere.txt && test ! -e ../out/report.txt &&
     echo returned > '../.bb/scripts/[literal]' && rm ../out/gone.txt &&
     echo remote > ../.bb/scripts/.hidden && echo mine > "$REPO/.bb/scripts/.hidden"`,
    ["--include", "./.bb/scripts/", "--include", ".bb/scripts/run me", "--include", "out/gone.txt"],
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("included\n");
  expect((await readFile(join(w.dir, "log.includes"), "utf8")).split("\n").filter(Boolean)).toEqual([
    ".bb/scripts/.hidden", ".bb/scripts/[literal]", ".bb/scripts/run me", "out/gone.txt",
  ]);
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).toContain("kept your local version of: .bb/scripts/.hidden");
  expect(result.stderr).toContain("moved to Trash: out/gone.txt");
  expect(await w.read(".bb/scripts/[literal]")).toBe("returned\n");
  expect(await w.read(".bb/scripts/.hidden")).toBe("mine\n");
  expect(git("status", "--porcelain")).toBe(statusBefore);
  const again = await fromPkg("test ! -e '../.bb/scripts/run me' && test ! -e '../.bb/scripts/[literal]'", []);
  expect(again.status, again.stderr).toBe(0);
});

it.each([
  ["without git mode", ["--include", "out/report.txt"]],
  ["an absolute path", ["--git", "--include", "/tmp/example"]],
  ["a parent segment", ["--git", "--include", "out/../edit.txt"]],
  ["a missing file", ["--git", "--include", "out/missing"]],
  ["a link", ["--git", "--include", "out/link"]],
  ["a linked descendant", ["--git", "--include", "out/nested"]],
  ["a special descendant", ["--git", "--include", "out/nested"]],
  ["a differently spelled path", ["--git", "--include", "OUT/report.txt"]],
  ["too many files", ["--git", "--include", "out/many"]],
  ["a linked parent", ["--git", "--include", "out/link-parent/a.txt"]],
  ["a Git metadata descendant", ["--git", "--include", "out/checkout"]],
  ["a node_modules descendant", ["--git", "--include", "out/deps"]],
  ["a file beyond the byte cap", ["--git", "--include", "out/large"]],
])("rejects --include with %s before acquiring", async (label, options) => {
  const w = await world();
  if (label === "a link") await symlink("../edit.txt", join(w.repo, "out/link"));
  if (label === "a linked descendant" || label === "a special descendant") {
    const nested = join(w.repo, "out/nested");
    await mkdir(nested);
    if (label === "a linked descendant") await symlink("../../edit.txt", join(nested, "link"));
    else execFileSync("mkfifo", [join(nested, "fifo")]);
  }
  if (label === "too many files") {
    const many = join(w.repo, "out/many");
    await mkdir(many);
    for (let i = 0; i < 1001; i++) await writeFile(join(many, String(i)), "");
  }
  if (label === "a linked parent") await symlink("../pkg", join(w.repo, "out/link-parent"));
  if (label === "a Git metadata descendant") {
    await mkdir(join(w.repo, "out/checkout/nested"), { recursive: true });
    await writeFile(join(w.repo, "out/checkout/nested/.git"), "gitdir: elsewhere");
  }
  if (label === "a node_modules descendant") await mkdir(join(w.repo, "out/deps/node_modules"), { recursive: true });
  if (label === "a file beyond the byte cap") {
    const file = join(w.repo, "out/large");
    await writeFile(file, "");
    await truncate(file, 64 * 1024 * 1024 + 1);
  }
  const result = await runSh(w.args("exit 99", options), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(64);
  expect(result.stderr).toContain("worktree root");
  expect(await exists(join(w.dir, "log"))).toBe(false);
});

it.each([
  "out/.env", "out/.env.example", "out/nested/credentials.json",
  "out/cert.pem", "out/private.key", "out/SECRETS/nested/data.txt",
])("rejects secret-like include %s directly and within a directory before acquire", async path => {
  const w = await world({ [path]: "fixture only" });
  for (const selector of [path, "out"]) {
    const result = await runSh(w.args("exit 99", ["--git", "--include", selector]), {
      cwd: w.repo, env: w.env(), encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(64);
    expect(result.stderr).toContain("secret-like path");
    expect(result.stderr).toContain(path.includes("/SECRETS/") ? "out/SECRETS" : path);
    expect(await exists(join(w.dir, "log"))).toBe(false);
  }
});

it("rejects an included symlink to a path outside the worktree before acquire", async () => {
  const w = await world();
  const outside = join(w.dir, "outside.txt");
  await writeFile(outside, "fixture only");
  await symlink(outside, join(w.repo, "out", "outside-link"));
  const result = await runSh(w.args("exit 99", ["--git", "--include", "out"]), {
    cwd: w.repo, env: w.env(), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(64);
  expect(result.stderr).toContain('symbolic link in "out/outside-link"');
  expect(await exists(join(w.dir, "log"))).toBe(false);
});

it("validates an included file locally, then does not upload it for a local lease", async () => {
  const w = await world();
  const result = await runSh(w.args("cat out/report.txt", ["--git", "--local", "--include", "out/report.txt"]), {
    cwd: w.repo, env: w.env(), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("old-ignored");
  expect(await w.log()).not.toContain("file write");
});

it("accepts an empty include directory without materializing it remotely", async () => {
  const w = await world();
  await mkdir(join(w.repo, "out/empty"));
  const result = await runSh(w.args("test ! -e out/empty", ["--git", "--include", "out/empty"]), {
    cwd: w.repo, env: w.env(), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("running on host_example");
});

it("preserves an edit made after staging and runs remotely with the staged included file", async () => {
  const w = await world();
  const result = await runSh(w.args("cat out/report.txt; echo remote > out/report.txt", ["--git", "--include", "out/report.txt"]), {
    cwd: w.repo, env: w.env({ CHANGE_AT_UPLOAD: "out/report.txt" }), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("old-ignored\n");
  expect(result.stderr).toContain("kept your local version of: out/report.txt");
  expect(await w.read("out/report.txt")).toBe("mine\n");
});

it("falls back before upload if an included file changes after validation", async () => {
  const w = await world();
  const result = await runSh(w.args("cat out/report.txt", ["--git", "--include", "out/report.txt"]), {
    cwd: w.repo, env: w.env({ CHANGE_INCLUDED: "out/report.txt" }), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("changed\n");
  expect(result.stderr).toContain("selected files changed after validation");
  expect(await w.log()).toContain("slots done use-1");
  expect(await w.log()).not.toMatch(/file write|terminal run/);
});

it("preserves staged and unstaged changes from a linked worktree with a split index", async () => {
  const w = await world();
  const worktree = join(w.dir, "linked");
  execFileSync("git", ["worktree", "add", "-q", "--detach", worktree], { cwd: w.repo });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" });
  await writeFile(join(worktree, "edit.txt"), Buffer.from([0, 1, 2]));
  git("add", "edit.txt");
  git("update-index", "--split-index");
  await writeFile(join(worktree, "edit.txt"), Buffer.from([3, 0, 4]));
  await rm(join(worktree, "pkg", "a.txt"));
  await writeFile(join(worktree, "-untracked"), "untracked");
  const expected = git("rev-parse", "HEAD") + git("status", "--porcelain") + git("diff", "--cached", "--binary");
  const script = "git rev-parse HEAD && git status --porcelain && git diff --cached --binary";
  const result = await runSh(w.args(script, ["--git"]), { cwd: worktree, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("running on host_example");
  expect(result.stdout).toBe(expected);
});

it("retries locally when a Git snapshot cannot be made", async () => {
  const w = await world();
  const unborn = join(w.dir, "unborn");
  execFileSync("git", ["init", "-q", unborn]);
  const result = await runSh(w.args("printf '%s' \"$PWD\"", ["--git"]), { cwd: unborn, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(unborn);
  expect(result.stderr).toContain("retrying locally");
  expect(result.stderr).toContain("slots-run: placement=local");
  expect(await w.log()).not.toContain("terminal run");
});

it.each(["failed", "missing"])("cleans up a %s Git upload part and runs the command locally once", async badPart => {
  const w = await world();
  const result = await runSh(w.args("printf '%s' \"$PWD\"; exit 7", ["--git"]), {
    cwd: w.repo, env: w.env({ SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "512", FAKE_BAD_UPLOAD_PART: badPart }), encoding: "utf8",
  });
  expect(result.status, result.stderr + result.stdout).toBe(7);
  expect(result.stdout.endsWith(w.repo)).toBe(true);
  expect(result.stderr.match(/slots-run: placement=local/g)).toHaveLength(1);
  expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
  const log = await w.log();
  expect(log).toMatch(/file write [^\n]*\.part\.2\n/);
  if (badPart === "missing") expect(result.stdout).toContain("an upload part is missing");
  else { expect(log).not.toContain("terminal run"); expect(doneLines(log).join("\n")).not.toContain("--setup-error"); }
});

it("splits a non-Git upload and removes it after the remote command", async () => {
  const w = await world({ "sample.txt": "sample bytes" });
  const result = await runSh(w.args("cat sample.txt"), { cwd: w.repo, env: w.env({ SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "64" }), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("sample bytes\n");
  expect(await w.log()).toMatch(/file write [^\n]*\.part\.2\n/);
  expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
});

it.each([1, 2, 4])("decodes non-Git parts of %i bytes independently", async size => {
  const w = await world({ "sample.txt": "some bytes to preserve" });
  const result = await runSh(w.args("cat sample.txt"), { cwd: w.repo, env: w.env({ SLOTS_RUN_TEST_UPLOAD_PART_BYTES: String(size) }), encoding: "utf8", timeout: 180000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("some bytes to preserve\n");
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).not.toContain("retrying locally");
  expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
}, 180000);

it("keeps default upload parts below the file limit", async () => {
  const w = await world();
  const data = randomBytes(20_000_000);
  await writeFile(join(w.repo, "random.bin"), data);
  const tar = execFileSync("tar", ["cf", "-", "random.bin"], { cwd: w.repo, maxBuffer: 25_000_000 });
  expect(Buffer.byteLength(gzipSync(tar).toString("base64"))).toBeGreaterThan(25_000_000);
  const result = await runSh(w.args("test -f random.bin"), { cwd: w.repo, env: w.env({ WRITE_CAP: "25000000" }), encoding: "utf8", timeout: 180000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).not.toContain("retrying locally");
  expect(await w.log()).toMatch(/file write [^\n]*\.part\.2\n/);
}, 180000);

it("accepts a legacy single-file non-Git upload", async () => {
  const w = await world({ "sample.txt": "legacy bytes" });
  const result = await runSh(w.args("cat sample.txt"), { cwd: w.repo, env: w.env({ LEGACY_UPLOAD: "1" }), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("legacy bytes\n");
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).not.toContain("retrying locally");
});

it("records only the HTTP code when a non-Git part fails", async () => {
  const w = await world();
  const result = await runSh(w.args("true"), { cwd: w.repo, env: w.env({ SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "64", FAKE_BAD_UPLOAD_PART: "http" }), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  const log = await w.log();
  expect(log).toContain("--setup-step upload --setup-error http-413");
  expect(log).not.toContain("token=synthetic");
  expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
});

it.each([
  ["HTTP 413 /example/could not unpack the worktree", "http-413"],
  ["Error: HTTP 404: Host not found", "http-404"],
  ["Error: unable to open /example/HTTP 413/could not unpack the worktree", "unpack-failed"],
  ["slots-run: dependency install failed in /example/HTTP 404 dir", "dependency-install"],
  ["HTTP 4130 could not unpack the worktree", "unpack-failed"],
  ["unrecognized error", ""],
])("classifies upload response %s safely", async (line, code) => {
  const w = await world();
  const result = await runSh(w.args("true"), { cwd: w.repo, env: w.env({ SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "64", FAKE_BAD_UPLOAD_PART: "raw", FAKE_HTTP_TEXT: line }), encoding: "utf8" });
  expect(result.status).toBe(0);
  const done = doneLines(await w.log())[0];
  expect(done).toBe(`slots done use-1 --outcome setup-failed --setup-step upload${code ? ` --setup-error ${code}` : ""}`);
  expect(done).not.toContain(line);
});

it.each(["/home/example/private", "/remote/path", "relative/path", "token=synthetic", "Bearer synthetic", "/tmp/HTTP 503 fixture"])("keeps %s out of the audit when an HTTP upload fails", async detail => {
  const w = await world();
  const result = await runSh(w.args("true"), { cwd: w.repo, env: w.env({ SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "64", FAKE_BAD_UPLOAD_PART: "http", FAKE_HTTP_TEXT: detail }), encoding: "utf8" });
  expect(result.status).toBe(0);
  const done = doneLines(await w.log()).find(line => line.includes("setup-failed"));
  expect(done).toContain("--setup-error http-413");
  expect(done).not.toContain(detail);
});

it("retries done without setup flags when an older Slots rejects them", async () => {
  const w = await world();
  const result = await runSh(targetArgs(w, "true"), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "64", FAKE_BAD_UPLOAD_PART: "http", DONE_STEP_FAIL: "1" }), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(doneLines(await w.log())).toEqual(["slots done use-11 --outcome setup-failed --setup-step upload --setup-error http-413", "slots done use-11 --outcome setup-failed --setup-step upload", "slots done use-11 --outcome setup-failed"]);
});

it("keeps the setup step when an older Slots rejects only the error flag", async () => {
  const w = await world();
  const result = await runSh(targetArgs(w, "true"), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "64", FAKE_BAD_UPLOAD_PART: "http", DONE_ERROR_FAIL: "1" }), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(doneLines(await w.log())).toEqual(["slots done use-11 --outcome setup-failed --setup-step upload --setup-error http-413", "slots done use-11 --outcome setup-failed --setup-step upload"]);
});

it("does not write a part interrupted during base64 encoding", async () => {
  const w = await world();
  const actual = execFileSync("which", ["base64"], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, "base64"), `#!/bin/sh\nif grep -q 'file write .*\\.part\\.1$' "$LOG" 2>/dev/null; then kill -INT "$PPID"; fi\nexec "${actual}" "$@"\n`, { mode: 0o755 });
  const result = await runSh(targetArgs(w, "true"), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), SLOTS_RUN_TEST_UPLOAD_PART_BYTES: "64" }), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(130);
  const log = await w.log();
  expect(log).toMatch(/file write [^\n]*\.part\.1\n/);
  expect(log).not.toMatch(/file write [^\n]*\.part\.2\n/);
  expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
});

it("retries locally before running the command when the mirror status differs", async () => {
  const w = await world({ "untracked.txt": "untracked" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: w.repo, encoding: "utf8" });
  git("config", "status.showUntrackedFiles", "normal");
  const result = await runSh(w.args("printf '%s' \"$PWD\"", ["--git"]), {
    cwd: w.repo, env: w.env({ FAKE_HIDE_UNTRACKED: "1" }), encoding: "utf8",
  });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain("Git status differs from the local snapshot");
  expect(result.stderr).toContain("slots-run: differs: ?? untracked.txt");
  expect(result.stdout).not.toContain("slots-run: differs:");
  expect(result.stdout.endsWith(w.repo)).toBe(true);
  expect(result.stderr).toContain("retrying locally");
});

it.each([0, 3, 124, 130])("brings back new, changed and ignored files after the command exits %i", async code => {
  const w = await world();
  const r = await w.sh(`mkdir -p out/sub; echo new > newfile.txt; echo changed > edit.txt; echo fresh > out/report.txt; echo cov > out/sub/cov.txt; printf nonl; exit ${code}`);
  expect(r.status).toBe(code); expect(r.stdout.trim()).toBe("nonl");
  expect(await w.read("newfile.txt")).toBe("new\n"); expect(await w.read("edit.txt")).toBe("changed\n");
  expect(await w.read("out/report.txt")).toBe("fresh\n"); expect(await w.read("out/sub/cov.txt")).toBe("cov\n");
  expect(r.stderr).toContain("brought back 4 files from host_example");
  expect(await exists(join(w.dir, "repo", "pkg", "a.txt"))).toBe(true);
  expect(await returnFiles(w)).toEqual([]); // the remote result folder is removed once everything is applied
}, 30000);

it("returns a same-size rewrite with a restored mtime and a regenerated identical ignored output", async () => {
  const w = await world();
  const cmd = 'cp -p edit.txt "$FAKE_HOME/ref"; printf ORIG > edit.txt; touch -r "$FAKE_HOME/ref" edit.txt; mkdir -p out; echo R > out/report.txt; touch -t 202001010000 out/report.txt';
  expect((await w.sh(cmd)).status).toBe(0);
  expect(await w.read("edit.txt")).toBe("ORIG"); expect(await w.read("out/report.txt")).toBe("R\n");
  await rm(join(w.repo, "out", "report.txt"));
  const again = await w.sh(cmd); expect(again.status).toBe(0);
  expect(await w.read("out/report.txt")).toBe("R\n"); expect(again.stderr).toContain("brought back");
}, 30000);

it("keeps what changed here during the run and reports it", async () => {
  const w = await world();
  const r = await w.sh('mkdir -p out; echo remote > pkg/a.txt; echo remote > edit.txt; echo remote > out/report.txt; echo remote > newfile.txt; echo remote > fresh.txt;' +
    ' echo mine > "$REPO/edit.txt"; rm "$REPO/pkg/a.txt"; rm "$REPO/out/report.txt"; mkdir "$REPO/out/report.txt"; echo mine > "$REPO/newfile.txt"; exit 5');
  expect(r.status).toBe(5);
  expect(await w.read("edit.txt")).toBe("mine\n"); expect(await w.read("newfile.txt")).toBe("mine\n");
  expect(await exists(join(w.repo, "pkg", "a.txt"))).toBe(false); expect((await stat(join(w.repo, "out", "report.txt"))).isDirectory()).toBe(true);
  expect(await w.read("fresh.txt")).toBe("remote\n");
  expect(r.stderr).toContain("kept your local version of:");
  for (const f of ["edit.txt", "pkg/a.txt", "out/report.txt", "newfile.txt"]) expect(r.stderr).toContain(f);
}, 30000);

it("moves a file removed on the other machine to the Trash only if it is unchanged here", async () => {
  const w = await world({ "gone.txt": "g" });
  const r = await w.sh('rm pkg/a.txt edit.txt; echo mine > "$REPO/edit.txt"');
  expect(r.status).toBe(0);
  expect(await exists(join(w.repo, "pkg", "a.txt"))).toBe(false); expect((await readFile(join(w.dir, "trashed"), "utf8")).replace(/\.slots-run-[0-9a-f]+\//, "")).toBe(`${join(w.repo, "pkg", "a.txt")}\n`);
  expect(await readdir(join(w.repo, "pkg"))).toEqual([]);
  expect(await w.read("edit.txt")).toBe("mine\n"); expect(r.stderr).toContain("moved to Trash: pkg/a.txt"); expect(r.stderr).toContain("kept your local version of: edit.txt");
}, 30000);

it("keeps a file edited here after the deletion check instead of trashing it", async () => {
  const w = await world();
  const r = await w.sh("rm pkg/a.txt", { SLOTS_RUN_TEST_AT_delmove: 'echo mine > "$FILE"' });
  expect(await w.read("pkg/a.txt")).toBe("mine\n"); expect(r.stderr).toContain("kept your local version of: pkg/a.txt"); expect(r.stderr).not.toContain("moved to Trash");
  expect(await exists(join(w.dir, "trashed"))).toBe(false); expect(await readdir(join(w.repo, "pkg"))).toEqual(["a.txt"]);
}, 30000);

it("restores a file when the Trash call fails, and keeps it beside a file created meanwhile", async () => {
  const w = await world();
  const failed = await w.sh("rm pkg/a.txt", { SLOTS_RUN_TRASH: "/usr/bin/false" });
  expect(await w.read("pkg/a.txt")).toBe("tracked"); expect(failed.stderr).toContain("not applied: pkg/a.txt"); expect(await readdir(join(w.repo, "pkg"))).toEqual(["a.txt"]);
  const raced = await w.sh("rm pkg/a.txt", { SLOTS_RUN_TRASH: "/usr/bin/false", SLOTS_RUN_TEST_AT_delmove: 'echo mine > "$FILE"', SLOTS_RUN_TEST_AT_delplace: 'echo created > "$FILE"' });
  expect(await w.read("pkg/a.txt")).toBe("created\n"); expect(raced.stderr).toContain("(yours is .slots-run-");
  const kept = (await readdir(join(w.repo, "pkg"))).filter(f => f.startsWith(".slots-run-")); expect(kept).toHaveLength(1);
  expect(await readFile(join(w.repo, "pkg", kept[0], "a.txt"), "utf8")).toBe("mine\n");
}, 30000);

it("puts back or reports a file moved for deletion when its hash step throws", async () => {
  const w = await world();
  const back = await w.sh("rm pkg/a.txt", { SLOTS_RUN_TEST_THROW: "delhash" });
  expect(await w.read("pkg/a.txt")).toBe("tracked"); expect(back.stderr).toContain("not applied: pkg/a.txt"); expect(await readdir(join(w.repo, "pkg"))).toEqual(["a.txt"]);
  const taken = await w.sh("rm pkg/a.txt", { SLOTS_RUN_TEST_THROW: "delhash", SLOTS_RUN_TEST_AT_delplace: 'echo created > "$FILE"' });
  expect(await w.read("pkg/a.txt")).toBe("created\n"); expect(taken.stderr).toContain("(yours is .slots-run-");
  const kept = (await readdir(join(w.repo, "pkg"))).filter(f => f.startsWith(".slots-run-")); expect(kept).toHaveLength(1);
  expect(await readFile(join(w.repo, "pkg", kept[0], "a.txt"), "utf8")).toBe("tracked");
  expect(await exists(join(w.dir, "trashed"))).toBe(false);
}, 30000);

it("reports a new output that could not be written as not applied and says where it stays", async () => {
  const w = await world();
  const r = await w.sh("echo remote > newfile.txt", { SLOTS_RUN_TEST_THROW: "write" });
  expect(await exists(join(w.repo, "newfile.txt"))).toBe(false); expect(r.stderr).not.toContain("kept your local version");
  expect(r.stderr).toContain("not applied: newfile.txt (the new content stays on host_example in ~/.bb-slots/returns/");
  expect(await readFile(join(w.mirror, "newfile.txt"), "utf8")).toBe("remote\n"); expect(await leftovers(w)).toEqual([]);
}, 30000);

it("keeps an existing ignored file over SLOTS_RUN_BASELINE_MAX and writes a missing one", async () => {
  const w = await world();
  const r = await w.sh("mkdir -p out; echo remote > out/report.txt; echo remote > out/new.txt", { SLOTS_RUN_BASELINE_MAX: "1" });
  expect(await w.read("out/report.txt")).toBe("old-ignored"); expect(await w.read("out/new.txt")).toBe("remote\n");
  expect(r.stderr).toContain("kept your local version of: out/report.txt");
}, 30000);

it("joins a multi-part result", async () => {
  const w = await world();
  const r = await w.sh("mkdir -p out; head -c 35000000 /dev/urandom > out/big.bin; echo x > small.txt");
  expect(r.status).toBe(0); expect((await stat(join(w.repo, "out", "big.bin"))).size).toBe(35000000);
  expect(await w.log()).toMatch(/file read .*\/ret\.3\n/);
}, 60000);

it("warns and keeps the exit code for a skipped, failed, missing or foreign result and a failed read", async () => {
  const w = await world();
  // An earlier run whose files exist only in the mirror blocks the next run on that mirror; each case starts clean.
  const unmark = async () => { const work = join(w.home, ".bb-slots", "work"); for (const f of await readdir(work).catch(() => [] as string[])) if (f.includes(".unreturned.")) await rm(join(work, f)); };
  const skipped = await w.sh("echo remote-content-over-ten > newfile.txt; exit 3", { SLOTS_RUN_RETURN_MAX: "10" });
  expect(skipped.status).toBe(3); expect(skipped.stderr).toContain("SLOTS_RUN_RETURN_MAX"); expect(skipped.stderr).toContain("~/.bb-slots/returns/term_"); expect(await exists(join(w.repo, "newfile.txt"))).toBe(false);
  for (const [meta, status, text] of [["", "failed", "packing failed"], ["none", "packed", "may not have come back"], ["nonce", "packed", "may not have come back"]]) {
    await unmark();
    const r = await w.sh("exit 4", { FORGE: "-", FORGE_META: meta, FORGE_STATUS: status });
    expect(r.status).toBe(0); expect(r.stderr).toContain(text); expect(r.stderr).toContain("~/.bb-slots/returns/term_");
  }
  await unmark();
  const unread = await w.sh("echo x > newfile.txt; exit 6", { READ_FAIL: "1" });
  expect(unread.status).toBe(6); expect(unread.stderr).toContain("could not read the files"); expect(await exists(join(w.repo, "newfile.txt"))).toBe(false);
}, 30000);

// A minimal tar writer for hostile archives.
function tarOf(entries: { name: string; type?: string; data?: string; link?: string; pax?: Record<string, string> }[]) {
  const hdr = (name: string, type: string, size: number, link = "") => {
    const b = Buffer.alloc(512); b.write(name, 0, 100); b.write("0000644\0", 100); b.write("0000000\0", 108); b.write("0000000\0", 116);
    b.write(size.toString(8).padStart(11, "0") + "\0", 124); b.write("00000000000\0", 136); b.write("        ", 148); b.write(type, 156); b.write(link, 157, 100);
    b.write("ustar\0", 257); b.write("00", 263); let s = 0; for (const x of b) s += x; b.write(s.toString(8).padStart(6, "0") + "\0 ", 148); return b;
  };
  const pad = (d: Buffer) => Buffer.concat([d, Buffer.alloc((512 - (d.length % 512)) % 512)]);
  const chunks: Buffer[] = [];
  for (const e of entries) {
    if (e.pax) {
      const recs = Object.entries(e.pax).map(([k, v]) => { const body = ` ${k}=${v}\n`; let n = body.length; while (String(n).length + body.length !== n) n = String(n).length + body.length; return `${n}${body}`; }).join("");
      chunks.push(hdr("PaxHeader", "x", Buffer.byteLength(recs)), pad(Buffer.from(recs)));
    }
    const data = Buffer.from(e.data ?? "");
    chunks.push(hdr(e.name, e.type ?? "0", e.type === "2" || e.type === "1" ? 0 : data.length, e.link), pad(data));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks)).toString("base64");
}
it.each<[string, unknown[], string?]>([
  ["a parent path", [{ name: "../x", data: "evil" }]],
  ["an absolute path", [{ name: "/tmp/slots-evil-x", data: "evil" }]],
  ["a duplicate path", [{ name: "ok.txt", data: "1" }, { name: "ok.txt", data: "2" }]],
  ["an entry below a symlink", [{ name: "s", type: "2", link: "/tmp" }, { name: "s/x", data: "evil" }]],
  ["a pax path override with ..", [{ name: "ok.txt", data: "evil", pax: { path: "../x" } }]],
  ["a hard link", [{ name: "h", type: "1", link: "edit.txt" }]],
  ["a device entry", [{ name: "d", type: "3" }]],
  ["a deleted path outside the worktree", [{ name: "ok.txt", data: "1" }], "../x\0"],
  ["a deleted path that was never uploaded (an unchanged ignored file)", [{ name: "ok.txt", data: "1" }], "out/report.txt\0"],
  ["a deleted path that was never uploaded (a missing file)", [{ name: "ok.txt", data: "1" }], "nothing.txt\0"],
])("rejects an archive with %s before writing anything and keeps the remote files", async (_label, entries, del) => {
  const w = await world(); const forged = join(w.dir, "forged.b64"), delFile = join(w.dir, "del.b64");
  await writeFile(forged, tarOf(entries as never)); await writeFile(delFile, Buffer.from(del ?? "").toString("base64"));
  const r = await w.sh("exit 2", { FORGE: forged, ...(del ? { FORGE_DEL: delFile } : {}) });
  expect(r.status).toBe(0); expect(r.stderr).toContain("rejected the files from"); expect(r.stderr).toContain("nothing was written");
  expect(await exists(join(w.dir, "x"))).toBe(false); expect(await exists(join(w.repo, "ok.txt"))).toBe(false); expect(await exists(join("/tmp", "slots-evil-x"))).toBe(false);
  expect(await w.read("edit.txt")).toBe("orig"); expect((await returnFiles(w)).length).toBe(del ? 3 : 2);
  expect(await exists(join(w.repo, "out", "report.txt"))).toBe(true);
}, 30000);

it("applies names with spaces and newlines", async () => {
  const w = await world();
  const forged = join(w.dir, "forged.b64");
  await writeFile(forged, tarOf([{ name: "a b.txt", data: "sp" }, { name: "n\nl.txt", data: "nl" }]));
  await w.sh("exit 0", { FORGE: forged });
  expect(await w.read("a b.txt")).toBe("sp"); expect(await w.read("n\nl.txt")).toBe("nl");
}, 30000);

it("returns a worktree file named .slots-deleted next to a deletion", async () => {
  const w = await world();
  const r = await w.sh('echo mine > .slots-deleted; rm edit.txt');
  expect(r.status).toBe(0); expect(r.stderr).not.toContain("rejected");
  expect(await w.read(".slots-deleted")).toBe("mine\n"); expect(await exists(join(w.repo, "edit.txt"))).toBe(false);
}, 30000);

const leftovers = async (w: { repo: string }) => (await readdir(w.repo)).filter(f => f.startsWith(".slots-run-"));
it.each([
  ["the no-hard-link fallback", { SLOTS_RUN_TEST_NOLINK: "1", SLOTS_RUN_TEST_AT_place: 'echo created > "$REPO/edit.txt"' }, "orig"],
  ["a rollback after a local edit", { SLOTS_RUN_TEST_AT_tmp: 'echo mine > "$REPO/edit.txt"', SLOTS_RUN_TEST_AT_place: 'echo created > "$REPO/edit.txt"' }, "mine\n"],
])("never replaces a file created at the destination during %s", async (_label, extra, original) => {
  const w = await world(); const forged = join(w.dir, "forged.b64");
  await writeFile(forged, tarOf([{ name: "edit.txt", data: "remote" }]));
  const r = await w.sh("exit 0", { FORGE: forged, ...extra });
  expect(await w.read("edit.txt")).toBe("created\n"); expect(r.stderr).toContain("your changed copy was left beside the original of: edit.txt (yours is .slots-run-");
  const kept = await leftovers(w); expect(kept).toHaveLength(1); expect(await readFile(join(w.repo, kept[0]), "utf8")).toBe(original);
}, 30000);

it("restores a locally edited file by a no-replace link and the fallback copy", async () => {
  for (const nolink of [false, true]) {
    const w = await world(); const forged = join(w.dir, "forged.b64");
    await writeFile(forged, tarOf([{ name: "edit.txt", data: "remote" }]));
    const r = await w.sh("exit 0", { FORGE: forged, SLOTS_RUN_TEST_AT_tmp: 'echo mine > "$REPO/edit.txt"', ...(nolink ? { SLOTS_RUN_TEST_NOLINK: "1" } : {}) });
    expect(await w.read("edit.txt")).toBe("mine\n"); expect(r.stderr).toContain("kept your local version of: edit.txt"); expect(await leftovers(w)).toEqual([]);
  }
}, 60000);

it.each(["hash", "unlink"])("reports the moved-aside original when its %s step fails", async step => {
  const w = await world(); const forged = join(w.dir, "forged.b64");
  await writeFile(forged, tarOf([{ name: "edit.txt", data: "remote" }]));
  const r = await w.sh("exit 0", { FORGE: forged, SLOTS_RUN_TEST_THROW: step });
  expect(await w.read("edit.txt")).toBe("remote"); expect(r.stderr).toContain("your changed copy was left beside the original of: edit.txt (yours is .slots-run-");
  const kept = await leftovers(w); expect(kept).toHaveLength(1); expect(await readFile(join(w.repo, kept[0]), "utf8")).toBe("orig");
}, 30000);

it.each([[false, "directory restored"], [true, "empty directory created meanwhile"]])("rolls back a directory that replaced the file without replacing anything (%s)", async (race, _label) => {
  const w = await world(); const forged = join(w.dir, "forged.b64");
  await writeFile(forged, tarOf([{ name: "edit.txt", data: "remote" }]));
  const r = await w.sh("exit 0", { FORGE: forged, SLOTS_RUN_TEST_AT_tmp: 'rm "$REPO/edit.txt"; mkdir "$REPO/edit.txt"; echo x > "$REPO/edit.txt/f"', ...(race ? { SLOTS_RUN_TEST_AT_place: 'mkdir "$REPO/edit.txt"' } : {}) });
  const kept = await leftovers(w);
  if (race) {
    expect(await readdir(join(w.repo, "edit.txt"))).toEqual([]); expect(r.stderr).toContain("your changed copy was left beside the original of: edit.txt");
    expect(kept).toHaveLength(1); expect(await readFile(join(w.repo, kept[0], "f"), "utf8")).toBe("x\n");
  } else {
    expect(await readFile(join(w.repo, "edit.txt", "f"), "utf8")).toBe("x\n"); expect(kept).toEqual([]); expect(r.stderr).not.toContain("left beside");
  }
}, 30000);

it("keeps the moved-aside original when something wrote to it after it was checked", async () => {
  const w = await world(); const forged = join(w.dir, "forged.b64");
  await writeFile(forged, tarOf([{ name: "edit.txt", data: "remote" }]));
  const r = await w.sh("exit 0", { FORGE: forged, SLOTS_RUN_TEST_AT_placed: 'echo late >> "$ASIDE"' });
  expect(await w.read("edit.txt")).toBe("remote"); expect(r.stderr).toContain("your changed copy was left beside the original of: edit.txt");
  const kept = await leftovers(w); expect(kept).toHaveLength(1); expect(await readFile(join(w.repo, kept[0]), "utf8")).toBe("orig" + "late\n");
}, 30000);

it("keeps a file edited here while a large returned file is being written", async () => {
  const w = await world(); const forged = join(w.dir, "forged.b64"), size = 300_000_000;
  await writeFile(forged, tarOf([{ name: "edit.txt", data: "\0".repeat(size) }]));
  const c = launch(w.args("exit 0"), { cwd: w.repo, env: w.env({ FORGE: forged, FORGE_BYTES: String(size) }), stdio: ["ignore", "ignore", "pipe"] });
  let err = ""; c.stderr!.on("data", d => { err += d; });
  for (let i = 0; i < 20000; i++) { if ((await readdir(w.repo)).some(f => f.startsWith(".slots-run-"))) break; await sleep(1); }
  await writeFile(join(w.repo, "edit.txt"), "mine");
  await exited(c);
  expect(await w.read("edit.txt")).toBe("mine"); expect(err).toContain("kept your local version of: edit.txt");
  expect((await readdir(w.repo)).filter(f => f.startsWith(".slots-run-"))).toEqual([]);
}, 60000);

it("does not follow a symlinked directory in the worktree", async () => {
  const w = await world(); const outside = join(w.dir, "outside"); await mkdir(outside); await symlink(outside, join(w.repo, "out", "link"));
  const forged = join(w.dir, "forged.b64"); await writeFile(forged, tarOf([{ name: "out/link/x", data: "evil" }]));
  const r = await w.sh("exit 0", { FORGE: forged });
  expect(await exists(join(outside, "x"))).toBe(false); expect(r.stderr).toContain("not applied: out/link/x");
}, 30000);

it("runs two runs from one worktree one after the other and releases the lock when the runner dies", async () => {
  const w = await world(); const mark = join(w.dir, "marks");
  const a = w.start(`echo a-start >> "${mark}"; sleep 1; echo a-end >> "${mark}"`);
  await waitFor(mark);
  const b = w.start(`echo b-start >> "${mark}"`);
  await Promise.all([exited(a), exited(b)]);
  expect((await readFile(mark, "utf8")).trim().split("\n")).toEqual(["a-start", "a-end", "b-start"]);
  // A runner killed with SIGKILL and a daemon left by its command do not hold the lock.
  const c = w.start(`echo $PPID > "${w.dir}/runner"; echo $$ > "${w.dir}/cmd"; (sleep 30 & echo $! > "${w.dir}/daemon"); sleep 30`);
  await waitFor(join(w.dir, "daemon"));
  process.kill(Number((await readFile(join(w.dir, "runner"), "utf8")).trim()), "SIGKILL");
  await exited(c);
  const t0 = Date.now(); const d = await w.sh("echo ok"); expect(d.status).toBe(0); expect(d.stdout).toMatch(/ok\n$/); expect(Date.now() - t0).toBeLessThan(10000);
  for (const f of ["cmd", "daemon"]) { try { process.kill(Number((await readFile(join(w.dir, f), "utf8")).trim()), "SIGKILL"); } catch {} }
}, 60000);

it("waits for a legacy directory lock, never removes it, and the sweep keeps lock files", async () => {
  const w = await world(); const base = join(w.home, ".bb-slots", "work");
  await mkdir(base, { recursive: true }); await mkdir(`${w.mirror}.lock`);
  await writeFile(`${w.mirror}.flock`, ""); await utimes(`${w.mirror}.flock`, 1, 1);
  await mkdir(join(base, "0123456789abcdef")); await utimes(join(base, "0123456789abcdef"), 1, 1);
  const a = w.start(`echo ran > "${w.dir}/ran"`);
  await sleep(1500); expect(await exists(join(w.dir, "ran"))).toBe(false); expect(await exists(`${w.mirror}.lock`)).toBe(true);
  await rm(`${w.mirror}.lock`, { recursive: true }); await exited(a);
  expect(await exists(join(w.dir, "ran"))).toBe(true); expect(await exists(`${w.mirror}.lock`)).toBe(false);
  expect(await exists(`${w.mirror}.flock`)).toBe(true); expect(await exists(join(base, "0123456789abcdef"))).toBe(false);
}, 30000);

it("forwards an interrupt to the command's process group and returns nothing", async () => {
  const w = await world(); const ready = join(w.dir, "ready"), got = join(w.dir, "got");
  const c = w.start(`trap 'echo term > "${got}"; exit 0' TERM; echo x > partial.txt; : > "${ready}"; i=0; while [ $i -lt 600 ]; do i=$((i + 1)); sleep 0.05; done`);
  await waitFor(ready); process.kill(-c.pid!, "SIGTERM");
  expect(await exited(c)).toBe(130);
  await waitFor(got);
  for (let i = 0; i < 500 && !(await returnFiles(w)).some(f => f.endsWith("/ret.meta")); i++) await sleep(10); // the runner outlives the wrapper
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true); expect(await exists(join(w.repo, "partial.txt"))).toBe(false);
  const next = await w.sh("echo free"); expect(next.stdout).toMatch(/free\n$/); // the lock is released
}, 60000);

it("tells acquire why a heavy run stays local", async () => {
  const bb = 'case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac';
  expect((await run(bb, 'true', '', ['--local', '--local-reason', 'canvas-replay'])).log)
    .toContain('--place local --local --local-reason canvas-replay');
  expect((await run(bb, 'true', '', ['--local', '--pool', 'local-model'])).log).not.toContain('--why');
  expect((await run(bb, 'true')).log).not.toContain('--why');
  const w = await world();
  const wrapper = join(import.meta.dirname, "slots-run.sh");
  const outside = await runSh([wrapper, "--est", "1m", "--job", "t", "--", "cat", "/etc/hosts"], { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(outside.status, outside.stderr).toBe(0);
  const notGit = await runSh([wrapper, "--local", "--est", "1m", "--job", "t", "--", "true"], { cwd: w.dir, env: w.env(), encoding: "utf8" });
  expect(notGit.status, notGit.stderr).toBe(0);
  const log = await w.log();
  expect(log).toContain("--place local --why outside-path");
  expect(log).toContain("--place local --local --why not-git");
});

it.each([
  ["command in thread storage", "storage", "command"],
  ["argument in thread storage", "storage", "argument"],
  ["command in another checkout", "clone", "command"],
  ["named argument in another checkout", "clone", "named"],
  ["command under /tmp", "tmp", "command"],
  ["argument under /tmp", "tmp", "argument"],
  ["relative command outside the worktree", "storage", "relative"],
  ["argument through a symlink outside the worktree", "storage", "link"],
  ["parent directory argument with trailing slash", "storage", "parent-slash"],
  ["symlink directory argument with trailing slash", "storage", "link-slash"],
] as const)("forces local for an outside-worktree %s without --git", async (_label, location, form) => {
  const w = await world();
  const outside = location === "tmp" ? await mkdtemp("/tmp/slots-fallback-") : join(w.dir, location);
  if (location === "tmp") dirs.push(outside);
  else await mkdir(outside);
  if (location === "clone") execFileSync("git", ["init", "-q", outside]);
  const script = "#!/bin/sh\nprintf 'outside ran\\n'\n";
  const file = join(outside, "execute=me.sh");
  await writeFile(file, script, { mode: 0o755 });
  if (form === "link" || form === "link-slash") await symlink(outside, join(w.repo, "link"));
  const command = form === "command" ? [file]
    : form === "relative" ? ["../storage/execute=me.sh"]
    : form === "named" ? ["sh", "-c", 'cat "${1#--input=}"', "sh", `--input=${file}`]
    : form === "parent-slash" ? ["sh", "-c", 'cat "$1/storage/execute=me.sh"', "sh", "../"]
    : form === "link-slash" ? ["sh", "-c", 'cat "$1/execute=me.sh"', "sh", "link/"]
    : ["cat", form === "link" ? "./link/execute=me.sh" : file];
  const wrapper = join(import.meta.dirname, "slots-run.sh");
  const result = await runSh([wrapper, "--local", "--local-reason", "free text", "--job", "test", "--est", "1m", "--", ...command], {
    cwd: w.repo, env: w.env(), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(form === "command" || form === "relative" ? "outside ran\n" : script);
  expect(result.stderr).toContain("Ignored --local");
  expect(result.stderr).toContain("outside the worktree");
  const log = await w.log();
  expect(log).toContain("--why outside-path");
  expect(log).not.toMatch(/terminal run|file write/);
});

it.each(["./pkg/run.sh", "./run-link.sh"])("keeps the worktree executable %s eligible for remote placement", async command => {
  const w = await world({ "pkg/run.sh": "#!/bin/sh\nprintf 'inside\\n'\n" });
  await chmod(join(w.repo, "pkg/run.sh"), 0o755);
  await symlink("pkg/run.sh", join(w.repo, "run-link.sh"));
  const wrapper = join(import.meta.dirname, "slots-run.sh");
  const result = await runSh([wrapper, "--anywhere", "--job", "test", "--est", "1m", "--", command, "pkg/.."], {
    cwd: w.repo, env: w.env(), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("inside\n");
  expect(await w.log()).toContain(`--command-name ${command.split("/").at(-1)} `);
  expect(result.stderr).toContain("running on host_example");
  expect(await w.log()).not.toContain("--why outside-path");
});

it.each([
  ["BB_THREAD_STORAGE", "thread-storage"],
  ["TMPDIR", "temporary"],
])("reports the %s class through a symlink without disclosing a sh -c argument", async (variable, category) => {
  const w = await world();
  const storage = await realpath(w.dir);
  const target = join(storage, "root");
  const alias = join(storage, "alias");
  await mkdir(target);
  await symlink(target, alias);
  const path = join(target, "private-fixture.sh");
  await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const result = await runSh(w.args(`${path} marker`), {
    cwd: w.repo, env: w.env({ [variable]: alias }), encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  const log = await w.log();
  expect(log).toContain(`--path-trigger argument --path-class ${category}`);
  expect(log).toContain("--why outside-path");
  expect(log).not.toContain("private-fixture.sh");
  expect(log).not.toContain("marker");
  expect(result.stderr).not.toContain("private-fixture.sh");
});

it("names the abandoned remote use when it retries locally", async () => {
  const w = await world();
  const clock = await runSh(w.args(clockCommand, ["--check-docker-clock"]), {
    cwd: w.repo, encoding: "utf8", env: w.env({ CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: clockResult("clock-range 49000 101000") }),
  });
  expect(clock.status, clock.stderr).toBe(0);
  expect(await w.log()).toContain("--place local --why docker-clock --retry-of use-1");
  expect(await w.log()).toContain("slots done use-1 --outcome docker-clock");
  expect(await w.log()).toContain("slots done use-3 --outcome exit:0");
  const acquisitions = (await w.log()).split("\n").filter(line => line.startsWith("slots acquire"));
  expect(acquisitions).toHaveLength(2);
  expect(clock.stderr.match(/^slots-run: grant .*$/gm)).toEqual([
    "slots-run: grant use use-1 lease lease-2 host host_example",
    "slots-run: grant use use-3 lease lease-4 host host_local",
  ]);
  expect(acquisitions.every(line => line.includes("--command-name sh"))).toBe(true);
  expect(acquisitions.every(line => line.includes("--wrapper-version @SLOTS_WRAPPER_VERSION@"))).toBe(true);
  const unborn = join(w.dir, "unborn");
  execFileSync("git", ["init", "-q", unborn]);
  const setup = await runSh(w.args("true", ["--git"]), { cwd: unborn, env: w.env(), encoding: "utf8" });
  expect(setup.status, setup.stderr).toBe(0);
  expect(await w.log()).toContain("--place local --why setup-failed --retry-of use-1");
});

// --- Docker clock resync on the remote Colima VM, under the machine's clock hold ---
const MID = "0123456789abcdef0123456789abcdef", TOKEN = "abcdefghijklmnopqrstuvwx";
const exitWith = (code: number, output = "") => JSON.stringify({ observation: "exited", exitCode: code, output });
const resyncConfig = (value = "on") => JSON.stringify({ ok: true, data: { key: "dockerClockResync", value } });
async function resync(extra: Record<string, string> = {}) {
  const w = await world();
  const result = await runSh(w.args(clockCommand, ["--check-docker-clock"]), { cwd: w.repo, encoding: "utf8", env: w.env({
    CLOCK_CONFIG: clockConfig(), RESYNC_CONFIG: resyncConfig(), CLOCK_RESULT: clockResult("clock-range 62000 64000"), CLOCK_RESULT2: clockResult("clock-range -1000 1000"),
    IDENT_RESULT: clockResult(`colima-vm default ${MID}`), STEP_RESULT: exitWith(0), ...extra }) });
  const log = await w.log();
  return { result, log, ends: log.split("\n").filter(l => l.startsWith("slots clock end ")) };
}

it("steps the Colima clock once and runs remotely when the re-probe fits", async () => {
  const { result, log, ends } = await resync();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("remote\n");
  expect(result.stderr).toContain("stepped the Docker clock on host_example by -63000 µs");
  expect(log).toMatch(/slots acquire .*--place auto --clock-check/);
  expect(log).toContain(`slots clock step --use use-1 --profile default --machine-id ${MID} --json`);
  expect(log).toContain(`[ "$(cat /etc/machine-id)" = ${MID} ]`);
  expect(log).toContain(`closed.${TOKEN} ] || exit 75`);
  expect(log).toContain("t=$((n - 63000000))");
  expect(ends).toEqual(["slots clock end --use use-1 --result synced --step-state finished --before=62000,64000 --after=-1000,1000 --offset=63000 --json"]);
  expect(log.indexOf("slots clock step")).toBeLessThan(log.indexOf("date -u -s"));
  expect(log.indexOf("slots clock end")).toBeLessThan(log.indexOf("file write"));
});

it.each([
  ["re-probe still out", { CLOCK_RESULT2: clockResult("clock-range 30000 31000") }, "--result still-skewed --step-state finished --before=62000,64000 --after=30000,31000"],
  ["re-probe unknown", { CLOCK_RESULT2: clockResult("clock-unknown probe image unavailable") }, "--result failed --step-state finished --detail re-probe unknown: probe image unavailable"],
  ["sudo failure", { STEP_RESULT: exitWith(1, "sudo: a password is required") }, "--result failed --step-state finished --detail step failed with exit 1"],
  ["closed token", { STEP_RESULT: exitWith(75) }, "--result skipped --step-state finished --detail token closed"],
  ["no flock", { STEP_RESULT: exitWith(76) }, "--result failed --step-state finished --detail flock unavailable"],
  ["busy VM lock", { STEP_RESULT: exitWith(77) }, "--result failed --step-state finished --detail lock busy"],
  ["engine not Colima", { IDENT_RESULT: clockResult("clock-skip Docker is not Colima") }, "--result skipped --step-state none --detail Docker is not Colima"],
  ["no colima", { IDENT_RESULT: clockResult("clock-skip colima unavailable") }, "--result skipped --step-state none --detail colima unavailable"],
  ["resync off", { RESYNC_CONFIG: resyncConfig("off") }, "--result skipped --step-state none --detail resync off"],
  ["setting unreadable", { RESYNC_CONFIG: "" }, "--result skipped --step-state none --detail setting unavailable"],
  ["step refused", { CLOCK_STEP: JSON.stringify({ ok: true, data: { kind: "refused", reason: "another run on this machine may be running" } }) }, "--result skipped --step-state none --detail step refused another run on this machine may be running"],
  ["hold busy", { CLOCK_BEGIN: JSON.stringify({ ok: true, data: { kind: "wait" } }) }, "--result skipped --step-state none --detail hold busy"],
  ["first probe unknown", { CLOCK_RESULT: clockResult("clock-unknown probe image unavailable") }, "--result skipped --step-state none --detail first probe unknown: probe image unavailable"],
] as const)("keeps the run local after %s and records why", async (_case, extra, recorded) => {
  const { result, log, ends } = await resync(extra);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("local\n");
  expect(ends).toHaveLength(1);
  expect(ends[0]).toContain(recorded);
  expect(log).toContain("--place local --why docker-clock --retry-of use-1");
  if (!["re-probe still out", "re-probe unknown", "sudo failure", "closed token", "no flock", "busy VM lock"].includes(_case)) expect(log).not.toContain("date -u -s");
});

it.each([
  ["closed on the first try", { CLOSE_RESULT: exitWith(0, `closed ${TOKEN}\n`) }, "fenced", 1],
  ["closed on the second try", { CLOSE_RESULT: exitWith(77), CLOSE_RESULT2: exitWith(0, `noise\nclosed ${TOKEN}\n`) }, "fenced", 2],
  ["exit 0 without the closed line", { CLOSE_RESULT: exitWith(0, "done\n") }, "unknown", 2],
  ["never closed", { CLOSE_RESULT: JSON.stringify({ observation: "timed-out", exitCode: null }) }, "unknown", 2],
] as const)("fences a step whose end is unknown: %s", async (_case, extra, state, closes) => {
  const { result, log, ends } = await resync({ STEP_RESULT: JSON.stringify({ observation: "timed-out", exitCode: null }), ...extra });
  expect(result.stdout).toBe("local\n");
  expect(ends).toEqual([expect.stringContaining(`--result failed --step-state ${state}`)]);
  expect(log.split("\n").filter(l => l.startsWith("terminal run ") && l.includes("echo closed"))).toHaveLength(closes);
});

it("closes an unconfirmed token in the stored VM before its own check, or stays local", async () => {
  const other = "fedcba9876543210fedcba9876543210", old = "zzzzzzzzzzzzzzzzzzzzzzzz";
  const confirm = JSON.stringify({ ok: true, data: { kind: "confirm", token: old, profile: "other", machineId: other } });
  const closed = await resync({ CLOCK_BEGIN: confirm, CLOCK_BEGIN2: JSON.stringify({ ok: true, data: { kind: "held", token: TOKEN, canStep: true } }), CLOSE_RESULT: exitWith(0, `closed ${old}\n`), CLOCK_RESULT: clockResult("clock-range -1000 1000") });
  expect(closed.result.stdout).toBe("remote\n");
  const close = closed.log.split("\n").find(l => l.includes("echo closed"))!;
  expect(close).toContain(" sh other ");
  expect(close).toContain(`= ${other} ]`);
  expect(close).toContain(`closed.${old}`);
  expect(closed.log).toContain(`slots clock confirm --use use-1 --token ${old} --json`);
  expect(closed.ends).toEqual(["slots clock end --use use-1 --result in-range --step-state none --before=-1000,1000 --json"]);
  const stuck = await resync({ CLOCK_BEGIN: confirm, CLOSE_RESULT: exitWith(79) });
  expect(stuck.result.stdout).toBe("local\n");
  expect(stuck.ends).toEqual([`slots clock end --use use-1 --result failed --step-state none --detail could not close token ${old} --json`]);
  expect(stuck.log).not.toContain("slots clock confirm");
});

it("keeps the run local when the clock check cannot be recorded", async () => {
  const { result, ends } = await resync({ CLOCK_RESULT: clockResult("clock-range -1000 1000"), CLOCK_END_FAIL: "1" });
  expect(result.stdout).toBe("local\n");
  expect(result.stderr).toContain("could not record the Docker clock check");
  expect(ends).toHaveLength(3);
});

const hasFlock = spawnSync("sh", ["-c", "command -v flock"]).status === 0;
it.skipIf(!hasFlock)("fences clock steps in the VM with its lock and a token marker that is never removed", async () => {
  const text = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
  const template = (name: string) => new RegExp(`^${name}='(.*)'$`, "m").exec(text)![1];
  const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-vm-"))); dirs.push(dir);
  const state = join(dir, "state"), mid = join(dir, "machine-id"), bin = join(dir, "bin"), sets = join(dir, "sets"), pause = join(dir, "paused");
  await mkdir(bin); await writeFile(mid, MID + "\n"); await writeFile(sets, "");
  // A fake date: reading time can pause while the step holds the VM lock; setting it is recorded instead of applied.
  await writeFile(join(bin, "date"), `#!/bin/sh\ncase "$1" in +%s%N) if [ -n "$PAUSE" ]; then : > "$PAUSE"; sleep 2; fi; echo 1700000000000000000 ;; -u) echo "$3" >> "$SETS" ;; esac\n`); await chmod(join(bin, "date"), 0o755);
  const script = (name: string, token = TOKEN) => template(name).replaceAll("/var/lib/bb-slots", state).replaceAll(" /var/lib ", ` ${dir} `).replaceAll("/etc/machine-id", mid).replaceAll("-w 20", "-w 1")
    .replaceAll("__TOKEN__", token).replaceAll("__MID__", MID).replaceAll("__OFFSET__", "63000000");
  const env = (extra: Record<string, string> = {}) => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, SETS: sets, ...extra });
  const run = (name: string, token = TOKEN, extra: Record<string, string> = {}) => runSh(["-c", script(name, token)], { env: env(extra), encoding: "utf8" });
  const stepped = async () => (await readFile(sets, "utf8")).split("\n").filter(Boolean).length;
  expect((await run("CLOCK_VM_STEP")).status).toBe(0);
  expect(await readFile(sets, "utf8")).toBe("@1699999999.937000000\n");
  // A step paused after its check, still holding the lock, keeps the close from taking it.
  const paused = launch(["-c", script("CLOCK_VM_STEP")], { env: env({ PAUSE: pause }), stdio: "ignore" });
  await waitFor(pause);
  const blocked = await run("CLOCK_VM_CLOSE");
  expect(blocked.status).toBe(77); expect(blocked.stdout).not.toContain("closed");
  // The in-flight step finishes its date before any close can pass.
  expect(await exited(paused)).toBe(0);
  expect(await stepped()).toBe(2);
  const closed = await run("CLOCK_VM_CLOSE");
  expect(closed.status).toBe(0); expect(closed.stdout.trim().split("\n").at(-1)).toBe(`closed ${TOKEN}`);
  // Every later step of the closed token leaves the clock alone, however long it was delayed.
  const before = await stepped();
  expect((await run("CLOCK_VM_STEP")).status).toBe(75);
  const yearAgo = new Date(Date.now() - 366 * 86_400_000);
  await utimes(join(state, `closed.${TOKEN}`), yearAgo, yearAgo); await utimes(join(state, "clock.lock"), yearAgo, yearAgo);
  expect((await run("CLOCK_VM_STEP")).status).toBe(75);
  expect(await stepped()).toBe(before);
  // Another VM: neither the step nor the close acts.
  await writeFile(mid, "fedcba9876543210fedcba9876543210\n");
  expect((await run("CLOCK_VM_STEP", "yyyyyyyyyyyyyyyyyyyyyyyy")).status).toBe(79);
  expect((await run("CLOCK_VM_CLOSE", "yyyyyyyyyyyyyyyyyyyyyyyy")).status).toBe(79);
  await writeFile(mid, MID + "\n");
  // The close makes the marker and both directory entries durable, and a failed sync is no close.
  const syncBin = join(dir, "sync-bin"), synced = join(dir, "synced");
  await mkdir(syncBin); await writeFile(join(syncBin, "sync"), `#!/bin/sh\necho "$*" >> "${synced}"\nexit \${SYNC_EXIT:-0}\n`); await chmod(join(syncBin, "sync"), 0o755);
  const recorded = await run("CLOCK_VM_CLOSE", "wwwwwwwwwwwwwwwwwwwwwwww", { PATH: `${syncBin}:${bin}:${process.env.PATH}` });
  expect(recorded.status).toBe(0);
  expect(await readFile(synced, "utf8")).toBe(`${join(state, "closed.wwwwwwwwwwwwwwwwwwwwwwww")} ${state} ${dir}\n`);
  const failedSync = await run("CLOCK_VM_CLOSE", "vvvvvvvvvvvvvvvvvvvvvvvv", { PATH: `${syncBin}:${bin}:${process.env.PATH}`, SYNC_EXIT: "1" });
  expect(failedSync.status).toBe(78); expect(failedSync.stdout).not.toContain("closed");
  // A marker that cannot be written is no close.
  await chmod(state, 0o555);
  try {
    const readOnly = await run("CLOCK_VM_CLOSE", "xxxxxxxxxxxxxxxxxxxxxxxx");
    expect(readOnly.status).toBe(78); expect(readOnly.stdout).not.toContain("closed");
  } finally { await chmod(state, 0o755); }
});

// --- setup-failed names the preparation phase that failed ---
const doneLines = (log: string) => log.split("\n").filter(line => line.startsWith("slots done "));
/** A tool that fails or acts only inside the other machine's runner (HOME is the fake one there); the wrapper itself runs the real tool. */
async function shim(w: Awaited<ReturnType<typeof world>>, tool: string, body: string) {
  const real = execFileSync("which", [tool], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, tool), `#!/bin/sh\nif [ "$HOME" = "$FAKE_HOME" ]; then\n${body}\nfi\nexec "${real}" "$@"\n`, { mode: 0o755 });
}
it.each([
  ["mirror-init", "creating the mirror", async (w: Awaited<ReturnType<typeof world>>) => shim(w, "mkdir", 'case "$*" in "-p "*"/.bb-slots/work/"*) exit 1 ;; esac')],
  ["mirror-init", "a lock that never frees", async (w: Awaited<ReturnType<typeof world>>) => { await mkdir(`${w.mirror}-git.lock`, { recursive: true }); await shim(w, "sleep", "exit 0"); }],
  ["mirror-unpack", "unpacking", async (w: Awaited<ReturnType<typeof world>>) => shim(w, "tar", 'case "$1" in xzf) exit 1 ;; esac')],
  ["mirror-unpack", "a stop signal while preparing", async (w: Awaited<ReturnType<typeof world>>) => shim(w, "tar", 'case "$1" in tzf) kill -TERM $PPID ;; esac')],
  ["dependencies", "installing dependencies", async (w: Awaited<ReturnType<typeof world>>) => { await writeFile(join(w.repo, "package-lock.json"), "{}"); await shim(w, "npm", "exit 1"); }],
  ["mirror-index", "indexing the mirror", async (w: Awaited<ReturnType<typeof world>>) => { await mkdir(join(`${w.mirror}-git.snap`, "keep"), { recursive: true }); }],
  ["git-verify", "verifying Git", async (w: Awaited<ReturnType<typeof world>>) => shim(w, "git", 'case " $* " in *" rev-list --parents -n 1 HEAD "*) echo mismatch; exit 0 ;; esac')],
  ["remote-cwd", "entering the command directory", async (w: Awaited<ReturnType<typeof world>>) => shim(w, "mkdir", 'case "$*" in "-p "*/.) exit 1 ;; esac')],
])("records %s when the runner fails while %s and retries locally", async (step, _label, arrange) => {
  const w = await world();
  await arrange(w);
  const result = await runSh(w.args("echo ran; exit 7", ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8", timeout: 60000 });
  expect(result.status, result.stderr + result.stdout).toBe(7);
  expect(result.stderr).toContain("retrying locally");
  const log = await w.log();
  const error = ({ "a lock that never frees": "mirror-locked", "unpacking": "unpack-failed", "installing dependencies": "dependency-install" } as Record<string, string>)[_label];
  expect(doneLines(log)).toEqual([`slots done use-1 --outcome setup-failed --setup-step ${step}${error ? ` --setup-error ${error}` : ""}`, "slots done use-1 --outcome exit:7"]);
  expect(log).toContain("--place local --why setup-failed --retry-of use-1");
}, 90000); // a lock that never frees makes the runner try its takeover on each of its 600 waits before it gives up

it("never records a setup step for a command that exits 69", async () => {
  const w = await world();
  const result = await runSh(w.args("exit 69", ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(doneLines(await w.log())).toEqual(["slots done use-1 --outcome exit:69"]);
});

it.each([
  ["scrollback", { TARGET_SCROLL: "1" }],
  ["terminal output", { TARGET_DIRECT: "1" }],
] as const)("reads the setup step strictly from the %s marker", async (_path, mode) => {
  const dones = async (stepText: string | undefined, targeted: boolean) => {
    const w = await world();
    const env = w.env({ ...(targeted ? { TARGET_GRANT: targetGrant() } : {}), ...mode, ...(stepText === undefined ? {} : { TARGET_SCROLL_STEP: stepText }) });
    const args = targeted ? targetArgs(w, "echo ran; exit 7", "host_example", ["--git"]) : w.args("echo ran; exit 7", ["--git"]);
    const result = await runSh(args, { cwd: w.repo, env, encoding: "utf8" });
    return { result, dones: doneLines(await w.log()) };
  };
  for (const targeted of [true, false]) {
    const prefix = "slots done use-" + (targeted ? "11" : "1") + " --outcome setup-failed";
    for (const [text, expected] of [["archive", " --setup-step archive"], ["remote-cwd", " --setup-step remote-cwd"], [undefined, ""], ["", ""], ["mirror-init extra", ""], ["not-a-step", ""], ["ARCHIVE", ""]] as const) {
      const { result, dones: lines } = await dones(text, targeted);
      expect(lines[0], `${targeted} ${text}`).toBe(prefix + expected);
      expect(result.status).toBe(targeted ? 69 : 7);
      expect(lines).toHaveLength(targeted ? 1 : 2);
    }
  }
}, 120000);

it("repeats a done once without the step flag when the flagged done fails", async () => {
  const w = await world();
  await rm(join(w.repo, ".git", "refs", "heads"), { recursive: true }); await mkdir(join(w.repo, ".git", "refs", "heads"));
  const result = await runSh(targetArgs(w, "echo no", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), DONE_STEP_FAIL: "1" }), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(doneLines(await w.log())).toEqual(["slots done use-11 --outcome setup-failed --setup-step git-snapshot", "slots done use-11 --outcome setup-failed"]);
});

it("does not repeat a done that timed out", async () => {
  const w = await world();
  await rm(join(w.repo, ".git", "refs", "heads"), { recursive: true }); await mkdir(join(w.repo, ".git", "refs", "heads"));
  const started = Date.now();
  const result = await runSh(targetArgs(w, "echo no", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), DONE_STEP_HANG: "1" }), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(Date.now() - started).toBeLessThan(15000);
  expect(doneLines(await w.log())).toEqual(["slots done use-11 --outcome setup-failed --setup-step git-snapshot"]);
});

// --- The fixture harness itself ---
it("returns the exit status and output of a fixture unchanged", async () => {
  const r = await runSh(["-c", "echo out; echo err >&2; exit 3"], { input: "ignored" });
  expect(r).toMatchObject({ status: 3, stdout: "out\n", stderr: "err\n" });
});
it.each(["hangs", "exits early"])("leaves no fixture process behind when a fixture %s with a stdout holder that ignores TERM and a detached group", async mode => {
  const dir = await mkdtemp(join(tmpdir(), "slots-reap-")); dirs.push(dir);
  const pids = join(dir, "pids");
  const script = [
    // The stdout holder: an exec'd helper records its own pid (`$$` of a bare subshell would be its parent's), ignores TERM, keeps stdout open.
    `(trap '' TERM; exec sh -c 'echo "holder $$" >> "$PIDS"; exec sleep 120') &`,
    // A descendant that moves to its own process group, registering itself before its useful command.
    `(trap '' TERM; perl -e 'setpgrp(0, 0); open(my $f, ">>", $ENV{SLOTS_TEST_REG}) or die; print $f "$$ ", getpgrp(), "\\n"; close $f; open($f, ">>", $ENV{PIDS}) or die; print $f "detached $$\\n"; close $f; exec "sleep", "120"') &`,
    mode === "hangs" ? "wait" : "sleep 0.3",
  ].join("\n");
  const started = Date.now();
  const options = { env: { ...process.env, PIDS: pids }, timeout: 1500 };
  if (mode === "hangs") await expect(runSh(["-c", script], options)).rejects.toThrow(/still running/);
  else expect((await runSh(["-c", script], options)).status).toBe(0);
  expect(Date.now() - started).toBeLessThan(8000);
  const [child, reg] = [...fixtures].at(-1)!;
  const registeredGroups = (await registered(reg)).map(r => r.pgid);
  const recorded = Object.fromEntries((await readFile(pids, "utf8")).trim().split("\n").map(line => { const [name, pid] = line.split(" "); return [name, Number(pid)]; }));
  // Three distinct identities: the fixture root, the stdout holder, the detached process.
  expect(Object.keys(recorded).sort()).toEqual(["detached", "holder"]);
  expect(new Set([child.pid, recorded.holder, recorded.detached]).size).toBe(3);
  expect(registeredGroups).toEqual([recorded.detached]);
  for (const pgid of [child.pid!, ...registeredGroups]) expect(await esrch(-pgid)).toBe("ESRCH");
  expect(await esrch(recorded.holder)).toBe("ESRCH"); expect(await esrch(recorded.detached)).toBe("ESRCH");
});
// The real runner moves the command into its own group; once the command and the runner have exited, a daemon it left behind
// is found only through the group the fake terminal registered before the command started.
it.each(["ps", "no ps", "hung ps"])("reaps a daemon left in the runner's command group after the root exited (%s)", async mode => {
  const w = await world();
  const holder = join(w.dir, "holder"), fake = join(w.dir, "fake-ps");
  const saved = { psBin, psTimeoutMs };
  if (mode === "no ps") psBin = join(w.dir, "missing-ps");
  if (mode === "hung ps") { await writeFile(fake, "#!/bin/sh\nexec sleep 120\n"); await chmod(fake, 0o755); psBin = fake; psTimeoutMs = 300; }
  try {
    const r = await w.sh(`(trap '' TERM; exec sh -c 'echo "$$" > "${holder}"; exec sleep 120' >/dev/null 2>&1 &); ${boundedWait(holder, { predicate: "-s" })}`);
    expect(r.status, r.stderr).toBe(0);
    const [child, reg] = [...fixtures].at(-1)!, pid = Number((await readFile(holder, "utf8")).trim());
    expect(groupAlive(child.pid!)).toBe(false); // the root group is gone ...
    expect(() => process.kill(pid, 0)).not.toThrow(); // ... and the daemon is not
    const [group] = (await registered(reg)).map(x => x.pgid);
    expect(group).not.toBe(child.pid); expect(group).toBeGreaterThan(0); expect(pid).not.toBe(group);
    const started = Date.now();
    await reapFixtures();
    expect(Date.now() - started).toBeLessThan(6000);
    expect(await esrch(pid)).toBe("ESRCH"); expect(await esrch(-group)).toBe("ESRCH");
  } finally { psBin = saved.psBin; psTimeoutMs = saved.psTimeoutMs; }
});

// --- Carried inputs: `--git --input <path>` (the fake bb runs the real runner with a separate HOME) ---
const INPUT_ON = '{"ok":true,"data":{"values":{"inputTransport":"on","inputRoots":""}}}';
async function inputWorld(config = INPUT_ON) {
  const w = await world();
  const storage = join(w.dir, "thread-storage", "thr_example"), exports = join(storage, "slots-inputs");
  await mkdir(exports, { recursive: true });
  // The server names where it keeps this thread storage; BOUND_STORAGE overrides it, and "" means it could not say.
  const bind = (text: string, bound: string) => bound === "" ? text : text.replace('"data":{', `"data":{"threadStorage":${JSON.stringify(bound)},`);
  const env = (extra: Record<string, string> = {}) => { const { BOUND_STORAGE, INPUT_CONFIG, ...rest } = extra; return w.env({ BB_THREAD_STORAGE: storage, BB_THREAD_ID: "thr_example", ...rest, INPUT_CONFIG: bind(INPUT_CONFIG ?? config, BOUND_STORAGE ?? storage) }); };
  const run = (inputs: string[], command: string[], extra: Record<string, string> = {}, options: string[] = []) => runSh(
    [join(import.meta.dirname, "slots-run.sh"), ...(options.includes("--target-host") ? [] : ["--anywhere"]), "--git", ...inputs.flatMap(input => ["--input", input]), ...options, "--est", "1m", "--job", "t", "--", ...command],
    { cwd: w.repo, env: env(extra), encoding: "utf8", timeout: 60000 });
  const staged = join(w.home, ".bb-slots", "input-staging");
  const put = async (name: string, text: string, mode = 0o644) => { const file = join(exports, name); await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, text, { mode }); await chmod(file, mode); return file; };
  return { ...w, storage, exports, env, run, staged, put };
}
const tree = async (dir: string): Promise<string[]> => (await readdir(dir, { recursive: true })).sort();
const hasLog = (log: string, text: string) => log.split("\n").some(line => line.includes(text));

it("refuses an expired input archive on the machine like any other part of the upload, before the input copy is made", async () => {
  const w = await inputWorld();
  const file = await w.put("data/a.txt", "carried\n");
  const result = await w.run([file], ["cat", file], { STALE_INPUT: "1" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("older than 120 minutes"); expect(result.stdout).toContain("carried\n"); expect(result.stderr).toContain("retrying locally");
  expect(await exists(join(w.staged, "use-1"))).toBe(false); // the per-use input copy was never started
  expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
});
it("carries a declared file to the other machine, records it before the first remote write and leaves the original alone", async () => {
  const w = await inputWorld();
  const file = await w.put("data/a.txt", "carried\n");
  const result = await w.run([file], ["cat", file]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("carried\n");
  expect(result.stderr).toContain("carrying 1 read-only input file(s), 8 bytes, to host_example; writes to the copy are not returned, so write results in the worktree");
  const log = await w.log();
  expect(log).not.toContain("--why outside-path");
  expect(log).toContain("slots input --use use-1 --event staged --files 1 --bytes 8 --class thread-storage");
  expect(log.indexOf("--event staged")).toBeLessThan(log.indexOf("/input.b64"));
  expect(log.indexOf("/input.b64")).toBeLessThan(log.indexOf("terminal run"));
  expect(await readFile(file, "utf8")).toBe("carried\n");
  // The copy is left for Slots to remove after the use; the runner wrote its owner and manifest first.
  const copy = join(w.staged, "use-1");
  expect(await tree(copy)).toEqual(expect.arrayContaining(["manifest", "owner", "in/0/a.txt"]));
  expect(await readFile(join(copy, "owner"), "utf8")).toBe("use=use-1\nlease=lease-2\n");
  expect((await readdir(w.dir)).filter(name => name.startsWith("bb-slots-u-"))).toEqual([]);
});

it("rewrites the script, a nested path and an option value to one export of the declared folder, counting each file once", async () => {
  const w = await inputWorld();
  const script = await w.put("job/run.sh", '#!/bin/sh\ncat "${1#--data=}" "$2"\n', 0o755);
  const data = await w.put("job/data/x.txt", "x\n"), other = await w.put("job/data/y.txt", "y\n");
  const job = join(w.exports, "job");
  const result = await w.run([job, data], [script, `--data=${data}`, other]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("x\ny\n");
  expect(hasLog(await w.log(), "slots input --use use-1 --event staged --files 3 --bytes")).toBe(true);
  expect(await tree(join(w.staged, "use-1", "in"))).toEqual(["0", "0/job", "0/job/data", "0/job/data/x.txt", "0/job/data/y.txt", "0/job/run.sh"]);
  expect(hasLog(await w.log(), "terminal run")).toBe(true);
});

it("holds the input lock for the command, and a cleaner removes the copy only once nothing holds it", async () => {
  const w = await inputWorld();
  const probe = await w.put("probe.sh", '#!/bin/sh\nperl -e \'use Fcntl ":flock"; open(F, ">>", $ARGV[0]) or exit 2; exit(flock(F, LOCK_EX | LOCK_NB) ? 0 : 1)\' "$HOME/.bb-slots/input-staging/use-1.lock" && echo free || echo held\n', 0o755);
  const result = await w.run([probe], [probe]);
  expect(result.stdout).toBe("held\n");
  const { cleanInput } = await import("./input-cleaner.js");
  expect(await cleanInput("use-1", w.home)).toBe("removed");
  expect(await readdir(w.staged)).toEqual(["use-1.lock"]); // the lock file stays, fenced
  expect(await cleanInput("use-1", w.home)).toBe("absent");
});

it("discards a write into the input copy with a warning and an audit event, and still returns the worktree result and exit status", async () => {
  const w = await inputWorld();
  const script = await w.put("job/w.sh", '#!/bin/sh\necho changed > "$1/new.txt"\nmkdir -p out; echo result > out/result.txt\nexit 7\n', 0o755);
  const job = join(w.exports, "job");
  const result = await w.run([job], [script, job]);
  expect(result.status, result.stderr).toBe(7);
  expect(result.stderr).toContain("Input changed on host_example; changes discarded. Write results to the worktree");
  expect(hasLog(await w.log(), "slots input --use use-1 --event modified-discarded")).toBe(true);
  expect(await w.read("out/result.txt")).toBe("result\n");
  expect(await tree(job)).toEqual(["w.sh"]);
  expect(await readFile(script, "utf8")).toContain("changed");
});

it.each([
  ["a changed file", '#!/bin/sh\necho more >> "$1/a.txt"\n'],
  ["a deleted file", '#!/bin/sh\nrm "$1/a.txt"\n'],
  ["a changed mode", '#!/bin/sh\nchmod 600 "$1/a.txt"\n'],
  ["a new folder", '#!/bin/sh\nmkdir "$1/empty"\n'],
  ["a file replaced by a link", '#!/bin/sh\nrm "$1/a.txt"; ln -s /etc/hosts "$1/a.txt"\n'],
])("notices %s in the input copy", async (_name, body) => {
  const w = await inputWorld();
  await w.put("job/a.txt", "a\n");
  const script = await w.put("job/run.sh", body, 0o755);
  const job = join(w.exports, "job");
  const result = await w.run([job], [script, job]);
  expect(result.stderr).toContain("Input changed on host_example");
  expect(hasLog(await w.log(), "--event modified-discarded")).toBe(true);
});

it("says the preservation of a change is unknown when the comparison cannot finish", async () => {
  const w = await inputWorld();
  const script = await w.put("job/run.sh", '#!/bin/sh\nrm "$HOME/.bb-slots/input-staging/use-1/manifest"\n', 0o755);
  const job = join(w.exports, "job");
  const result = await w.run([job], [script, job]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("could not confirm whether the command changed the input copy on host_example");
  expect(hasLog(await w.log(), "--event check-unknown")).toBe(true);
});

const refusals: [string, string, (w: Awaited<ReturnType<typeof inputWorld>>) => Promise<{ inputs: string[]; command: string[]; env?: Record<string, string> }>][] = [
  ["credential", "a secret-like name", async w => { const file = await w.put("job/my-token.txt", "t\n"); return { inputs: [file], command: ["cat", file] }; }],
  ["credential", "a key file", async w => { const file = await w.put("job/server.pem", "k\n"); return { inputs: [join(w.exports, "job")], command: ["cat", file] }; }],
  ["symlink", "a link inside the folder", async w => { await w.put("job/a.txt", "a\n"); await symlink("/etc/hosts", join(w.exports, "job", "link")); return { inputs: [join(w.exports, "job")], command: ["ls", join(w.exports, "job")] }; }],
  ["not-export", "a file outside every export root", async w => { const file = join(w.dir, "elsewhere.txt"); await writeFile(file, "e\n"); return { inputs: [file], command: ["cat", file] }; }],
  ["limit", "more files than the limit", async w => { await w.put("job/a.txt", "a\n"); await w.put("job/b.txt", "b\n"); return { inputs: [join(w.exports, "job")], command: ["ls", join(w.exports, "job")], env: { SLOTS_RUN_INPUT_MAX_FILES: "1" } }; }],
  ["shell-string", "a path inside a shell string", async w => { const file = await w.put("a.txt", "a\n"); return { inputs: [file], command: ["sh", "-c", `cat ${file}`] }; }],
  ["output", "a report not written yet under a declared folder", async w => { await w.put("job/a.txt", "a\n"); const report = join(w.exports, "job", "new-report.json"); await writeFile(join(w.repo, "tool.sh"), 'echo "$@"\n'); return { inputs: [join(w.exports, "job")], command: ["sh", "tool.sh", `--output=${report}`] }; }],
  ["output", "a report after a separate option, not written yet", async w => { await w.put("job/a.txt", "a\n"); const report = join(w.exports, "job", "out", "r.json"); return { inputs: [join(w.exports, "job")], command: ["echo", "-o", report] }; }],
  ["output", "an exact absent child of a declared folder", async w => { await w.put("job/a.txt", "a\n"); const report = join(w.exports, "job", "new-report.json"); return { inputs: [join(w.exports, "job")], command: ["echo", report] }; }],
  ["output", "an absent child as an option value", async w => { await w.put("job/a.txt", "a\n"); const report = join(w.exports, "job", "sub", "new.json"); return { inputs: [join(w.exports, "job")], command: ["echo", `--target=${report}`] }; }],
  ["shell-string", "a path inside env sh -c", async w => { const file = await w.put("a.txt", "a\n"); return { inputs: [file], command: ["env", "sh", "-c", `cat ${file}`] }; }],
  ["shell-string", "a path inside a node -e string", async w => { const file = await w.put("a.txt", "a\n"); return { inputs: [file], command: ["node", "-e", `process.stdout.write(require("fs").readFileSync("${file}", "utf8"))`] }; }],
  ["shell-string", "a path inside a python3 -c string", async w => { const file = await w.put("a.txt", "a\n"); return { inputs: [file], command: ["python3", "-c", `print(open("${file}").read(), end="")`] }; }],
  ["shell-string", "a path glued to a flag", async w => { const file = await w.put("job/a.txt", "a\n"); return { inputs: [join(w.exports, "job")], command: ["echo", `-I${join(w.exports, "job")}`] }; }],
  ["shell-string", "a path in a joined list", async w => { const file = await w.put("job/a.txt", "a\n"); return { inputs: [join(w.exports, "job")], command: ["echo", `--path=/usr/bin:${join(w.exports, "job")}`] }; }],
  ["output", "an output option", async w => { const file = await w.put("report.txt", "r\n"); await writeFile(join(w.repo, "tool.sh"), 'echo "$@"\n'); return { inputs: [file], command: ["sh", "tool.sh", `--output=${file}`] }; }],
  ["unsafe-source", "a hidden file", async w => { const file = await w.put(".hidden", "h\n"); return { inputs: [file], command: ["cat", file] }; }],
  ["unsafe-source", "a missing path", async w => { const file = join(w.exports, "missing.txt"); return { inputs: [file], command: ["cat", file] }; }],
];
it.each(refusals)("refuses %s (%s): local run with its arguments unchanged, a named reason, and nothing sent", async (reason, _name, build) => {
  const w = await inputWorld();
  const { inputs, command, env } = await build(w);
  const result = await w.run(inputs, command, env);
  expect(result.stderr).toContain(`--input not carried (${reason})`);
  expect(result.stderr).toContain("keeping local because a command or argument names a path outside the worktree");
  const log = await w.log();
  expect(log).toContain("--place local --why outside-path");
  expect(log).not.toMatch(/file write|terminal run|--event staged/);
  expect(hasLog(log, `slots input --use use-1 --event refused --reason ${reason}`)).toBe(true);
  expect(await exists(w.staged)).toBe(false);
  if (reason === "output") expect(result.stdout).toContain(command[command.length - 1]); // the original arguments reached the local run
  if (reason === "shell-string") expect(result.stdout).toBe(command[0] === "echo" ? `${command.slice(1).join(" ")}\n` : "a\n");
});

it("refuses an absent report under a declared folder before acquiring when the target is explicit", async () => {
  const w = await inputWorld();
  await w.put("job/a.txt", "a\n");
  const report = join(w.exports, "job", "new-report.json");
  const result = await w.run([join(w.exports, "job")], ["echo", `--report=${report}`], {}, ["--target-host", "host_example"]);
  expect(result.status).toBe(69);
  expect(result.stderr).toContain("(output)");
  expect(await w.log()).not.toContain("slots acquire");
});

it("still rewrites an exact argument, the executable and an option value of a declared folder", async () => {
  const w = await inputWorld();
  const script = await w.put("job/run.sh", '#!/bin/sh\ncat "${1#--file=}" "$2"\n', 0o755);
  const a = await w.put("job/a.txt", "a\n"), b = await w.put("job/sub/b.txt", "b\n");
  const result = await w.run([join(w.exports, "job")], [script, `--file=${a}`, b]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("a\nb\n");
});

it("carries an empty declared folder: the same files count at the check, the server record, the staged copy and the cleanup", async () => {
  const w = await inputWorld();
  await mkdir(join(w.exports, "empty"));
  const result = await w.run([join(w.exports, "empty")], ["ls", join(w.exports, "empty")]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
  expect(hasLog(await w.log(), "slots input --use use-1 --event staged --files 0 --bytes 0")).toBe(true);
  expect(await tree(join(w.staged, "use-1", "in"))).toEqual(["0", "0/empty"]);
  const { cleanInput } = await import("./input-cleaner.js");
  expect(await cleanInput("use-1", w.home)).toBe("removed");
});

it("accepts the thread storage under a linked ancestor, and still refuses a link below the export root", async () => {
  const w = await inputWorld();
  const alias = join(w.dir, "alias"); await symlink(join(w.dir, "thread-storage"), alias);
  const file = await w.put("a.txt", "a\n");
  const viaAlias = join(alias, "thr_example", "slots-inputs", "a.txt");
  const result = await w.run([viaAlias], ["cat", viaAlias], { BB_THREAD_STORAGE: join(alias, "thr_example") });
  expect(result.stdout, result.stderr).toBe("a\n");
  expect(hasLog(await w.log(), "--event staged --files 1 --bytes 2 --class thread-storage")).toBe(true);
  // the real spelling works with the aliased storage variable as well
  await rm(w.staged, { recursive: true, force: true }); // the fixture numbers its uses from 1 on every run
  const again = await w.run([file], ["cat", file], { BB_THREAD_STORAGE: join(alias, "thr_example") });
  expect(again.stdout, again.stderr).toBe("a\n");
  // a link below the export root stays refused, spelled either way
  await rm(join(w.exports, "a.txt")); await mkdir(join(w.dir, "other")); await writeFile(join(w.dir, "other", "a.txt"), "o\n");
  await symlink(join(w.dir, "other"), join(w.exports, "linked"));
  const linked = join(alias, "thr_example", "slots-inputs", "linked", "a.txt");
  const refused = await w.run([linked], ["cat", linked], { BB_THREAD_STORAGE: join(alias, "thr_example") });
  expect(refused.stderr).toContain("--input not carried (symlink)");
});

it("binds the thread-storage export to where BB keeps this thread storage", async () => {
  const w = await inputWorld();
  const file = await w.put("a.txt", "a\n");
  const notCarried = async (extra: Record<string, string>, input = file) => { const result = await w.run([input], ["cat", input], extra); expect(result.stderr).toContain("--input not carried (not-export)"); expect(await w.log()).not.toMatch(/--event staged|terminal run/); };
  // a folder shaped like thread-storage/<id> under a root BB does not use
  const fake = join(w.dir, "fake", "thread-storage", "thr_example", "slots-inputs"); await mkdir(fake, { recursive: true });
  await writeFile(join(fake, "a.txt"), "f\n");
  await notCarried({ BB_THREAD_STORAGE: join(w.dir, "fake", "thread-storage", "thr_example") }, join(fake, "a.txt"));
  // a thread-storage of another thread, spelled as this one
  const other = join(w.dir, "thread-storage", "thr_other"); await mkdir(join(other, "slots-inputs"), { recursive: true }); await writeFile(join(other, "slots-inputs", "a.txt"), "o\n");
  await notCarried({ BB_THREAD_STORAGE: other }, join(other, "slots-inputs", "a.txt"));
  // the server named no folder (unknown caller, a thread on another machine, no data folder): no automatic export
  await notCarried({ BOUND_STORAGE: "" });
  // a folder that does not exist is no answer either
  await notCarried({ BOUND_STORAGE: join(w.dir, "nowhere", "thread-storage", "thr_example") });
  // a custom data location spelled through a link still names the same real folder
  const link = join(w.dir, "bbdata"); await symlink(w.dir, link);
  const carried = await w.run([file], ["cat", file], { BOUND_STORAGE: join(link, "thread-storage", "thr_example") });
  expect(carried.stdout, carried.stderr).toBe("a\n");
  expect(hasLog(await w.log(), "--event staged --files 1 --bytes 2 --class thread-storage")).toBe(true);
});

it("refuses an operator folder that is not a dedicated staging folder, as the setting does, and never reports the folder", async () => {
  const w = await inputWorld();
  const home = join(w.dir, "myhome"), tmp = join(w.dir, "mytmp"), good = join(w.dir, "staging");
  const bad: Record<string, string> = {
    home, tmp, "home ssh": join(home, ".ssh"), "bb data": join(home, ".bb", "stage"), sessions: join(w.dir, "thread-storage"),
    "other session": join(w.dir, "thread-storage", "thr_other", "slots-inputs"), checkout: join(w.repo, "pkg"), hidden: join(w.dir, ".staging"), secret: join(w.dir, "secrets-in"), parent: w.dir,
  };
  const env = { HOME: home, TMPDIR: tmp };
  await mkdir(tmp);
  const { inputRootProblem } = await import("./input-roots.js");
  for (const [name, root] of Object.entries({ ...bad, ok: good })) {
    await mkdir(root, { recursive: true }); await writeFile(join(root, "a.txt"), "a\n");
    const problem = inputRootProblem(root, { ...process.env, ...env, BB_THREAD_STORAGE: w.storage });
    expect(problem === undefined, `${name}: setting`).toBe(name === "ok");
    if (problem) expect(problem).not.toContain(root);
    const file = join(root, "a.txt");
    const result = await w.run([file], ["cat", file], { ...env, INPUT_CONFIG: `{"ok":true,"data":{"values":{"inputTransport":"on","inputRoots":"${root}"}}}` });
    if (name === "ok") expect(result.stdout, result.stderr).toBe("a\n");
    else { expect(result.stderr, `${name}: wrapper`).toContain("--input not carried (not-export)"); expect(await w.log()).not.toMatch(/file write|terminal run/); }
    await rm(join(w.dir, "log"), { force: true });
  }
  expect(await w.log().catch(() => "")).not.toContain(w.dir);
});

it("does not copy an input when its compression fails, and retries locally", async () => {
  const w = await inputWorld();
  const real = execFileSync("which", ["gzip"], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, "gzip"), `#!/bin/sh\nfor a; do case "$a" in *input.tar) echo partial; exit 3 ;; esac; done\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const file = await w.put("a.txt", "a\n");
  const result = await w.run([file], ["cat", file]);
  expect(result.stdout, result.stderr).toMatch(/a\n$/); expect(result.stderr).toContain("retrying locally");
  const log = await w.log();
  expect(log).not.toMatch(/^file write.*\.in\.b64/m); expect(log).not.toContain("terminal run");
  expect(hasLog(log, "slots done use-1 --outcome setup-failed --setup-step input-stage")).toBe(true);
});

it("keeps the copy from a cleaner that ran first: a runner that finds the fence stops before it creates anything, and the run goes local", async () => {
  const w = await inputWorld();
  const file = await w.put("a.txt", "a\n");
  const { cleanInput } = await import("./input-cleaner.js");
  expect(await cleanInput("use-1", w.home)).toBe("absent"); // the use ended during setup, before the runner existed
  const result = await w.run([file], ["cat", file]);
  expect(result.stdout, result.stderr).toMatch(/a\n$/);
  expect(result.stdout).toContain("the input copy for use-1 was already removed"); // the fixture merges the remote stderr into stdout
  expect(result.stderr).toContain("retrying locally");
  expect(await exists(join(w.staged, "use-1"))).toBe(false);
  expect(hasLog(await w.log(), "slots done use-1 --outcome setup-failed --setup-step input-stage")).toBe(true);
});

it("answers a cleaner that runs while the runner holds the input lock with locked, and keeps the copy", async () => {
  const w = await inputWorld();
  const { INPUT_CLEANER } = await import("./input-cleaner.js");
  const probe = await w.put("probe.sh", '#!/bin/sh\nperl -e "$CLEANER" use-1\n', 0o755);
  const result = await w.run([probe], [probe], { CLEANER: INPUT_CLEANER });
  expect(result.stdout, result.stderr).toBe("locked\n");
  expect(await exists(join(w.staged, "use-1", "in/0/probe.sh"))).toBe(true);
});

it("counts more entries than the baseline allows as a change, not as unknown", async () => {
  const w = await inputWorld();
  await w.put("job/a.txt", "a\n");
  const script = await w.put("job/run.sh", '#!/bin/sh\ni=0; while [ "$i" -le 5001 ]; do : > "$1/f$i"; i=$((i + 1)); done\n', 0o755);
  const job = join(w.exports, "job");
  const result = await w.run([job], [script, job]);
  expect(result.stderr).toContain("Input changed on host_example");
  expect(result.stderr).not.toContain("could not confirm");
  expect(hasLog(await w.log(), "--event modified-discarded")).toBe(true);
});

it("refuses a special file without opening it", async () => {
  const w = await inputWorld();
  const fifo = join(w.exports, "pipe");
  spawnSync("mkfifo", [fifo]);
  const result = await w.run([fifo], ["true", fifo]);
  expect(result.stderr).toContain("--input not carried (unsafe-source)");
  expect(await w.log()).not.toMatch(/file write|terminal run/);
});

it("stops on an explicit remote target when the input is refused, without acquiring", async () => {
  const w = await inputWorld();
  const file = join(w.dir, "elsewhere.txt"); await writeFile(file, "e\n");
  const result = await w.run([file], ["cat", file], {}, ["--target-host", "host_example"]);
  expect(result.status).toBe(69);
  expect(result.stderr).toContain("not running on target host_example: the declared input was not carried (not-export)");
  expect(await w.log()).not.toContain("slots acquire");
});

it("accepts a path in an operator-approved folder and names its class", async () => {
  const w = await inputWorld();
  const approved = join(w.dir, "approved"); await mkdir(approved);
  const file = join(approved, "a.txt"); await writeFile(file, "approved\n");
  const config = `{"ok":true,"data":{"values":{"inputTransport":"on","inputRoots":"${approved}"}}}`;
  const result = await w.run([file], ["cat", file], { INPUT_CONFIG: config });
  expect(result.stdout, result.stderr).toBe("approved\n");
  expect(hasLog(await w.log(), "--event staged --files 1 --bytes 9 --class approved-root")).toBe(true);
});

it("ignores --input with the ordinary outside-path rule while the operator opt-in is off", async () => {
  const w = await inputWorld('{"ok":true,"data":{"values":{"inputTransport":"off","inputRoots":""}}}');
  const file = await w.put("a.txt", "a\n");
  const result = await w.run([file], ["cat", file]);
  expect(result.stdout).toBe("a\n");
  expect(result.stderr).toContain("--input ignored: input transport is off");
  expect(result.stderr).toContain("keeping local because a command or argument names a path outside the worktree");
  const log = await w.log();
  expect(log).toContain("--place local --why outside-path");
  expect(log).not.toMatch(/file write|terminal run|slots input /);
});

it("keeps the earlier outside-path rule for an undeclared path even with an input declared", async () => {
  const w = await inputWorld();
  const file = await w.put("a.txt", "a\n");
  const result = await w.run([file], ["cat", file, "/etc/hosts"]);
  expect(result.status).toBe(0);
  expect(await w.log()).toContain("--why outside-path");
  expect(await w.log()).not.toMatch(/file write|terminal run/);
});

it("falls back to a local run when the input changes between the check and the copy", async () => {
  const w = await inputWorld();
  const file = await w.put("a.txt", "a\n");
  const result = await w.run([file], ["cat", file], { CHANGE_INPUT: file });
  expect(result.stdout).toBe("a\nchanged\n");
  expect(result.stderr).toContain("retrying locally");
  const log = await w.log();
  expect(hasLog(log, "slots done use-1 --outcome setup-failed --setup-step input-stage")).toBe(true);
  expect(log).not.toMatch(/file write|terminal run|--event staged/);
  expect(hasLog(log, "slots input --use use-1 --event refused --reason unsafe-source")).toBe(true);
});

it("stops on an explicit remote target when the input changes after the grant, naming the refusal", async () => {
  const w = await inputWorld();
  const file = await w.put("a.txt", "a\n");
  const result = await w.run([file], ["cat", file], { CHANGE_INPUT: file, TARGET_GRANT: targetGrant() }, ["--target-host", "host_example"]);
  expect(result.status).toBe(69);
  expect(result.stderr).toContain("could not stage the declared --input (unsafe-source)");
  expect(result.stderr).toContain("remote setup failed; stopping on target host_example");
  expect(await w.log()).not.toMatch(/file write|terminal run|--place local/);
});

it("keeps exit 64 for a bad --input and passes the original arguments to a local lease", async () => {
  const w = await inputWorld();
  const file = await w.put("a.txt", "a\n");
  const bin = [join(import.meta.dirname, "slots-run.sh")];
  const run = (args: string[]) => runSh([...bin, ...args], { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect((await run(["--git", "--input"])).status).toBe(64);
  expect((await run(["--input", file, "--est", "1m", "--job", "t", "--", "true"])).status).toBe(64);
  expect((await run(["--git", "--input", file, "--pool", "service", "--est", "1m", "--job", "t", "--", "true"])).status).toBe(64);
  const local = await w.run([file], ["cat", file], {}, ["--local"]);
  expect(local.stdout).toBe("a\n");
  expect(await w.log()).not.toMatch(/file write|terminal run/);
});

it("keeps the copy while an orphan of the command holds the lock after the runner exited, and removes it once that is gone", async () => {
  const w = await inputWorld();
  const pidFile = join(w.dir, "orphan.pid");
  const script = await w.put("job/run.sh", `#!/bin/sh\nsleep 60 </dev/null >/dev/null 2>&1 &\necho $! > "${pidFile}"\n`, 0o755);
  const job = join(w.exports, "job");
  const { cleanInput } = await import("./input-cleaner.js");
  try {
    const result = await w.run([job], [script, job]);
    expect(result.status, result.stderr).toBe(0); // the runner and the command have exited
    expect(await cleanInput("use-1", w.home)).toBe("locked");
    expect(await exists(join(w.staged, "use-1", "in/0/job/run.sh"))).toBe(true);
    process.kill(Number((await readFile(pidFile, "utf8")).trim()), "SIGKILL");
    await sleep(300);
    expect(await cleanInput("use-1", w.home)).toBe("removed");
  } finally { try { process.kill(Number((await readFile(pidFile, "utf8")).trim()), "SIGKILL"); } catch { /* already gone */ } }
});

// --- BB Terminal refuses an argument over 10000 characters and a command over 256 elements, so RUNNER and PL travel as bounded chunks ---
const slotsRunSource = () => readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
/** The text of a single-quoted shell variable of slots-run.sh (RUNNER, PL), final newline included. */
const embeddedScript = async (name: string) => {
  const found = new RegExp(`^${name}='([\\s\\S]*?\\n)'$`, "m").exec(await slotsRunSource());
  if (!found) throw new Error(`${name} not found in slots-run.sh`);
  return found[1];
};
const terminalShapes = async (w: Awaited<ReturnType<typeof world>>) => (await readFile(join(w.dir, "log.shape"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => { const [count, longest] = line.split(" ").map(Number); return { count, longest }; });
const terminalArgs = (w: Awaited<ReturnType<typeof world>>, script: string, ...rest: string[]) =>
  [join(import.meta.dirname, "slots-run.sh"), "--anywhere", "--est", "1m", "--job", "t", "--", "sh", "-c", script, "sh", ...rest];
const lines = (log: string, start: string) => log.split("\n").filter(line => line.startsWith(start));

it("sends every terminal argument under 9000 bytes and rebuilds RUNNER and PL byte for byte", async () => {
  const [runner, pl] = [await embeddedScript("RUNNER"), await embeddedScript("PL")];
  expect(runner.endsWith("\n")).toBe(true); expect(pl.endsWith("\n")).toBe(true);
  const w = await world();
  // The runner is started as `sh -c <text> sh <key> ... <PL>`: this shim on PATH keeps its text and its PL argument, then runs the real shell.
  await writeFile(join(w.bin, "sh"), `#!/bin/sh\nif [ "$1" = -c ]; then case $2 in *"cleanup_mirror()"*) printf %s "$2" > "$SHIM_OUT.runner"; printf %s "\${10}" > "$SHIM_OUT.pl" ;; esac; fi\nexec /bin/sh "$@"\n`);
  await chmod(join(w.bin, "sh"), 0o755);
  const result = await runSh(terminalArgs(w, "echo ran; exit 3"), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env({ SHIM_OUT: join(w.dir, "shim") }) });
  expect(result.status, result.stderr).toBe(3); expect(result.stdout).toBe("ran\n");
  expect(await readFile(join(w.dir, "shim.runner"), "utf8")).toBe(runner);
  expect(await readFile(join(w.dir, "shim.pl"), "utf8")).toBe(pl);
  const shapes = await terminalShapes(w);
  expect(shapes).toHaveLength(1);
  expect(shapes[0].longest).toBeLessThan(9000); expect(shapes[0].count).toBeLessThanOrEqual(256);
});

it("keeps command arguments separate and exact, including empty ones, newlines and shell metacharacters, and returns status and files", async () => {
  const w = await world();
  const awkward = ["", "two\nlines", "$(touch pwned) ; | & * ? \\ ' \" `x`", "-n", " spaced  out ", "x".repeat(8000)];
  const script = 'printf "%s\\n" "$#"; for a; do printf "<%s>\\n" "$a"; done; echo changed > edit.txt; exit 7';
  const result = await runSh(terminalArgs(w, script, ...awkward), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env() });
  expect(result.status, result.stderr).toBe(7);
  expect(result.stdout).toBe([`${awkward.length}`, ...awkward.map(a => `<${a}>`)].join("\n") + "\n");
  expect(await w.read("edit.txt")).toBe("changed\n");
  expect(await exists(join(w.repo, "pwned"))).toBe(false);
  expect((await terminalShapes(w))[0].longest).toBeLessThan(9000 + 1000); // the 8000-byte argument is the longest
});

it("starts a Git run with a carried input through the chunked runner", async () => {
  const w = await inputWorld();
  const file = await w.put("data/a.txt", "carried\n");
  const result = await w.run([file], ["sh", "-c", 'cat "$1"; printf "<%s>" "$2"', "sh", file, ""]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trimEnd()).toBe("carried\n<>");
  const shapes = await terminalShapes(w);
  expect(shapes).toHaveLength(1);
  expect(shapes[0].longest).toBeLessThan(9000); expect(shapes[0].count).toBeLessThanOrEqual(256);
});

it.each(["flip", "short"])("never runs a partial runner (%s) and ends with the nonce marker, so the run is retried here", async tamper => {
  const w = await world();
  const result = await runSh(terminalArgs(w, "echo ran-here"), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env({ TAMPER: tamper }) });
  expect(result.status, result.stderr).toBe(0);
  // The refusal and the nonce marker come back as the remote output, then the command runs here, once.
  expect(result.stdout).toMatch(/^(?:base64: [^\n]*\n)?slots-run: (could not rebuild the runner script|the runner script did not arrive intact)\nslots-run setup-failed [a-z0-9]{24}\nran-here\n$/);
  expect(result.stderr).toContain("remote setup failed before the command started; retrying locally");
  expect(await exists(join(w.home, ".bb-slots"))).toBe(false); // RUNNER never started on the other machine
  const log = await w.log();
  expect(lines(log, "terminal run ")).toHaveLength(1); expect(log).toContain("--place local --why setup-failed --retry-of use-1");
});

const tooBig = [["one argument over 10000 bytes", ["x".repeat(10001)]], ["more arguments than a terminal command may hold", Array.from({ length: 240 }, (_, i) => `a${i}`)]] as const;
it.each(tooBig)("retries locally before any file is copied or terminal started for %s", async (_label, extra) => {
  const w = await world();
  const result = await runSh(terminalArgs(w, 'echo "ran-here $#"', ...extra), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env() });
  expect(result.status, result.stderr).toBe(0); expect(result.stdout).toBe(`ran-here ${extra.length}\n`);
  expect(result.stderr).toMatch(/slots-run: (command argument \d+ has 10001 bytes, over the 10000 the terminal on host_example|the command has \d+ arguments; with the runner it would be \d+ elements, over the 256 the terminal on host_example)/);
  expect(result.stderr).toContain("remote setup failed before the command started; retrying locally");
  const log = await w.log();
  expect(log).not.toMatch(/terminal run|file write/);
  expect(log).toContain("--place local --why setup-failed --retry-of use-1");
});

it("counts every runner argument in the terminal preflight: the largest command that fits runs, one more argument is refused here", async () => {
  const w = await world();
  const first = await runSh(terminalArgs(w, "echo base"), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env() });
  expect(first.status, first.stderr).toBe(0);
  const base = (await terminalShapes(w))[0].count; // loader, its arguments, the chunks, every fixed runner argument and the 4 command words
  expect(base).toBeLessThan(256);
  const fill = (n: number) => Array.from({ length: n }, (_, i) => `a${i}`);
  const fits = await runSh(terminalArgs(w, 'echo "ran $#"', ...fill(256 - base)), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env() });
  expect(fits.status, fits.stderr).toBe(0); expect(fits.stdout).toBe(`ran ${256 - base}\n`);
  expect((await terminalShapes(w)).at(-1)?.count).toBe(256);
  const logBefore = lines(await w.log(), "terminal run ").length;
  const over = await runSh(terminalArgs(w, 'echo "ran-here $#"', ...fill(257 - base)), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env() });
  expect(over.status, over.stderr).toBe(0); expect(over.stdout).toBe(`ran-here ${257 - base}\n`);
  expect(over.stderr).toContain("over the 256 the terminal on host_example accepts");
  expect(lines(await w.log(), "terminal run ")).toHaveLength(logBefore); // refused before any terminal call
});

it.each(tooBig)("stops on an explicit target host before any file is copied or terminal started for %s", async (_label, extra) => {
  const w = await world();
  const [script, , ...rest] = terminalArgs(w, "echo must-not-run", ...extra);
  const result = await runSh([script, "--target-host", "host_example", ...rest], { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env({ TARGET_GRANT: targetGrant() }) });
  expect(result.status).toBe(69); expect(result.stdout).toBe("");
  expect(result.stderr).toContain("remote setup failed; stopping on target host_example");
  expect(await w.log()).not.toMatch(/terminal run|file write/);
});

it("keeps an ambiguous refusal of the BB Terminal call as before: one call, status 69, no new attempt", async () => {
  const w = await world();
  const result = await runSh(terminalArgs(w, "echo must-not-run"), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env({ TERMINAL_REFUSE: "1" }) });
  expect(result.status).toBe(69); expect(result.stdout).not.toContain("must-not-run");
  expect(result.stderr).toContain("failed to start or lost its machine"); expect(result.stderr).toContain("~/.bb-slots/returns/term_"); expect(result.stderr).toContain("~/.bb-slots/work/");
  const log = await w.log();
  expect(lines(log, "terminal run ")).toHaveLength(1);
  expect(log).not.toContain("--place local");
});

// --- A shipped tree holds no link that points outside it ---
const archiveJs = async () => (await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8")).match(/^ARCHIVE_JS='\n([\s\S]*?)\n'$/m)![1];
const rawTarOf = (entries: Parameters<typeof tarOf>[0]) => gunzipSync(Buffer.from(tarOf(entries), "base64"));
async function checkTar(tar: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "slots-archive-")); dirs.push(dir);
  await writeFile(join(dir, "a.tar"), tar);
  return spawnSync("node", ["-e", await archiveJs(), join(dir, "a.tar")], { encoding: "utf8" });
}
const sym = (name: string, link: string) => ({ name, type: "2", link });
const BOM = String.fromCharCode(0xfeff);
/** n links in a row, l1 -> l2 -> ... -> l<n> -> a regular file: following l1 crosses n links. */
const chain = (n: number, dir = "") => [{ name: dir + "end.txt", data: "x" }, ...Array.from({ length: n }, (_, i) => sym(`${dir}l${i + 1}`, i + 1 === n ? "end.txt" : `l${i + 2}`))];
const longName = "d".repeat(130), longTarget = "t".repeat(130);
it.each<[string, Parameters<typeof tarOf>[0], number, string?]>([
  ["an inside link, a dangling inside link and a link in a subdirectory", [{ name: "a.txt", data: "x" }, sym("in", "a.txt"), sym("dangling", "nothing"), sym("sub/up", "../a.txt")], 0],
  ["a link to a neighbor of the tree", [sym("out", "../neighbor")], 1, "out -> ../neighbor (its target leaves the tree)"],
  ["a dangling link outside the tree", [sym("ghost", "../../missing")], 1, "ghost -> ../../missing"],
  ["a chain that leaves the tree", [sym("a", "b"), sym("b", "../x")], 1, "b -> ../x"],
  ["an absolute target", [sym("abs", "/example/checkout/a.txt")], 1, "abs -> /example/checkout/a.txt (an absolute target)"],
  ["a loop", [sym("a", "b"), sym("b", "a")], 1, "its target loops"],
  ["a chain of 31 links ending at a file (the starting link counts)", chain(31), 0],
  ["a chain of 32 links ending at a file (one over the margin kept on macOS)", chain(32), 1, "l1 -> l2 (its path crosses more than 31 links in a row)"],
  ["a chain of 41 links ending at a file (over the Linux limit too)", chain(41), 1, "its path crosses more than 39 links in a row"],
  ["a chain of 32 links through directories", chain(32, "d/"), 1, "d/l1 -> l2 (its path crosses more than 31 links in a row)"],
  ["a loop of three links is a loop, not a deep chain", [sym("a", "b"), sym("b", "c"), sym("c", "a")], 1, "its target loops"],
  ["a link that points at itself", [sym("a", "a")], 1, "its target loops"],
  ["a path through a link that stays inside (dot-dot is physical)", [sym("mid", "sub/deep"), sym("sub/deep/l", "../../x"), sym("mid/m", "../../x")], 0],
  ["a path through a link that leaves (dot-dot is physical)", [sym("mid", "sub"), sym("mid/m", "../../x")], 1, "mid/m -> ../../x"],
  ["a link below a link that leaves", [sym("up", ".."), sym("up/x", "y")], 1, "up -> .."],
  ["a hard link to a member", [{ name: "f", data: "x" }, { name: "h", type: "1", link: "f" }], 0],
  ["a hard link to a path the archive does not hold", [{ name: "h", type: "1", link: "f" }], 1, "h -> f (hard link to a path the archive does not hold)"],
  ["a hard link to a symlink that would leave from the alias directory", [sym("sub/l", "../a.txt"), { name: "l2", type: "1", link: "sub/l" }], 1, "l2 -> ../a.txt (its target leaves the tree)"],
  ["a hard link to a symlink that stays inside from the alias directory", [sym("s/l", "../t"), { name: "u/h", type: "1", link: "s/l" }], 0],
  ["a path through a hard link to a symlink that leaves the tree (the alias is a link)", [sym("s/l", "../t"), { name: "u/v/h", type: "1", link: "s/l" }, sym("w", "u/v/h/../../..")], 1, "w -> u/v/h/../../.. (its target leaves the tree)"],
  ["a link named in another letter case that leads out of the tree", [sym("d/e/Mid", "../.."), sym("d/e/w", "MID/../x")], 1, "d/e/w -> MID/../x (its target leaves the tree)"],
  ["a link named in another letter case that stays inside", [sym("d/e/Mid", ".."), sym("d/e/w", "MID/x")], 0],
  ["a link and a path that differ only by letter case (link first)", [sym("Link", "sub"), { name: "link/file", data: "x" }], 1, "apart from letter case or Unicode form"],
  ["a link and a path that differ only by letter case (path first)", [{ name: "link/file", data: "x" }, sym("Link", "sub")], 1, "apart from letter case or Unicode form"],
  ["a link and a path that differ only by Unicode form", [sym("caf\u00e9", "x"), { name: "cafe\u0301/f", data: "x" }], 1, "apart from letter case or Unicode form"],
  ["two plain paths that differ only by letter case", [{ name: "A.txt", data: "x" }, { name: "a.txt", data: "y" }], 0],
  ["a link named with a letter the volume folds to the same name (sharp s and capital sharp s)", [sym("d/e/ß", "../.."), sym("d/e/w", "ẞ/../x")], 1, "d/e/w -> ẞ/../x (its target leaves the tree)"],
  ["a link and a path that the volume folds to the same name (sharp s and capital sharp s)", [sym("ß", "sub"), { name: "ẞ/f", data: "x" }], 1, "apart from letter case or Unicode form"],
  ["a link and a path that the volume folds to the same name (sharp s and ss, full case folding)", [sym("straße", "sub"), { name: "STRASSE/f", data: "x" }], 1, "apart from letter case or Unicode form"],
  ["a plain file and a link whose names differ by the Turkic dotless i, which the volume keeps apart", [{ name: "I", data: "x" }, sym("ı", "I")], 0],
  ["two links whose names differ by the Turkic dotless i, which would loop if they were one name", [sym("I", "ı"), sym("ı", "x")], 0],
  ["a plain file and a link whose names differ by the dotted capital i, which the volume keeps apart", [{ name: "İ", data: "x" }, sym("i", "İ")], 0],
  ["a path that goes on past a regular file (ENOTDIR, not a loop)", [{ name: "file", data: "x" }, sym("link", "file/../link")], 0],
  ["a path that goes on past a regular file before it could leave (ENOTDIR)", [{ name: "file", data: "x" }, sym("l", "file/../../x")], 0],
  ["a path past a hard link to a regular file (ENOTDIR)", [{ name: "f", data: "x" }, { name: "h", type: "1", link: "f" }, sym("l", "h/../l")], 0],
  ["a path past a directory that a longer entry implies still leaves", [{ name: "d/f", data: "x" }, sym("l", "d/../../x")], 1, "l -> d/../../x (its target leaves the tree)"],
  ["a path past a directory entry still leaves", [{ name: "d/", type: "5" }, sym("l", "d/../../x")], 1, "l -> d/../../x (its target leaves the tree)"],
  ["a directory name and a file with a leading byte order mark that the name check must keep apart", [{ name: "name/keep", data: "x" }, { name: BOM + "name", data: "x" }, sym("entry", "name/../../sibling")], 1, "entry -> name/../../sibling (its target leaves the tree)"],
  ["a directory D and a file d that fold to one name on a macOS host (directory first)", [{ name: "D/keep", data: "x" }, { name: "d", data: "x" }, sym("entry", "D/../../sibling")], 1, "entry -> D/../../sibling (its target leaves the tree)"],
  ["a directory D and a file d that fold to one name on a macOS host (file first)", [{ name: "d", data: "x" }, { name: "D/keep", data: "x" }, sym("entry", "D/../../sibling")], 1, "entry -> D/../../sibling (its target leaves the tree)"],
  ["a repeated file d beside an implied directory D keeps the name contested (directory first)", [{ name: "D/keep", data: "x" }, { name: "d", data: "x" }, { name: "d", data: "y" }, sym("entry", "d/../../sibling")], 1, "entry -> d/../../sibling (its target leaves the tree)"],
  ["a repeated file d beside an implied directory D keeps the name contested (file first)", [{ name: "d", data: "x" }, { name: "D/keep", data: "x" }, { name: "d", data: "y" }, sym("entry", "d/../../sibling")], 1, "entry -> d/../../sibling (its target leaves the tree)"],
  ["a repeated file d beside an implied directory D, with a link that stays inside", [{ name: "D/keep", data: "x" }, { name: "d", data: "x" }, { name: "d", data: "y" }, sym("entry", "d/../keep2")], 0],
  ["two spellings of one link that read the same target (harmless alias)", [{ name: "inside.txt", data: "x" }, sym("Alias", "inside.txt"), sym("alias", "inside.txt")], 0],
  ["a hard link whose name matches its target symlink apart from letter case", [{ name: "inside.txt", data: "x" }, sym("Alias", "inside.txt"), { name: "alias", type: "1", link: "Alias" }], 1, "alias -> Alias (a hard link whose name matches its target apart from letter case or Unicode form)"],
  ["a hard link whose name matches its target file apart from letter case", [{ name: "File", data: "x" }, { name: "file", type: "1", link: "File" }], 1, "file -> File (a hard link whose name matches its target apart from letter case or Unicode form)"],
  ["a hard link whose name matches its target apart from Unicode form", [{ name: "caf\u00e9", data: "x" }, { name: "cafe\u0301", type: "1", link: "caf\u00e9" }], 1, "a hard link whose name matches its target apart from letter case or Unicode form"],
  ["a hard link to a file with another name still works", [{ name: "File", data: "x" }, { name: "other", type: "1", link: "File" }], 0],
  ["a link named with its path through another link spelled differently: the diagnostic names the link and its target", [sym("Guide", "chapters"), { name: "guide/chapter", data: "x" }], 1, "Guide -> chapters (the path guide/chapter matches it apart from letter case or Unicode form)"],
  ["a link that matches another link with a different target: the diagnostic names both with their targets", [{ name: "inside.txt", data: "x" }, sym("Alias", "inside.txt"), sym("alias", "other.txt")], 1, "alias -> other.txt (its path matches the link Alias -> inside.txt apart from letter case or Unicode form)"],
  ["two spellings of one link in a subdirectory that read the same target", [{ name: "sub/inside.txt", data: "x" }, sym("sub/Alias", "inside.txt"), sym("sub/alias", "inside.txt")], 0],
  ["two spellings of one link that read different targets", [{ name: "inside.txt", data: "x" }, sym("Alias", "inside.txt"), sym("alias", "other.txt")], 1, "apart from letter case or Unicode form"],
  ["two spellings of one link, the first rewritten to another target", [{ name: "inside.txt", data: "x" }, sym("Alias", "inside.txt"), sym("alias", "inside.txt"), sym("Alias", "other.txt")], 1, "apart from letter case or Unicode form"],
  ["a link and a file that differ only by letter case", [{ name: "inside.txt", data: "x" }, sym("Alias", "inside.txt"), { name: "alias", data: "x" }], 1, "apart from letter case or Unicode form"],
  ["a link and a directory that differ only by letter case", [{ name: "inside.txt", data: "x" }, sym("Alias", "inside.txt"), { name: "alias/", type: "5" }], 1, "apart from letter case or Unicode form"],
  ["a link that a regular file of the same name replaces later", [sym("entry", "../neighbor"), { name: "entry", data: "x" }], 1, "entry -> ../neighbor (the archive holds this path twice and the entries differ, one of them a link)"],
  ["a regular file that a link of the same name replaces later", [{ name: "entry", data: "x" }, sym("entry", "../neighbor")], 1, "entry -> ../neighbor"],
  ["a link that a directory of the same name replaces later", [sym("entry", "../neighbor"), { name: "entry/", type: "5" }], 1, "the archive holds this path twice"],
  ["a link that a hard link to a file of the same name replaces later", [{ name: "f", data: "x" }, sym("entry", "../neighbor"), { name: "entry", type: "1", link: "f" }], 1, "the archive holds this path twice"],
  ["an inside link that a link to another target replaces later", [{ name: "a.txt", data: "x" }, sym("entry", "../neighbor"), sym("entry", "a.txt")], 1, "entry -> a.txt (the archive holds this path twice and the entries differ, one of them a link)"],
  ["an inside link that a regular file of the same name replaces later", [{ name: "a.txt", data: "x" }, sym("entry", "a.txt"), { name: "entry", data: "y" }], 1, "entry -> a.txt (the archive holds this path twice and the entries differ, one of them a link)"],
  ["the same inside link listed twice", [{ name: "a.txt", data: "x" }, sym("docs/entry", "../a.txt"), { name: "docs/", type: "5" }, sym("docs/entry", "../a.txt")], 0],
  ["the same regular file listed twice", [{ name: "f", data: "x" }, { name: "f", data: "y" }], 0],
  ["a regular file and a link with names that differ only by letter case", [{ name: "file", data: "x" }, sym("File", "file")], 1, "its path matches file apart from letter case or Unicode form"],
  ["a directory D and a file d, with links that stay inside", [{ name: "D/keep", data: "x" }, { name: "d", data: "x" }, sym("entry", "D/../keep2"), sym("entry2", "D/keep"), sym("entry3", "d/../x")], 0],
  ["a directory name and a file with a leading byte order mark, with links that stay inside", [{ name: "name/keep", data: "x" }, { name: BOM + "name", data: "x" }, sym("ok", "name/keep"), sym("ok2", "name/../" + BOM + "name")], 0],
  ["a long name and a long target in a PAX record, staying inside", [{ name: "short", type: "2", link: "short", pax: { path: `${longName}/l`, linkpath: longTarget } }], 0],
  ["a long name and a long target in a PAX record, leaving", [{ name: "short", type: "2", link: "short", pax: { path: `${longName}/l`, linkpath: `../../${longTarget}` } }], 1, `${longName}/l -> ../../${longTarget}`],
  ["a long name and a long target in GNU L and K records, staying inside", [{ name: "././@LongLink", type: "L", data: `${longName}/l\0` }, { name: "././@LongLink", type: "K", data: `${longTarget}\0` }, sym("short", "short")], 0],
  ["a long name and a long target in GNU L and K records, leaving", [{ name: "././@LongLink", type: "L", data: `${longName}/l\0` }, { name: "././@LongLink", type: "K", data: `../../${longTarget}\0` }, sym("short", "short")], 1, `${longName}/l -> ../../${longTarget}`],
  ["an absolute target in a GNU K record", [{ name: "././@LongLink", type: "K", data: `/${longTarget}\0` }, sym("short", "short")], 1, `short -> /${longTarget}`],
])("checks an archive with %s", async (_label, entries, status, text) => {
  const r = await checkTar(rawTarOf(entries));
  expect(r.status, r.stderr).toBe(status);
  if (text) expect(r.stderr).toContain(text);
  if (status === 1) { expect(r.stderr).toContain("rule without a trailing slash in .git/info/exclude"); expect(r.stderr).toContain("run the underlying command locally without slots-run"); expect(r.stderr).not.toContain("--local"); }
});
it("escapes control characters in the name and the target it reports", async () => {
  const r = await checkTar(rawTarOf([sym("bad\u001b[31mlink", "../x\u0007y\\z")]));
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("bad\\u001b[31mlink -> ../x\\u0007y\\\\z");
  expect(r.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
});
/** A ustar archive of empty entries whose names and targets are raw bytes. */
const byteTar = (entries: { name: Buffer; link?: Buffer; type?: string }[]) => {
  const chunks = entries.map(e => {
    const b = Buffer.alloc(512); e.name.copy(b, 0); b.write("0000644\0", 100); b.write("0000000\0", 108); b.write("0000000\0", 116); b.write("00000000000\0", 124); b.write("00000000000\0", 136);
    b.write("        ", 148); b.write(e.type ?? "2", 156); (e.link ?? Buffer.alloc(0)).copy(b, 157); b.write("ustar\0", 257); b.write("00", 263);
    let sum = 0; for (const x of b) sum += x; b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148); return b;
  });
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
};
it("keeps a leading byte order mark in the names the system tar writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-bom-")); dirs.push(dir);
  const root = join(dir, "tree"); await mkdir(join(root, "name"), { recursive: true });
  await writeFile(join(root, "name", "keep"), "x"); await writeFile(join(root, BOM + "name"), "x");
  await symlink("name/../../sibling", join(root, "entry")); await symlink("name/keep", join(root, "fine"));
  const tarFile = join(dir, "a.tar");
  execFileSync("tar", ["cf", tarFile, "-C", root, "name/keep", BOM + "name", "entry", "fine"]);
  const r = spawnSync("node", ["-e", await archiveJs(), tarFile], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(1);
  expect(r.stderr).toContain("entry -> name/../../sibling (its target leaves the tree)");
  expect(r.stderr).not.toContain("fine -> ");
});
it("keeps names and targets as bytes: two different invalid byte sequences are not one name", async () => {
  const bytes = (...b: number[]) => Buffer.from(b);
  // a<ff> -> a<fe> -> z: a chain inside the tree. Decoded with replacement characters both names would be one and the chain a loop.
  const r = await checkTar(byteTar([{ name: bytes(0x61, 0xff), link: bytes(0x61, 0xfe) }, { name: bytes(0x61, 0xfe), link: Buffer.from("z") }]));
  expect(r.status, r.stderr).toBe(0);
});
it("compares a name that is not valid UTF-8 byte for byte, and still follows its links out of the tree", async () => {
  const r = await checkTar(byteTar([{ name: Buffer.from([0x64, 0x2f, 0xff]), link: Buffer.from("../../x") }]));
  expect(r.status).toBe(1); expect(r.stderr).toContain("-> ../../x (its target leaves the tree)");
});
it("agrees with a case-insensitive volume on the name comparisons the check relies on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-volume-")); dirs.push(dir);
  const exists = async (name: string) => stat(join(dir, name)).then(() => true, () => false);
  await writeFile(join(dir, "Aa"), "x");
  const insensitive = await exists("aA");
  await writeFile(join(dir, "é"), "x");
  const normalization = await exists("é");
  if (!insensitive || !normalization) return;
  for (const [a, b, same] of [["ß", "ẞ", true], ["ß", "ss", true], ["I", "ı", false], ["i", "İ", false], ["ς", "σ", true], ["K", "k", true], ["é", "é", true]] as const) {
    const name = `v-${a}`; await writeFile(join(dir, name), "x");
    expect(await exists(`v-${b}`), `${JSON.stringify(a)} and ${JSON.stringify(b)}`).toBe(same);
    await rm(join(dir, name), { force: true });
  }
});
it.each([
  ["a truncated archive", (t: Buffer) => t.subarray(0, 600)],
  ["a bad checksum", (t: Buffer) => { const b = Buffer.from(t); b[0] ^= 1; return b; }],
  ["a name record without an entry", () => rawTarOf([{ name: "././@LongLink", type: "L", data: "x\0" }])],
])("treats %s as an unreadable archive", async (_label, damage) => {
  const r = await checkTar(damage(rawTarOf([sym("l", "x")])));
  expect(r.status).toBe(2); expect(r.stderr).toContain("could not check the archive");
});
it("reads the archive the system tar writes, with names and targets over 100 bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-systar-")); dirs.push(dir);
  const mk = async (sub: string, target: string) => {
    const root = join(dir, sub, "tree"); await mkdir(join(root, longName), { recursive: true });
    await writeFile(join(root, "file.txt"), "x"); await symlink(target, join(root, longName, "link-" + "n".repeat(100)));
    execFileSync("tar", ["cf", join(dir, sub + ".tar"), "-C", root, longName + "/link-" + "n".repeat(100), "file.txt"]);
    return spawnSync("node", ["-e", await archiveJs(), join(dir, sub + ".tar")], { encoding: "utf8" });
  };
  const inside = await mk("inside", "../" + longTarget); expect(inside.status, inside.stderr).toBe(0);
  const outside = await mk("outside", "../../" + longTarget); expect(outside.status).toBe(1);
  expect(outside.stderr).toContain(`-> ../../${longTarget} (its target leaves the tree)`);
});

const linkCases: [string, (w: Awaited<ReturnType<typeof world>>) => Promise<void>, string][] = [
  ["a link to a neighbor of the worktree", w => symlink("../neighbor", join(w.repo, "outside-link")), "outside-link -> ../neighbor"],
  ["a chain that leaves through a subdirectory", async w => { await symlink("../../neighbor", join(w.repo, "pkg", "step")); await symlink("pkg/step", join(w.repo, "chain")); }, "pkg/step -> ../../neighbor"],
  ["an absolute link into the source checkout", w => symlink(join(w.repo, "edit.txt"), join(w.repo, "abs-link")), "abs-link -> " + "/"],
  ["a dangling link outside", w => symlink("../../nowhere", join(w.repo, "ghost")), "ghost -> ../../nowhere"],
];
const noRemoteWork = (log: string) => { for (const call of ["terminal run", "file write", "slots clock", "slots config"]) expect(log, call).not.toContain(call); };
describe.each<[string, string[]]>([["plain", []], ["Git", ["--git"]]])("a %s run refuses a link that leaves the tree", (_mode, mode) => {
  it.each(linkCases)("%s: retries locally before any remote work", async (_label, setup, text) => {
    const w = await world(); await setup(w);
    const r = await runSh(w.args('echo "$HOME" | grep -q "$FAKE_HOME" && echo remote || echo local; exit 5', [...mode, "--check-docker-clock"]), { cwd: w.repo, encoding: "utf8", env: w.env({ CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: clockResult("clock-range -1000 1000") }) });
    expect(r.status, r.stderr).toBe(5); expect(r.stdout).toBe("local\n");
    expect(r.stderr).toContain("it holds a link the other host could not follow"); expect(r.stderr).toContain(text);
    expect(r.stderr).toContain("rule without a trailing slash in .git/info/exclude"); expect(r.stderr).toContain("retrying locally");
    noRemoteWork(await w.log());
    expect(doneLines(await w.log())[0]).toBe("slots done use-1 --outcome setup-failed --setup-step archive");
  });
  it("stops a targeted run with exit 69 and finishes its use once, without a retry", async () => {
    const w = await world(); await symlink("../neighbor", join(w.repo, "outside-link"));
    const r = await runSh(targetArgs(w, "echo ran", "host_example", [...mode]), { cwd: w.repo, encoding: "utf8", env: w.env({ TARGET_GRANT: targetGrant() }) });
    expect(r.status, r.stderr).toBe(69); expect(r.stdout).toBe(""); expect(r.stderr).toContain("outside-link -> ../neighbor");
    noRemoteWork(await w.log());
    expect(doneLines(await w.log())).toEqual(["slots done use-11 --outcome setup-failed --setup-step archive"]);
  });
  it("sends a tree whose links stay inside, and the links still work there", async () => {
    const w = await world();
    await symlink("a.txt", join(w.repo, "pkg", "inner")); await symlink("pkg", join(w.repo, "dirlink")); await symlink("../not-yet", join(w.repo, "pkg", "dangling"));
    const r = await runSh(w.args('echo "$HOME" | grep -q "$FAKE_HOME" && echo remote || echo local; cat dirlink/inner; readlink pkg/dangling; test ! -e pkg/dangling && echo dangles', mode), { cwd: w.repo, encoding: "utf8", env: w.env() });
    expect(r.status, r.stderr).toBe(0); expect(r.stdout).toBe("remote\ntracked../not-yet\ndangles\n");
    expect(r.stderr).not.toContain("could not follow");
  });
});
it("keeps the refusal when --include is combined with a link that leaves the tree, and ships without it", async () => {
  const w = await world();
  await symlink("../neighbor", join(w.repo, "outside-link"));
  const refused = await runSh(w.args("echo ran; exit 5", ["--git", "--include", "out/report.txt"]), { cwd: w.repo, encoding: "utf8", env: w.env() });
  expect(refused.status, refused.stderr).toBe(5); expect(refused.stderr).toContain("outside-link -> ../neighbor"); noRemoteWork(await w.log());
  await rm(join(w.repo, "outside-link"));
  const sent = await runSh(w.args("cat out/report.txt", ["--git", "--include", "out/report.txt"]), { cwd: w.repo, encoding: "utf8", env: w.env() });
  expect(sent.status, sent.stderr).toBe(0); expect(sent.stdout).toBe("old-ignored\n");
});
it("hashes the written archive: a second run of an unchanged tree after a read does not unpack the mirror again", async () => {
  const w = await world(); await symlink("edit.txt", join(w.repo, "edit-link"));
  const first = await w.sh("cat edit-link");
  expect(first.status, first.stderr).toBe(0);
  const hash = await readFile(w.mirror + ".hash", "utf8");
  await readFile(join(w.repo, "edit.txt")); await readFile(join(w.repo, "pkg", "a.txt"));
  await writeFile(join(w.mirror, "pkg", "a.txt"), "edited in mirror");
  const second = await w.sh("cat pkg/a.txt");
  expect(second.stdout).toBe("edited in mirror\n"); // the mirror was not unpacked again
  expect(await readFile(w.mirror + ".hash", "utf8")).toBe(hash);
});
it("removes the scratch archive of a plain run once it is sent, before the command starts on the other host", async () => {
  const w = await world(); const tmp = join(w.dir, "tmp"); await mkdir(tmp);
  const r = await runSh(w.args("echo ran", []), { cwd: w.repo, encoding: "utf8", env: w.env({ TMPDIR: tmp, TAR_PROBE: "1" }) });
  expect(r.status, r.stderr).toBe(0); expect(await w.log()).toContain("terminal run");
  expect(await readFile(join(w.dir, "log.tar"), "utf8")).toBe("gone\n");
});
it("ships a valid empty archive from a worktree with no files", async () => {
  const w = await world(); const empty = join(w.dir, "empty-repo"); await mkdir(empty);
  execFileSync("git", ["init", "-q", empty]);
  const r = await runSh(w.args('echo "$HOME" | grep -q "$FAKE_HOME" && echo remote || echo local; ls -A | wc -l | tr -d " "', []), { cwd: empty, encoding: "utf8", env: w.env() });
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toBe("remote\n0\n");
  const log = await w.log(); expect(log).toContain("file write"); expect(log).toContain("terminal run"); expect(doneLines(log)).toEqual(["slots done use-1 --outcome exit:0"]);
});
describe.each<[string, string[]]>([["plain", []], ["Git", ["--git"]]])("a %s run interrupted while the archive is prepared", (_mode, mode) => {
  // The tar succeeds, then the wrapper receives TERM: the signal is recorded after the archive was built and checked.
  const signalingTar = async (w: Awaited<ReturnType<typeof world>>) => {
    const real = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
    await writeFile(join(w.bin, "tar"), `#!/bin/sh\n"${real}" "$@"; rc=$?\ncase "$1" in cf|-cf) kill -TERM $PPID ;; esac\nexit $rc\n`, { mode: 0o755 });
  };
  it("exits 130 with no clock probe, upload or terminal call", async () => {
    const w = await world(); await signalingTar(w);
    const r = await runSh(w.args("echo must-not-run", [...mode, "--check-docker-clock"]), { cwd: w.repo, encoding: "utf8", env: w.env({ CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: clockResult("clock-range -1000 1000") }) });
    expect(r.status, r.stderr).toBe(130); expect(r.stdout).toBe("");
    noRemoteWork(await w.log());
  });
  it("exits 130 on a targeted run too, with one done", async () => {
    const w = await world(); await signalingTar(w);
    const r = await runSh(targetArgs(w, "echo must-not-run", "host_example", [...mode, "--check-docker-clock"]), { cwd: w.repo, encoding: "utf8", env: w.env({ TARGET_GRANT: targetGrant(), CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: clockResult("clock-range -1000 1000") }) });
    expect(r.status, r.stderr).toBe(130); expect(r.stdout).toBe("");
    const log = await w.log(); noRemoteWork(log);
    expect(doneLines(log)).toHaveLength(1);
  });
});
describe("a plain run signaled after the archive is compressed", () => {
  it("exits 130 before the upload when the signal comes during a successful compression", async () => {
    const w = await world();
    const ready = join(w.dir, "gzip-ready"), resume = join(w.dir, "gzip-resume");
    const real = execFileSync("which", ["gzip"], { encoding: "utf8" }).trim();
    await writeFile(join(w.bin, "gzip"), `#!/bin/sh\n"${real}" "$@"; rc=$?\ntouch "$GZIP_READY"; ${boundedWait("$GZIP_RESUME", { predicate: "-e" })}\nexit $rc\n`, { mode: 0o755 });
    const child = launch(w.args("echo must-not-run", []), { cwd: w.repo, env: w.env({ GZIP_READY: ready, GZIP_RESUME: resume }), detached: true });
    let stdout = ""; child.stdout!.on("data", data => { stdout += String(data); });
    await waitFor(ready); child.kill("SIGTERM"); await writeFile(resume, "");
    expect(await exited(child)).toBe(130); expect(stdout).toBe("");
    noRemoteWork(await w.log());
  });
  it("exits 130 before the command starts when the signal comes during the upload, and takes the copy away", async () => {
    const w = await world();
    const r = await runSh(w.args("echo must-not-run", []), { cwd: w.repo, encoding: "utf8", env: w.env({ TERM_AFTER_WRITE: "1" }) });
    expect(r.status, r.stderr).toBe(130); expect(r.stdout).toBe("");
    const log = await w.log();
    expect(log).toContain("file write"); expect(log).not.toContain("terminal run");
    expect(log).toMatch(/^file remove --yes --recursive .*bb-slots-u-term_/m); // the whole folder of the attempt, parts and control file included
  });
});
it.runIf(process.platform === "darwin")("accepts a chain only when open() on the extracted macOS copy resolves it, even under a symlinked directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-chain-")); dirs.push(dir);
  const reals = await realpath(dir);
  for (const n of [30, 31, 32, 33]) {
    const src = join(dir, `src${n}`), out = join(dir, `out${n}`), tarFile = join(dir, `a${n}.tar`);
    await mkdir(src); await mkdir(out); await writeFile(join(src, "end.txt"), "x");
    for (let i = 1; i <= n; i++) await symlink(i === n ? "end.txt" : `l${i + 1}`, join(src, `l${i}`));
    execFileSync("tar", ["cf", tarFile, "-C", src, "."]); execFileSync("tar", ["xf", tarFile, "-C", out]);
    const accepted = spawnSync("node", ["-e", await archiveJs(), tarFile], { encoding: "utf8" }).status === 0;
    const opens = (path: string) => { try { closeSync(openSync(path, "r")); return true; } catch { return false; } };
    // the path as the system gives it (tmpdir() lies under a symlinked /var) and the real one: an accepted chain must open from both
    if (accepted) { expect(opens(join(out, "l1")), `${n} links through ${dir}`).toBe(true); expect(opens(join(reals, `out${n}`, "l1")), `${n} links through ${reals}`).toBe(true); }
    expect(accepted, `${n} links`).toBe(n <= 31);
  }
});
describe.each<[string, string[]]>([["plain", []], ["Git", ["--git"]]])("a %s run whose compressor fails", (_mode, mode) => {
  const failingGzip = async (w: Awaited<ReturnType<typeof world>>) => {
    await writeFile(join(w.bin, "gzip"), "#!/bin/sh\necho partial\nexit 3\n", { mode: 0o755 });
  };
  it("is a setup failure before any upload or terminal, and retries locally", async () => {
    const w = await world(); await failingGzip(w);
    const r = await runSh(w.args('echo "$HOME" | grep -q "$FAKE_HOME" && echo remote || echo local; exit 5', mode), { cwd: w.repo, encoding: "utf8", env: w.env() });
    expect(r.status, r.stderr).toBe(5); expect(r.stdout).toBe("local\n"); expect(r.stderr).toContain("retrying locally");
    noRemoteWork(await w.log());
    expect(doneLines(await w.log())[0]).toBe("slots done use-1 --outcome setup-failed --setup-step archive --setup-error archive-failed");
  });
  it("stops a targeted run with exit 69", async () => {
    const w = await world(); await failingGzip(w);
    const r = await runSh(targetArgs(w, "echo ran", "host_example", [...mode]), { cwd: w.repo, encoding: "utf8", env: w.env({ TARGET_GRANT: targetGrant() }) });
    expect(r.status, r.stderr).toBe(69); expect(r.stdout).toBe("");
    noRemoteWork(await w.log());
    expect(doneLines(await w.log())).toEqual(["slots done use-11 --outcome setup-failed --setup-step archive --setup-error archive-failed"]);
  });
});
describe.each<[string, string[]]>([["plain", []], ["Git", ["--git"]]])("a %s archive failure with unavailable diagnostics", (_mode, mode) => {
  it.each(["gzip", "split", "base64"])("records a %s failure without uploading", async tool => {
    const w = await world();
    const tmp = join(w.dir, "tmp"); await mkdir(tmp);
    const real = execFileSync("which", [tool], { encoding: "utf8" }).trim();
    await writeFile(join(w.bin, tool), `#!/bin/sh\nd=$(find "$TMPDIR" -name 'slots-run.*' -type d | head -1)\ncase "$*" in *upload.tar*|*upload.gz*) fail=1 ;; "") [ -n "$d" ] && ls "$d"/upload.part.* >/dev/null 2>&1 && fail=1 ;; esac\nif [ "$fail" = 1 ]; then echo partial; ${tool === "gzip" ? "sleep 0.2;" : ""} rm -f "$d/err"; mkdir "$d/err"; exit 1; fi\nexec "${real}" "$@"\n`, { mode: 0o755 });
    await writeFile(join(w.bin, "touch"), '#!/bin/sh\ncase "$*" in *compress-failed*) exit 1 ;; esac\nexec /usr/bin/touch "$@"\n', { mode: 0o755 });
    const r = await runSh(w.args("echo local", mode), { cwd: w.repo, encoding: "utf8", env: w.env({ TMPDIR: tmp }) });
    expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain("local");
    expect(r.stderr).toContain(tool === "gzip" ? "could not compress the archive" : tool === "split" ? "could not split the compressed archive" : "could not encode the archive");
    noRemoteWork(await w.log());
    expect(doneLines(await w.log())[0]).toContain("--setup-step archive --setup-error archive-failed");
  });
});
it.each(["gzip", "split"])("removes archive scratch after a failing %s before the local retry", async tool => {
  const w = await world(); const tmp = join(w.dir, "tmp"); await mkdir(tmp);
  await writeFile(join(w.bin, tool), tool === "split" ? '#!/bin/sh\nprintf partial > "$4aa"\nexit 3\n' : "#!/bin/sh\necho partial\nexit 3\n", { mode: 0o755 });
  const command = 'test -n "$(find "$SLOTS_TEST_SCRATCH" -maxdepth 1 -type d -name "slots-run.*" -print -quit)" || exit 99; for f in "$SLOTS_TEST_SCRATCH"/slots-run.*/upload.tar "$SLOTS_TEST_SCRATCH"/slots-run.*/upload.gz "$SLOTS_TEST_SCRATCH"/slots-run.*/upload.part.* "$SLOTS_TEST_SCRATCH"/slots-run.*/encoded; do if [ -e "$f" ]; then echo scratch-left; exit 5; fi; done; echo scratch-gone; exit 5';
  const result = await runSh(w.args(command), { cwd: w.repo, env: w.env({ TMPDIR: tmp, SLOTS_TEST_SCRATCH: tmp }), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(5); expect(result.stdout).toBe("scratch-gone\n");
  expect(result.stderr).toContain("retrying locally");
  expect(doneLines(await w.log())[0]).toContain("--setup-step archive --setup-error archive-failed");
});
it("a plain run whose hash of the archive fails is a setup failure before any upload", async () => {
  const w = await world();
  const real = execFileSync("which", ["shasum"], { encoding: "utf8" }).trim();
  // fails only for the tar archive of the worktree (the ustar magic at byte 257); every other use keeps working
  await writeFile(join(w.bin, "shasum"), `#!/bin/sh\nf=$(mktemp); cat >"$f"; if [ "$(dd if="$f" bs=1 skip=257 count=5 2>/dev/null)" = ustar ]; then rm -f "$f"; exit 3; fi; "${real}" "$@" <"$f"; rc=$?; rm -f "$f"; exit $rc\n`, { mode: 0o755 });
  const r = await w.sh('echo "$HOME" | grep -q "$FAKE_HOME" && echo remote || echo local; exit 5');
  expect(r.status, r.stderr).toBe(5); expect(r.stdout).toBe("local\n"); expect(r.stderr).toContain("retrying locally");
  noRemoteWork(await w.log());
  expect(doneLines(await w.log())[0]).toBe("slots done use-1 --outcome setup-failed --setup-step archive");
});
describe.each<[string, string[]]>([["plain", []], ["Git", ["--git"]]])("a %s run whose tar fails after writing bytes", (_mode, mode) => {
  const failingTar = async (w: Awaited<ReturnType<typeof world>>) => {
    const real = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
    await writeFile(join(w.bin, "tar"), `#!/bin/sh\n"${real}" "$@"; rc=$?\ncase "$1" in cf|-cf) exit 3 ;; esac\nexit $rc\n`, { mode: 0o755 });
  };
  it("is a setup failure before any clock probe, upload or terminal, and retries locally", async () => {
    const w = await world(); await failingTar(w);
    const r = await runSh(w.args('echo "$HOME" | grep -q "$FAKE_HOME" && echo remote || echo local; exit 5', [...mode, "--check-docker-clock"]), { cwd: w.repo, encoding: "utf8", env: w.env({ CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: clockResult("clock-range -1000 1000") }) });
    expect(r.status, r.stderr).toBe(5); expect(r.stdout).toBe("local\n"); expect(r.stderr).toContain("retrying locally");
    noRemoteWork(await w.log());
    expect(doneLines(await w.log())[0]).toBe("slots done use-1 --outcome setup-failed --setup-step archive --setup-error archive-failed");
  });
  it("removes the partial archive before the local retry starts", async () => {
    const w = await world(); await failingTar(w);
    const tmp = join(w.dir, "tmp"); await mkdir(tmp);
    const r = await runSh(w.args('test -n "$(find "$SLOTS_TEST_SCRATCH" -maxdepth 1 -type d -name "slots-run.*" -print -quit)" || exit 99; if ls "$SLOTS_TEST_SCRATCH"/slots-run.*/upload.tar >/dev/null 2>&1; then echo archive-left; else echo archive-gone; fi; exit 5', mode), { cwd: w.repo, encoding: "utf8", env: w.env({ TMPDIR: tmp, SLOTS_TEST_SCRATCH: tmp }) });
    expect(r.status, r.stderr).toBe(5); expect(r.stdout).toBe("archive-gone\n"); expect(r.stderr).toContain("retrying locally");
  });
  it("stops a targeted run with exit 69", async () => {
    const w = await world(); await failingTar(w);
    const r = await runSh(targetArgs(w, "echo ran", "host_example", [...mode]), { cwd: w.repo, encoding: "utf8", env: w.env({ TARGET_GRANT: targetGrant() }) });
    expect(r.status, r.stderr).toBe(69); expect(r.stdout).toBe("");
    noRemoteWork(await w.log());
    expect(doneLines(await w.log())).toEqual(["slots done use-11 --outcome setup-failed --setup-step archive --setup-error archive-failed"]);
  });
});

// --- Remote cleanup: mirrors, transfer folders, result folders and the unreturned marker ---
const DAY = 86400;
const agedBy = async (p: string, days: number) => { const t = Date.now() / 1000 - days * DAY; await utimes(p, t, t); };
const OLD = "0123456789abcdef", OLD2 = "fedcba9876543210", OWN = "aaaaaaaaaaaaaaaa";
/** `df` shim: `seq` reports the successive words of DF_SEQ call after call; `badexit` prints a valid row for DF_KB free and exits 1; `fixed` reports DF_KB free; `count` reports DF_BASE_KB plus DF_STEP_KB for every mirror folder (a name without a dot) gone since DF_TOTAL were there; `fail` and `garbage` give no reading. */
const DF_SHIM = `#!/bin/sh
case "$DF_MODE" in fail) exit 1 ;; badexit) echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "/dev/disk9s1 1000000000 1 $DF_KB 1% /"; exit 1 ;; garbage) echo "df: no table here"; exit 0 ;; esac
if [ "$DF_MODE" = seq ]; then
  # the nth call (counted in DF_COUNT) reports the nth word of DF_SEQ in KB, the last word once they run out
  n=$(cat "$DF_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DF_COUNT"
  i=0; free=; for w in $DF_SEQ; do i=$((i + 1)); free=$w; [ "$i" -lt "$n" ] || break; done
elif [ "$DF_MODE" = count ]; then
  n=0; for d in "$DF_WORK"/*; do if [ -d "$d" ]; then case \${d##*/} in *.*) ;; *) n=$((n + 1)) ;; esac; fi; done
  free=$((DF_BASE_KB + (DF_TOTAL - n) * DF_STEP_KB))
else free=$DF_KB; fi
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/disk9s1 1000000000 1 $free 1% /"
`;
async function plHelper() {
  const pl = await SUPERVISOR(), root = await realpath(await mkdtemp(join(tmpdir(), "slots-reap-"))); dirs.push(root);
  const base = join(root, "work"); await mkdir(base);
  const perl = (...args: string[]) => spawnSync("perl", ["-e", pl, ...args], { encoding: "utf8" });
  const mirror = async (key: string, days: number, files: Record<string, string> = { "a.txt": "x" }) => {
    await mkdir(join(base, key));
    for (const [f, t] of Object.entries(files)) await writeFile(join(base, key, f), t);
    await agedBy(join(base, key), days);
  };
  const side = async (key: string, ext: string, days: number) => { await writeFile(join(base, `${key}.${ext}`), "m"); await agedBy(join(base, `${key}.${ext}`), days); };
  const shim = join(root, "df-shim"); await mkdir(shim);
  await writeFile(join(shim, "df"), DF_SHIM); await chmod(join(shim, "df"), 0o755);
  /** Runs the helper with the df shim first on PATH; `env` carries the shim's settings and any test hook. */
  const perlEnv = (env: Record<string, string>, ...args: string[]) => spawnSync("perl", ["-e", pl, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${shim}:${process.env.PATH}`, DF_WORK: base, ...env } });
  return { root, base, perl, perlEnv, shim, mirror, side, has: (n: string) => exists(join(base, n)) };
}
it("reaps an old inactive mirror with its metadata, and leaves the own key, fresh mirrors, other names and links alone", async () => {
  const h = await plHelper();
  await h.mirror(OLD, 9); for (const e of ["hash", "manifest", "snap", "tgz", "new", "new.raw"]) await h.side(OLD, e, 9);
  await h.mirror(OLD2, 1); await h.side(OLD2, "manifest", 12); await h.side(OLD2, "hash", 12); // an old sidecar of a fresh mirror is no candidate
  await h.mirror(OWN, 20); await h.mirror("not-a-key", 20); await h.mirror(OLD + "-git", 3);
  const outside = join(h.root, "outside"); await mkdir(outside); await writeFile(join(outside, "keep.txt"), "k");
  await symlink(outside, join(h.base, "1111111111111111")); await writeFile(join(h.base, "2222222222222222"), "f"); await agedBy(join(h.base, "2222222222222222"), 20);
  for (let i = 0; i < 2; i++) { expect(h.perl("reap", h.base, OWN, "1").status).toBe(0); } // a second pass finds nothing more
  for (const n of [OLD, `${OLD}.hash`, `${OLD}.manifest`, `${OLD}.snap`, `${OLD}.tgz`, `${OLD}.new`, `${OLD}.new.raw`, `${OLD}.lock`]) expect(await h.has(n), n).toBe(false);
  expect(await h.has(`${OLD}.flock`)).toBe(true); // the lock file is never removed
  for (const n of [OLD2, `${OLD2}.hash`, `${OLD2}.manifest`, OWN, "not-a-key", `${OLD}-git`, "1111111111111111", "2222222222222222"]) expect(await h.has(n), n).toBe(true);
  expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("k");
});
it("does not wait for or take a mirror whose runner holds the lock, and takes it after the runner is gone", async () => {
  const h = await plHelper(); await h.mirror(OLD, 9);
  const holder = spawn("perl", ["-e", 'use Fcntl ":flock"; $| = 1; open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; print "locked\n"; <STDIN>;', join(h.base, `${OLD}.flock`)], { stdio: ["pipe", "pipe", "inherit"] });
  try {
    await new Promise<void>(resolve => holder.stdout.once("data", () => resolve()));
    const t0 = Date.now(); expect(h.perl("reap", h.base, OWN, "1").status).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5000); expect(await h.has(OLD)).toBe(true);
    holder.stdin.end(); await exited(holder);
    expect(h.perl("reap", h.base, OWN, "1").status).toBe(0); expect(await h.has(OLD)).toBe(false);
  } finally { holder.kill("SIGKILL"); }
});
it("skips a mirror with an unmarked legacy directory lock, and takes over a stale lock of this version", async () => {
  const h = await plHelper(); await h.mirror(OLD, 9); await h.mirror(OLD2, 9);
  await mkdir(join(h.base, `${OLD}.lock`)); // a legacy runner may be active: no marker, never touched
  await mkdir(join(h.base, `${OLD2}.lock`)); await writeFile(join(h.base, `${OLD2}.lock`, "flock-owner"), ""); // left by a runner of this version that died
  expect(h.perl("reap", h.base, OWN, "1").status).toBe(0);
  expect(await h.has(OLD)).toBe(true); expect(await h.has(`${OLD}.lock`)).toBe(true);
  expect(await h.has(OLD2)).toBe(false); expect(await h.has(`${OLD2}.lock`)).toBe(false);
});
it("keeps a mirror while its unreturned marker is unexpired, drops expired markers, and does nothing to other keys when told not to", async () => {
  const h = await plHelper(); await h.mirror(OLD, 9); await h.mirror(OLD2, 9);
  await h.side(OLD, "unreturned.abc", 2); await h.side(OLD2, "unreturned.abc", 9);
  await h.side(OWN, "unreturned.old", 9); await h.side(OWN, "unreturned.new", 2);
  expect(h.perl("reap", h.base, OWN, "").status).toBe(0);
  expect(await h.has(OLD)).toBe(true); expect(await h.has(OLD2)).toBe(true); expect(await h.has(`${OWN}.unreturned.old`)).toBe(false); expect(await h.has(`${OWN}.unreturned.new`)).toBe(true);
  expect(h.perl("reap", h.base, OWN, "1").status).toBe(0);
  expect(await h.has(OLD)).toBe(true); expect(await h.has(`${OLD}.unreturned.abc`)).toBe(true); // 2 days after its last stamp: still protected
  expect(await h.has(OLD2)).toBe(false); expect(await h.has(`${OLD2}.unreturned.abc`)).toBe(false);
  await agedBy(join(h.base, `${OLD}.unreturned.abc`), 9);
  expect(h.perl("reap", h.base, OWN, "1").status).toBe(0); expect(await h.has(OLD)).toBe(false); expect(await h.has(`${OLD}.unreturned.abc`)).toBe(false);
});
it("finishes a cut-short removal by the age of each leftover", async () => {
  const h = await plHelper();
  await h.side(OLD, "hash", 9); await h.side(OLD, "manifest", 9); await h.side(OLD, "snap", 1);
  expect(h.perl("reap", h.base, OWN, "1").status).toBe(0);
  expect(await h.has(`${OLD}.hash`)).toBe(false); expect(await h.has(`${OLD}.manifest`)).toBe(false); expect(await h.has(`${OLD}.snap`)).toBe(true);
});
it("sweeps transfer folders, result folders and old-protocol sets only when their newest entry is old enough", async () => {
  const h = await plHelper(), ud = join(h.root, "up"), rd = join(h.root, "returns"); await mkdir(ud); await mkdir(rd);
  const file = async (p: string, days: number) => { await mkdir(join(p, ".."), { recursive: true }); await writeFile(p, "x"); await agedBy(p, days); };
  const set = async (dir: string, name: string, entries: [string, number][], dirDays: number) => { for (const [f, d] of entries) await file(join(dir, name, f), d); await agedBy(join(dir, name), dirDays); };
  await set(ud, "bb-slots-u-term_aaaaaaaaaa", [["upload.b64.part.1", 3], ["input.b64", 3], ["ready", 3]], 3);   // 3 days: gone
  await set(ud, "bb-slots-u-term_bbbbbbbbbb", [["upload.b64.part.1", 3], ["input.b64", 0]], 3); // a fresh member, the input archive included, keeps the whole set
  await set(ud, "bb-slots-u-term_cccccccccc", [["upload.b64.part.1", 9]], 9);   // the current attempt
  await set(ud, "bb-slots-u-term_dddddddddd", [["upload.b64.part.1", 1]], 1);   // under 48 hours
  await set(ud, "bb-slots-notes", [["a", 20]], 20);                              // not a managed name
  const outside = join(h.root, "outside"); await mkdir(outside); await writeFile(join(outside, "k"), "k"); await symlink(outside, join(ud, "bb-slots-u-term_eeeeeeeeee"));
  await file(join(ud, "bb-slots-term_ffffffffff.b64.part.1"), 9); await file(join(ud, "bb-slots-term_ffffffffff.ret.meta"), 9);  // old set: gone
  await file(join(ud, "bb-slots-term_gggggggggg.b64.part.1"), 9); await file(join(ud, "bb-slots-term_gggggggggg.ret.1"), 2);     // one newer member keeps the set
  await file(join(ud, "bb-slots-term_hhhhhhhhhh.in.b64"), 2);                                                                      // no longer a one-day limit
  await file(join(ud, "bb-slots-term_iiiiiiiiii.b64"), 20); await file(join(ud, "bb-slots-notes.txt"), 20);                        // not old-protocol names
  await set(rd, "term_jjjjjjjjjj", [["ret.meta", 9]], 9);    // 9 days: gone
  await set(rd, "term_kkkkkkkkkk", [["ret.meta", 7]], 7);    // under 8 days
  await set(rd, "term_cccccccccc", [["ret.meta", 20]], 20);  // the current attempt
  expect(h.perl("sweep", ud, rd, "term_cccccccccc").status).toBe(0);
  const left = async (d: string) => (await readdir(d)).sort();
  expect(await left(ud)).toEqual(["bb-slots-notes", "bb-slots-notes.txt", "bb-slots-term_gggggggggg.b64.part.1", "bb-slots-term_gggggggggg.ret.1", "bb-slots-term_hhhhhhhhhh.in.b64",
    "bb-slots-term_iiiiiiiiii.b64", "bb-slots-u-term_bbbbbbbbbb", "bb-slots-u-term_cccccccccc", "bb-slots-u-term_dddddddddd", "bb-slots-u-term_eeeeeeeeee"]);
  expect(await left(rd)).toEqual(["term_cccccccccc", "term_kkkkkkkkkk"]); expect(await readFile(join(outside, "k"), "utf8")).toBe("k");
});
it("keeps the return state private to this account under an open umask", async () => {
  const w = await world();
  const r = await runSh(["-c", 'umask 022; exec sh "$0" "$@"', ...w.args("true")], { cwd: w.repo, encoding: "utf8", env: w.env() });
  expect(r.status).toBe(0);
  const root = join(w.local, ".bb-slots", "return-state"), [file] = await readdir(root);
  expect((await stat(root)).mode & 0o777).toBe(0o700);
  expect((await stat(join(root, file!))).mode & 0o777).toBe(0o600);
});
it("marks a run's files unreturned until the return is complete, and warns at the next run while the marker lives", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work");
  const first = await w.sh('mkdir -p out; echo hi > out/x.txt; ls "$HOME/.bb-slots/work"');
  expect(first.status).toBe(0); expect(first.stdout).toContain(`${w.key}.unreturned.`); // there while the command runs
  expect((await readdir(work)).filter(f => f.includes(".unreturned."))).toEqual([]); expect(await returnFiles(w)).toEqual([]); // complete: marker and result folder are gone
  expect(await w.read("out/x.txt")).toBe("hi\n");
  const [done] = Object.values(await returnStates(w));
  expect(done).toMatch(new RegExp(`^pid=[0-9]+\nuse=use-1\nkey=${w.key}\nhost=host_example\nresult=complete\n$`));
  // A local edit during the return keeps part of it back: the marker and the result folder stay.
  const partial = await w.sh("echo changed > edit.txt", { SLOTS_RUN_TEST_AT_place: 'echo created > "$REPO/edit.txt"' });
  expect(partial.stderr).toContain("kept your local version of: edit.txt"); expect(partial.stderr).toContain("stays in ~/.bb-slots/returns/term_");
  const marks = (await readdir(work)).filter(f => f.includes(".unreturned.")); expect(marks).toHaveLength(1);
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
  const marker = await readFile(join(work, marks[0]!), "utf8");
  expect(marker).toMatch(/^attempt=term_[a-z0-9]{10}\nreturns=.*\.bb-slots\/returns\/term_[a-z0-9]{10}\nuse=use-1\n$/);
  const term = marker.match(/^attempt=(term_[a-z0-9]{10})$/m)![1]!;
  expect((await returnStates(w))[term]).toMatch(/\nresult=partial\nkept="edit\.txt"\n$/); // readable after the wrapper exited
  const next = await w.sh("echo again");
  expect(next.stdout).toContain(`(use=use-1, run ${term}) did not confirm that its files came back`); expect(next.stdout).toContain(".bb-slots/returns/term_");
  await agedBy(join(work, marks[0]!), 9); // expired: neither a warning nor a marker is left
  const later = await w.sh("echo later");
  expect(later.stdout).not.toContain("did not confirm"); expect((await readdir(work)).filter(f => f.includes(".unreturned."))).toEqual([]);
}, 60000);
it.each([
  ["a result part that cannot be read", { READ_FAIL: "1" }, "part-missing"],
  ["a marker that cannot be removed", { REMOVE_FAIL: "1" }, "marker-left"],
  ["an interrupt during the apply", { SLOTS_RUN_TEST_AT_placed: "kill -INT $(ps -o ppid= -p $PPID)" }, "interrupted"],
])("keeps why a return did not finish after the wrapper exited: %s", async (_name, extra, result) => {
  const w = await world();
  await w.sh("mkdir -p out; echo remote > out/x.txt", extra);
  expect(Object.values(await returnStates(w))).toEqual([expect.stringContaining(`\nresult=${result}\n`)]);
  expect(await unreturned(w)).toHaveLength(1);
}, 60000);
it("counts kept files and deletions that already hold what came back as returned", async () => {
  const w = await world();
  const r = await w.sh('echo new > edit.txt; rm pkg/a.txt; echo new > "$REPO/edit.txt"; rm "$REPO/pkg/a.txt"');
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).not.toContain("kept your local version");
  expect(await unreturned(w)).toEqual([]); expect(await returnFiles(w)).toEqual([]);
  expect(Object.values(await returnStates(w))).toEqual([expect.stringMatching(/\nresult=complete\n$/)]);
  expect((await w.sh("echo again")).stdout).not.toContain("did not confirm");
}, 60000);
it("names every kept path of a very large return", async () => {
  const root = await mkdtemp(join(tmpdir(), "slots-apply-")); dirs.push(root);
  // One kept deletion announced many times stands in for a large generated tree: nothing here may pass one argument per path.
  const count = 150_000, deleted = Buffer.from("a\0".repeat(count)), at = (f: string) => join(root, f);
  await writeFile(at("a"), "mine"); await writeFile(at("base.json"), "{}"); await writeFile(at("files"), "a\n"); await writeFile(at("del"), deleted.toString("base64"));
  const r = spawnSync("node", ["-e", await embeddedScript("APPLY_JS"), root, at("base.json"), at("files"), at("del"), "0", String(deleted.length), String(count), String(deleted.length), "machine", "mirror"],
    { encoding: "utf8", env: { ...process.env, SLOTS_RUN_APPLY_RESULT: at("result"), SLOTS_RUN_APPLY_NAMES: at("names") } });
  expect(r.status, r.stderr).toBe(0);
  expect(await readFile(at("result"), "utf8")).toBe("partial");
  expect((await readFile(at("names"), "utf8")).split("\n")).toHaveLength(count + 1);
}, 60000);
it.each([
  ["an executable bit set here", 'echo new > edit.txt; echo new > "$REPO/edit.txt"; chmod 755 "$REPO/edit.txt"'],
  ["a private mode there", 'echo new > edit.txt; chmod 600 edit.txt; echo new > "$REPO/edit.txt"; chmod 644 "$REPO/edit.txt"'],
])("keeps the same bytes with another mode as not returned: %s", async (_name, command) => {
  const w = await world(), r = await w.sh(command);
  expect(r.stderr).toContain("kept your local version of: edit.txt");
  expect(await unreturned(w)).toHaveLength(1); expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
}, 60000);
it("a second run of the worktree while the first return is being applied leaves no false marker and says the first is still returning", async () => {
  const w = await world(), held = join(w.dir, "held"), go = join(w.dir, "go"), command = "mkdir -p out; echo same > out/x.txt";
  // The first apply stops just before it puts the file in place; the second run returns the same bytes there meanwhile.
  const hold = `: > '${held}'; i=0; while [ ! -e '${go}' ] && [ $i -lt 6000 ]; do sleep 0.01; i=$((i + 1)); done`;
  const first = launch(w.args(command), { cwd: w.repo, detached: true, env: w.env({ SLOTS_RUN_TEST_AT_place: hold }) });
  const result = exited(first);
  try {
    await waitFor(held);
    const second = await w.sh(command, { ACQUIRE_USE: "use-2" });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toMatch(/slots-run: the result of use=use-1 \(run term_[a-z0-9]{10}\) is still returning, nothing is lost/);
    expect(second.stdout).not.toContain("did not confirm");
    await writeFile(go, "");
    expect(await result).toBe(0);
  } finally { if (first.exitCode === null && first.signalCode === null) process.kill(-first.pid!, "SIGKILL"); }
  expect(await w.read("out/x.txt")).toBe("same\n");
  expect(await unreturned(w)).toEqual([]); expect(await returnFiles(w)).toEqual([]);
}, 90000);
it.each([
  ["has returned it", "pid=1\nresult=complete\n", /use=use-7 \(run term_abcdefghij\) has since come back, nothing is lost/],
  ["was killed", "pid=GONE\n", /\(use=use-7, run term_abcdefghij\) did not confirm/],
  ["ended with a part kept", "pid=1\nresult=partial\n", /\(use=use-7, run term_abcdefghij\) did not confirm/],
  ["is not of this machine", undefined, /\(use=use-7, run term_abcdefghij\) did not confirm/],
])("words the warning about an earlier run by its state here: the wrapper %s", async (_name, state, expected) => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), term = "term_abcdefghij";
  const result = join(w.home, ".bb-slots", "returns", term), states = join(w.local, ".bb-slots", "return-state");
  await mkdir(work, { recursive: true }); await mkdir(result, { recursive: true }); await mkdir(states, { recursive: true });
  await writeFile(join(result, "ret.meta"), "status=none\n");
  await writeFile(join(work, `${w.key}.unreturned.test`), `attempt=${term}\nuse=use-7\n`);
  // GONE: the pid of a process that has already ended.
  if (state) await writeFile(join(states, term), state.replace("GONE", String(spawnSync("true").pid)));
  const r = await w.sh("echo again");
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toMatch(expected);
}, 60000);
it("does not start the command when the transfer budget ran out before the launch, and runs it locally", async () => {
  const w = await world(), clock = join(w.dir, "clock"); await writeFile(clock, "1000000");
  const r = await w.sh("echo ran-here", { SLOTS_RUN_TEST_CLOCK: clock, CLOCK_AT_READY: String(1_000_000 + 7300) });
  expect(r.status).toBe(0); expect(r.stdout).toContain("ran-here"); expect(r.stderr).toContain("the transfer took longer than 120 minutes");
  const log = await w.log(); expect(log).not.toMatch(/terminal run [^\n]*--timeout 12h/); expect(log).toMatch(/file remove --yes --recursive --host host_example [^\n]*bb-slots-u-term_/);
  expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
});
it("refuses an incomplete or expired upload on the machine before the command, and the setup retry runs locally", async () => {
  for (const [env, text] of [[{ NO_READY: "1" }, "the upload to this machine is not complete"], [{ STALE_UPLOAD: "1" }, "older than 120 minutes"]] as const) {
    const w = await world(), r = await w.sh("echo ran-here", env);
    expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain(text); expect(r.stdout).toContain("ran-here"); expect(r.stderr).toContain("retrying locally");
    expect((await readdir(join(w.home, ".bb-slots", "work")).catch(() => [] as string[])).filter(f => f.includes(".unreturned."))).toEqual([]);
    expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-"))).toEqual([]);
  }
});
it.each([["after the result summary", "*/ret.meta"], ["after a result part", "*/ret.1"]])("applies nothing and keeps the result folder when the return budget ran out %s", async (_label, glob) => {
  const w = await world(), clock = join(w.dir, "clock"); await writeFile(clock, "1000000");
  const r = await w.sh("echo remote > newfile.txt", { SLOTS_RUN_TEST_CLOCK: clock, CLOCK_READ_GLOB: glob, CLOCK_AFTER_READ: String(1_000_000 + 1900) });
  expect(r.status).toBe(0); expect(r.stderr).toContain("within 30 minutes"); expect(r.stderr).toContain("~/.bb-slots/returns/term_");
  expect(await exists(join(w.repo, "newfile.txt"))).toBe(false);
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
  expect((await readdir(join(w.home, ".bb-slots", "work"))).filter(f => f.includes(".unreturned."))).toHaveLength(1);
}, 60000);
it("--no-sweep leaves other sessions' leftovers alone while the default run removes them", async () => {
  for (const flag of [false, true]) {
    const w = await world(), work = join(w.home, ".bb-slots", "work");
    await mkdir(join(work, OLD), { recursive: true }); await agedBy(join(work, OLD), 9);
    const orphan = join(w.dir, "bb-slots-u-term_zzzzzzzzzz"); await mkdir(orphan); await writeFile(join(orphan, "upload.b64.part.1"), "x"); await agedBy(join(orphan, "upload.b64.part.1"), 3); await agedBy(orphan, 3);
    const r = await runSh(w.args("echo hi", flag ? ["--no-sweep"] : []), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env() });
    expect(r.status, r.stderr).toBe(0);
    expect(await exists(join(work, OLD)), `mirror, no-sweep=${flag}`).toBe(flag); expect(await exists(orphan), `orphan, no-sweep=${flag}`).toBe(flag);
    expect((await readdir(w.dir)).filter(f => f.startsWith("bb-slots-u-term_") && f !== "bb-slots-u-term_zzzzzzzzzz")).toEqual([]); // its own parts always go
  }
}, 60000);

// --- Low disk: early removal of old mirrors (reap with a minimum of free bytes, and --reclaim-disk) ---
const GB = 1_000_000_000;
const K3 = "1111aaaa2222bbbb", K4 = "3333cccc4444dddd", K5 = "5555eeee6666ffff", K6 = "7777000088889999";
const ROOMY = { DF_MODE: "fixed", DF_KB: String(500 * 1_000_000) }; // about 500 GB free
/** Free space that grows by 30 GB for every mirror folder removed, starting near zero with `total` folders there. */
const shortOfSpace = (total: number, step = 30_000_000) => ({ DF_MODE: "count", DF_BASE_KB: "1000", DF_STEP_KB: String(step), DF_TOTAL: String(total) });
it("low space keeps a marked mirror, a mirror holding another mount and the current key, whatever their age, and removes only what is safe", async () => {
  const h = await plHelper();
  const nest = async (key: string, days: number) => { await mkdir(join(h.base, key, "mnt")); await agedBy(join(h.base, key), days); };
  await h.mirror(OLD, 12); await nest(OLD, 12);        // old, unmarked, with a nested mount (stubbed device change)
  await h.mirror(OLD2, 1); await nest(OLD2, 1);        // young, with a nested mount
  await h.mirror(K3, 9); await h.side(K3, "unreturned.abc", 9); // mirror and marker both over 8 days
  await h.mirror(K4, 2); await h.side(K4, "unreturned.def", 0);
  await h.mirror(K5, 9);                               // old, unmarked, plain: the only one that may go
  await h.mirror(OWN, 30);
  const env = { ...shortOfSpace(6), SLOTS_RUN_TEST_FOREIGN_DEV: "mnt" };
  expect(h.perlEnv(env, "reap", h.base, OWN, "1", String(20 * GB)).status).toBe(0);
  expect(await h.has(K5)).toBe(false);
  for (const n of [OLD, OLD2, K3, `${K3}.unreturned.abc`, K4, `${K4}.unreturned.def`, OWN]) expect(await h.has(n), n).toBe(true);
  // Never enough: the pressure pass walks every remaining candidate and still touches none of them.
  expect(h.perlEnv({ ...env, DF_TOTAL: "6" }, "reap", h.base, OWN, "1", String(500 * GB)).status).toBe(0);
  for (const n of [OLD, OLD2, K3, `${K3}.unreturned.abc`, K4, `${K4}.unreturned.def`, OWN]) expect(await h.has(n), n).toBe(true);
});
it("with healthy free space a minimum changes nothing: the same mirrors go by age as released", async () => {
  const h = await plHelper();
  await h.mirror(OLD, 9); await mkdir(join(h.base, OLD, "mnt")); await agedBy(join(h.base, OLD), 9);
  await h.mirror(OLD2, 1);
  await h.mirror(K3, 9); await h.side(K3, "unreturned.abc", 9);
  const r = h.perlEnv({ ...ROOMY, SLOTS_RUN_TEST_FOREIGN_DEV: "mnt" }, "reap", h.base, OWN, "1", String(20 * GB));
  expect(r.status).toBe(0); expect(r.stdout).toBe(""); // nothing is printed unless a reclaim is asked for
  expect(await h.has(OLD)).toBe(false); expect(await h.has(OLD2)).toBe(true);
  expect(await h.has(K3)).toBe(false); expect(await h.has(`${K3}.unreturned.abc`)).toBe(false); // an expired marker no longer protects, as released
  // A reclaim on the same healthy disk reports it: nothing to do, and it keeps even the expired-marker family whole
  await h.mirror(K4, 9); await h.side(K4, "unreturned.abc", 9);
  const reclaim = h.perlEnv(ROOMY, "reap", h.base, "", "1", String(20 * GB), "reclaim");
  expect(reclaim.stdout).toBe("nothing 0 0\n"); expect(await h.has(K4)).toBe(true);
});
it("under pressure the least recently used mirrors go first, one at a time, until df shows enough, and the current key stays", async () => {
  const h = await plHelper();
  await h.mirror(K3, 4); await h.mirror(K4, 3); await h.mirror(K5, 2); await h.mirror(K6, 1); await h.mirror(OWN, 7);
  await h.side(OWN, "unreturned.old", 20); // an expired marker of the current key: its protection stays while space is short
  // 6 GB freed per mirror, 10 GB wanted: two removals.
  expect(h.perlEnv(shortOfSpace(5, 6_000_000), "reap", h.base, OWN, "1", String(10 * GB)).status).toBe(0);
  expect(await h.has(K3)).toBe(false); expect(await h.has(K4)).toBe(false);
  for (const n of [K5, K6, OWN, `${OWN}.unreturned.old`]) expect(await h.has(n), n).toBe(true);
});
it("two overlapping pressure passes on one work folder: the second leaves the work to the first, so one removal that is enough is the only removal", async () => {
  const h = await plHelper(); await h.mirror(K3, 5); await h.mirror(K4, 4); await h.mirror(K5, 3);
  const slow = join(h.root, "slow-rm"), started = join(h.root, "rm-started"), go = join(h.root, "rm-go"); await mkdir(slow);
  await writeFile(join(slow, "rm"), `#!/bin/sh\n: > "${started}"\n${boundedWait(go, { predicate: "-e" })}\nexec /bin/rm "$@"\n`); await chmod(join(slow, "rm"), 0o755);
  // each removal frees 30 GB, 20 GB are wanted: the oldest mirror alone is enough
  const first = spawn("perl", ["-e", await SUPERVISOR(), "reap", h.base, OWN, "1", String(20 * GB)], { env: { ...process.env, PATH: `${slow}:${h.shim}:${process.env.PATH}`, DF_WORK: h.base, ...shortOfSpace(3) }, stdio: "ignore" });
  try {
    await waitFor(started); // the first pass holds the oldest mirror and the pressure lock, and is inside its removal
    const second = h.perlEnv(shortOfSpace(3), "reap", h.base, OWN, "1", String(20 * GB));
    expect(second.status).toBe(0);
    expect(await h.has(K4)).toBe(true); expect(await h.has(K5)).toBe(true); // it did not go on to the next mirrors on its old reading
    await writeFile(go, ""); await exited(first);
  } finally { first.kill("SIGKILL"); await writeFile(go, "").catch(() => {}); }
  expect(await h.has(K3)).toBe(false); expect(await h.has(K4)).toBe(true); expect(await h.has(K5)).toBe(true);
  // the lock is free again: a later pass can run
  expect(h.perlEnv(shortOfSpace(2), "reap", h.base, OWN, "1", String(40 * GB)).status).toBe(0); expect(await h.has(K4)).toBe(false);
});
it("a pressure removal reads the free space again under the locks, and keeps the mirror when enough was freed meanwhile", async () => {
  const h = await plHelper(); await h.mirror(K3, 5);
  const count = join(h.root, "df-count");
  // call 1: the start reading, 2: the check before the removal, 3: under the locks, after the walk: another pass freed space in between
  const env = { DF_MODE: "seq", DF_SEQ: `1000 1000 ${80 * 1_000_000}`, DF_COUNT: count };
  expect(h.perlEnv(env, "reap", h.base, OWN, "1", String(20 * GB)).status).toBe(0);
  expect(await h.has(K3)).toBe(true); expect(await readFile(count, "utf8")).toBe("3\n");
});
it("a mirror that cannot be removed is not counted: the reclaim says failed, and an ordinary pass leaves what it could not remove", async () => {
  const h = await plHelper(); await h.mirror(OLD, 9); await h.mirror(K3, 4);
  const stuck = join(h.root, "stuck"); await mkdir(stuck);
  await writeFile(join(stuck, "rm"), "#!/bin/sh\nexit 1\n"); await chmod(join(stuck, "rm"), 0o755);
  const r = h.perlEnv({ ...shortOfSpace(2), PATH: `${stuck}:${h.shim}:${process.env.PATH}` }, "reap", h.base, "", "1", String(20 * GB), "reclaim");
  expect(r.status).toBe(0); expect(r.stdout).toBe("failed 0 0\n");
  expect(await h.has(OLD)).toBe(true); expect(await h.has(K3)).toBe(true);
  // a removal that works, after one that did not, is counted alone
  const ok = h.perlEnv(shortOfSpace(2), "reap", h.base, "", "1", String(20 * GB), "reclaim");
  expect(ok.stdout).toMatch(/^ok [12] \d+\n$/);
});
it("under pressure a held flock, a legacy lock directory and any unreturned marker, old or fresh, keep their mirror", async () => {
  const h = await plHelper();
  await h.mirror(OLD, 7); await h.mirror(OLD2, 6); await h.mirror(K3, 5); await h.side(K3, "unreturned.old", 20);
  await h.mirror(K4, 4); await h.side(K4, "unreturned.new", 0); await h.mirror(K5, 1);
  await mkdir(join(h.base, `${OLD2}.lock`));      // a legacy runner may be active: no marker, never touched
  const holder = spawn("perl", ["-e", 'use Fcntl ":flock"; $| = 1; open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; print "locked\n"; <STDIN>;', join(h.base, `${OLD}.flock`)], { stdio: ["pipe", "pipe", "inherit"] });
  try {
    await new Promise<void>(resolve => holder.stdout.once("data", () => resolve()));
    expect(h.perlEnv(shortOfSpace(5), "reap", h.base, OWN, "1", String(20 * GB)).status).toBe(0);
    expect(await h.has(K5)).toBe(false);          // the one free to go, and enough once it has
    for (const n of [OLD, OLD2, `${OLD2}.lock`, K3, `${K3}.unreturned.old`, K4, `${K4}.unreturned.new`]) expect(await h.has(n), n).toBe(true);
  } finally { holder.stdin.end(); await exited(holder); holder.kill("SIGKILL"); }
});
it("without a usable df, or with an empty or zero minimum, nothing goes early while the ordinary age pass still runs", async () => {
  const cases: [string, Record<string, string>, string | undefined][] = [["failing df", { DF_MODE: "fail" }, String(20 * GB)], ["unparsable df", { DF_MODE: "garbage" }, String(20 * GB)],
    ["a plausible row from a df that exits 1", { DF_MODE: "badexit", DF_KB: "1000" }, String(20 * GB)],
    ["empty minimum", shortOfSpace(2), ""], ["zero minimum", shortOfSpace(2), "0"], ["no minimum", shortOfSpace(2), undefined]];
  for (const [name, env, min] of cases) {
    const h = await plHelper(); await h.mirror(OLD, 9); await h.mirror(OLD2, 2);
    const r = h.perlEnv(env, "reap", h.base, OWN, "1", ...(min === undefined ? [] : [min]), ...(min === undefined ? [] : ["reclaim"]));
    expect(r.status, name).toBe(0);
    expect(await h.has(OLD), `${name}: nine-day mirror`).toBe(false); expect(await h.has(OLD2), `${name}: young mirror`).toBe(true);
    if (min === String(20 * GB)) expect(r.stdout, `${name}: the reclaim says it could not read df`).toBe("skipped-df 1 0\n");
  }
});
it("--reclaim-disk frees space with no grant, upload, bb call or temporary folder, and prints exactly one line", async () => {
  const h = await plHelper();
  const home = join(h.root, "home"), work = join(home, ".bb-slots", "work"), tmp = join(h.root, "tmp"); await mkdir(work, { recursive: true }); await mkdir(tmp);
  const age = async (key: string, days: number) => { await mkdir(join(work, key)); await writeFile(join(work, key, "f"), "x"); await agedBy(join(work, key), days); };
  await age(OLD, 5); await age(OLD2, 3); await age(K3, 1);
  const run = (...args: string[]) => spawnSync("sh", [join(import.meta.dirname, "slots-run.sh"), ...args], { encoding: "utf8", env: { HOME: home, TMPDIR: tmp, PATH: `${h.shim}:/usr/bin:/bin`, DF_WORK: work, ...shortOfSpace(3, 6_000_000) } });
  const r = run("--reclaim-disk", String(10 * GB));
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toBe(`reclaim ok 2 ${2 * 6_000_000}\n`);
  expect(await exists(join(work, OLD))).toBe(false); expect(await exists(join(work, OLD2))).toBe(false); expect(await exists(join(work, K3))).toBe(true);
  expect(await readdir(tmp)).toEqual([]); // no temporary folder was made
  expect(run("--reclaim-disk", String(10 * GB)).stdout).toBe("reclaim nothing 0 0\n"); // free space is back above the minimum, so there is nothing left to do
  for (const args of [["--reclaim-disk"], ["--reclaim-disk", "0"], ["--reclaim-disk", "12x"], ["--reclaim-disk", "5", "6"]]) {
    const bad = run(...args); expect(bad.status, args.join(" ")).toBe(64); expect(bad.stdout).toBe("reclaim failed 0 0\n");
  }
  const unreadable = spawnSync("sh", [join(import.meta.dirname, "slots-run.sh"), "--reclaim-disk", String(10 * GB)], { encoding: "utf8", env: { HOME: home, TMPDIR: tmp, PATH: `${h.shim}:/usr/bin:/bin`, DF_WORK: work, DF_MODE: "fail" } });
  expect(unreadable.stdout).toBe("reclaim skipped-df 0 0\n");
});
it("the runner reads the minimum before the command words, passes it on, and skips the pressure pass with --no-sweep or without a setting", async () => {
  const config = JSON.stringify({ ok: true, data: { key: "diskFreeMinGb", value: 20, default: 20, set: true } });
  for (const [name, flag, disk] of [["setting on", false, config], ["--no-sweep", true, config], ["setting unreadable", false, ""]] as const) {
    const w = await world(), work = join(w.home, ".bb-slots", "work");
    await writeFile(join(w.bin, "df"), DF_SHIM); await chmod(join(w.bin, "df"), 0o755);
    for (const [key, days] of [[OLD, 3], [OLD2, 2]] as const) { await mkdir(join(work, key), { recursive: true }); await agedBy(join(work, key), days); }
    const r = await runSh(w.args("echo hi", flag ? ["--no-sweep"] : []), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env({ DISK_CONFIG: disk, DF_WORK: work, ...shortOfSpace(3) }) });
    expect(r.status, `${name}: ${r.stderr}`).toBe(0);
    const early = name === "setting on";
    expect(await exists(join(work, OLD)), `${name}: least recently used mirror`).toBe(!early); expect(await exists(join(work, OLD2)), `${name}: the next one`).toBe(true);
    expect(await exists(w.mirror), `${name}: own mirror`).toBe(true);
  }
}, 60000);
it("a command whose first words look like numbers or runner flags reaches it intact", async () => {
  const w = await world();
  const args = [join(import.meta.dirname, "slots-run.sh"), "--anywhere", "--est", "1m", "--job", "t", "--", "sh", "-c", 'printf "%s|" "$@"', "sh", "7", "--no-sweep", "", "12", "1000000000"];
  const r = await runSh(args, { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env({ DISK_CONFIG: JSON.stringify({ ok: true, data: { key: "diskFreeMinGb", value: 20 } }) }) });
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toBe("7|--no-sweep||12|1000000000|\n");
  expect(await w.log()).toContain("slots config get diskFreeMinGb --json"); // the setting was read, and the command words still arrived in order
});

// --- Review findings: lock holding, historical names, links, absolute deadlines, the marker, interrupted returns ---
it("holds the mirror lock until the removal ends even when the reaper is killed during it", async () => {
  const h = await plHelper(); await h.mirror(OLD, 9);
  const shim = join(h.root, "shim"); await mkdir(shim);
  const started = join(h.root, "rm-started"), go = join(h.root, "rm-go");
  await writeFile(join(shim, "rm"), `#!/bin/sh\n: > "${started}"\n${boundedWait(go, { predicate: "-e" })}\nexec /bin/rm "$@"\n`); await chmod(join(shim, "rm"), 0o755);
  const probe = () => spawnSync("perl", ["-e", 'use Fcntl ":flock"; open(F, ">>", $ARGV[0]) or exit 2; exit(flock(F, LOCK_EX | LOCK_NB) ? 0 : 1)', join(h.base, `${OLD}.flock`)]).status;
  const reaper = spawn("perl", ["-e", await SUPERVISOR(), "reap", h.base, OWN, "1"], { env: { ...process.env, PATH: `${shim}:${process.env.PATH}` }, stdio: "ignore" });
  try {
    await waitFor(started);
    reaper.kill("SIGKILL"); await exited(reaper);
    expect(probe()).toBe(1); // the removal it started still holds the lock
    expect(await h.has(OLD)).toBe(true);
    await writeFile(go, "");
    for (let i = 0; i < 200 && await h.has(OLD); i++) await sleep(25);
    expect(await h.has(OLD)).toBe(false);
    for (let i = 0; i < 100 && probe() !== 0; i++) await sleep(25);
    expect(probe()).toBe(0); // released only when the removal ended
  } finally { reaper.kill("SIGKILL"); await writeFile(go, "").catch(() => {}); }
  // The directory lock the dead reaper left carries its marker: the next runner takes it over, under the lock.
  expect(h.perl("takeover", join(h.base, `${OLD}.lock`)).status).toBe(0); expect(await h.has(`${OLD}.lock`)).toBe(false);
}, 30000);
it("removes only the historical names of the old protocol, and leaves an unrelated file that looks like one", async () => {
  const h = await plHelper(), ud = join(h.root, "up"), rd = join(h.root, "returns"); await mkdir(ud); await mkdir(rd);
  const gone = ["bb-slots-term_aaaaaaaaaa.b64.part.1", "bb-slots-term_aaaaaaaaaa.ret.meta", "bb-slots-term_aaaaaaaaaa.ret.meta.tmp", "bb-slots-term_aaaaaaaaaa.ret.del",
    "bb-slots-term_aaaaaaaaaa.ret.12", "bb-slots-term_aaaaaaaaaa.ret.p.aa", "bb-slots-term_aaaaaaaaaa.ret.tgz", "bb-slots-term_bbbbbbbbbb.in.b64", "bb-slots-term_iiiiiiiiii.in.b64"];
  const stay = ["bb-slots-notes.ret.1", "bb-slots-notes.in.b64", "bb-slots-mine.b64.part.1", "bb-slots-term_cccccccccc.ret.txt", "bb-slots-term_cccccccccc.ret.1.bak",
    "bb-slots-term_cccccccccc.b64.part.x", "bb-slots-term_cccccccccc.in.b64.old", "bb-slots-term_dddddddddd0.in.b64", "bb-slots-term_eee.in.b64",
    "bb-slots-term_XXXXXXXXXX.in.b64", "bb-slots-term_oooooooooo.in.b64", "bb-slots-term_ffffffffff.ret"];
  for (const n of [...gone, ...stay]) { await writeFile(join(ud, n), "x"); await agedBy(join(ud, n), 20); }
  expect(h.perl("sweep", ud, rd, "term_zzzzzzzzzz").status).toBe(0);
  expect((await readdir(ud)).sort()).toEqual([...stay].sort());
});
it("never follows a link in place of a lock file or lock directory, in the reaper, the takeover and the lock check", async () => {
  const h = await plHelper(), outside = join(h.root, "outside"); await mkdir(outside);
  await writeFile(join(outside, "target.flock"), ""); await mkdir(join(outside, "lockdir")); await writeFile(join(outside, "lockdir", "flock-owner"), ""); await writeFile(join(outside, "m"), "m");
  const K3 = "3333333333333333";
  await h.mirror(OLD, 9); await symlink(join(outside, "target.flock"), join(h.base, `${OLD}.flock`));       // the lock file is a link
  await h.mirror(OLD2, 9); await symlink(join(outside, "lockdir"), join(h.base, `${OLD2}.lock`));           // the lock directory is a link
  await h.mirror(K3, 9); await mkdir(join(h.base, `${K3}.lock`)); await symlink(join(outside, "m"), join(h.base, `${K3}.lock`, "flock-owner")); // the marker is a link
  expect(h.perl("reap", h.base, OWN, "1").status).toBe(0);
  for (const k of [OLD, OLD2, K3]) expect(await h.has(k), k).toBe(true);
  expect(await readFile(join(outside, "m"), "utf8")).toBe("m"); expect(await exists(join(outside, "lockdir", "flock-owner"))).toBe(true);
  expect((await stat(join(outside, "target.flock"))).size).toBe(0);
  expect(h.perl("takeover", join(h.base, `${OLD2}.lock`)).status).toBe(3);
  expect(h.perl("takeover", join(h.base, `${K3}.lock`)).status).toBe(3);
  expect(await exists(join(outside, "lockdir", "flock-owner"))).toBe(true); expect(await exists(join(outside, "m"))).toBe(true);
  await mkdir(join(h.base, "real.lock")); expect(h.perl("takeover", join(h.base, "real.lock")).status).toBe(1);   // no marker: the lock of an older runner stays
  await writeFile(join(h.base, "real.lock", "flock-owner"), ""); expect(h.perl("takeover", join(h.base, "real.lock")).status).toBe(0);
  // The lock check: the file open on fd 9 must be the very file at the path.
  await writeFile(join(h.base, "a.flock"), ""); await symlink(join(h.base, "a.flock"), join(h.base, "b.flock"));
  const lock = async (path: string) => spawnSync("sh", ["-c", 'exec 9>>"$1"; exec perl -e "$2" lock 9 "$3" plain', "sh", join(h.base, "a.flock"), await SUPERVISOR(), path], { encoding: "utf8" }).status;
  expect(await lock(join(h.base, "b.flock"))).toBe(1); expect(await lock(join(h.base, "a.flock"))).toBe(0);
});
it("refuses a link where the mirror lock file or lock directory should be, before anything is written through it", async () => {
  for (const kind of ["flock", "lock"] as const) {
    const w = await world(), work = join(w.home, ".bb-slots", "work"), outside = join(w.dir, "outside"); await mkdir(work, { recursive: true }); await mkdir(outside);
    await writeFile(join(outside, "f"), ""); await mkdir(join(outside, "d")); await writeFile(join(outside, "d", "flock-owner"), "");
    await symlink(kind === "flock" ? join(outside, "f") : join(outside, "d"), join(work, `${w.key}.${kind}`));
    const r = await w.sh("echo ran-here");
    expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain(kind === "flock" ? "is a link" : "is not a plain lock directory"); expect(r.stdout).toContain("ran-here");
    expect((await stat(join(outside, "f"))).size).toBe(0); expect(await exists(join(outside, "d", "flock-owner"))).toBe(true);
    expect(await exists(join(work, w.key))).toBe(false); // no mirror was made
  }
}, 60000);
/** Holds the kernel lock of a mirror, as another run from the same worktree does, until `stdin` ends. */
const holdMirror = async (lockFile: string) => {
  const holder = spawn("perl", ["-e", 'use Fcntl ":flock"; $| = 1; open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; print "locked\n"; <STDIN>;', lockFile], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise<void>(resolve => holder.stdout.once("data", () => resolve()));
  return holder;
};
/** A started run whose stdout and stderr are collected as they arrive. */
const watched = (w: Awaited<ReturnType<typeof world>>, command: string, extra: Record<string, string> = {}, options: string[] = []) => {
  const child = launch(w.args(command, options), { cwd: w.repo, env: w.env(extra), stdio: ["ignore", "pipe", "pipe"] });
  const seen = { out: "", err: "" };
  child.stdout!.on("data", d => { seen.out += String(d); }); child.stderr!.on("data", d => { seen.err += String(d); });
  return { child, seen, done: new Promise<number | null>(resolve => child.once("close", resolve)) };
};
const until = async (done: () => boolean | Promise<boolean>, what: string) => { for (let i = 0; i < 2000; i++) { if (await done()) return; await sleep(10); } throw new Error("timeout waiting for " + what); };
const notices = (text: string) => text.split("\n").filter(line => line.startsWith("slots-run: waiting for the work mirror of this worktree on "));
const waitReports = (log: string) => log.split("\n").filter(line => line.includes("--mirror-wait"));

it("says that a second run from the same worktree waits for the mirror, and runs it after the first with the same result", async () => {
  const w = await world(), first = join(w.dir, "release-first"), second = join(w.dir, "started");
  const command = `echo start >> "${second}"; ${boundedWait(first, { predicate: "-e" })}; echo out; exit 3`;
  const one = watched(w, command, { LIVE_OUTPUT: "1" });
  let two: ReturnType<typeof watched> | undefined;
  try {
    await until(() => exists(second), "the first command");
    two = watched(w, command, { LIVE_OUTPUT: "1" });
    await until(() => notices(two!.seen.err).length > 0, "the waiting line");
    await until(async () => waitReports(await w.log()).length > 0, "the report to Slots");
    expect(await readFile(second, "utf8")).toBe("start\n"); // the second command has not started
    expect(one.child.exitCode).toBeNull();
    await writeFile(first, "");
    expect([await one.done, await two.done]).toEqual([3, 3]);
  } finally { one.child.kill("SIGKILL"); two?.child.kill("SIGKILL"); }
  // The terminal merges what the runner says into the output, so only the lines of the command itself are compared.
  const own = (text: string) => text.split("\n").filter(line => !line.startsWith("slots-run: ")).join("\n");
  expect(own(two.seen.out)).toBe(own(one.seen.out)); expect(own(one.seen.out)).toBe("out\n");
  expect(notices(one.seen.err)).toEqual([]); expect(notices(two.seen.err)).toHaveLength(1);
  expect(notices(two.seen.err)[0]).toMatch(/ since \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  for (const text of [one.seen.out, one.seen.err, two.seen.out, two.seen.err]) expect(text).not.toContain("slots-run mirror-");
  const reports = waitReports(await w.log());
  expect(reports[0]).toMatch(/^slots heartbeat --use use-1 --mirror-wait [1-9][0-9]+$/);
  expect(reports.at(-1)).toBe("slots heartbeat --use use-1 --mirror-wait 0");
}, 60000);
it("runs on the other machine after waiting for the mirror longer than its transfer budget, repeating the waiting line", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), clock = join(w.dir, "clock");
  await writeFile(clock, "1000000"); await mkdir(work, { recursive: true });
  const holder = await holdMirror(join(work, `${w.key}.flock`));
  const run = watched(w, '[ "$HOME" = "$FAKE_HOME" ] && echo ran-remote', { SLOTS_RUN_TEST_CLOCK: clock, LIVE_OUTPUT: "1" });
  try {
    await until(() => notices(run.seen.err).length === 1, "the waiting line");
    await writeFile(clock, String(1_000_000 + 301));
    await until(() => notices(run.seen.err).length === 2, "the repeated line");
    await writeFile(clock, String(1_000_000 + 7300)); holder.stdin.end();
    expect(await run.done).toBe(0);
  } finally { holder.kill("SIGKILL"); run.child.kill("SIGKILL"); }
  expect(run.seen.out).toContain("ran-remote"); expect(run.seen.err).not.toContain("retrying locally");
  expect(await w.log()).not.toContain("--retry-of");
}, 60000);
it.each([
  ["one read that already holds the locked line", "locked"],
  ["only the final output", "never"],
])("says the wait once and reports none to Slots when it is seen in %s", async (_label, mode) => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), finish = join(w.dir, "finish");
  await mkdir(work, { recursive: true });
  const holder = await holdMirror(join(work, `${w.key}.flock`));
  const run = watched(w, `${mode === "locked" ? `${boundedWait(finish, { predicate: "-e" })}; ` : ""}echo done-here`, { LIVE_OUTPUT: mode });
  /** The runner has written its waiting line on the other machine. */
  const waiting = async () => (await Promise.all((await readdir(w.dir)).filter(f => f.startsWith("log.live.")).map(f => readFile(join(w.dir, f), "utf8")))).some(text => text.includes("slots-run mirror-wait "));
  try {
    await until(waiting, "the runner to wait");
    holder.stdin.end();
    if (mode === "locked") { await until(() => notices(run.seen.err).length > 0, "the waiting line"); await writeFile(finish, ""); }
    expect(await run.done).toBe(0);
  } finally { holder.kill("SIGKILL"); run.child.kill("SIGKILL"); }
  expect(notices(run.seen.err)).toHaveLength(1); expect(run.seen.out).toContain("done-here");
  expect(run.seen.out + run.seen.err).not.toContain("slots-run mirror-");
  expect(waitReports(await w.log())).toEqual([]);
}, 60000);
it("says the wait once while an older runner holds only the legacy lock directory", async () => {
  const w = await world(), lock = join(w.home, ".bb-slots", "work", `${w.key}.lock`);
  await mkdir(lock, { recursive: true });
  const run = watched(w, "echo after-legacy", { LIVE_OUTPUT: "1" });
  try {
    await until(() => notices(run.seen.err).length > 0, "the waiting line");
    await rm(lock, { recursive: true });
    expect(await run.done).toBe(0);
  } finally { run.child.kill("SIGKILL"); }
  expect(notices(run.seen.err)).toHaveLength(1); expect(run.seen.out).toContain("after-legacy");
}, 60000);
it("applies nothing when the return window ends after the last check and before the first change here", async () => {
  const w = await world(), clock = join(w.dir, "clock"); await writeFile(clock, "1000000");
  // The wrapper is paused between its last check and the apply step: the clock moves when the apply script starts.
  await writeFile(join(w.bin, "node"), `#!/bin/sh\ncase "$2" in *SLOTS_RUN_APPLY_RESULT*) echo ${1_000_000 + 1900} > "$SLOTS_RUN_TEST_CLOCK" ;; esac\nexec "${process.execPath}" "$@"\n`); await chmod(join(w.bin, "node"), 0o755);
  const r = await w.sh("echo remote > newfile.txt", { SLOTS_RUN_TEST_CLOCK: clock });
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("the return window ended before the files"); expect(r.stderr).toContain("~/.bb-slots/returns/term_");
  expect(await exists(join(w.repo, "newfile.txt"))).toBe(false);
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
  expect((await readdir(join(w.home, ".bb-slots", "work"))).filter(f => f.includes(".unreturned."))).toHaveLength(1);
}, 60000);
it("treats a failed unreturned marker as a setup failure before the command starts", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work");
  const r = await w.sh("echo produced > produced.txt; echo ran-here", { PRE_MARK_DIR: "1" }); // a directory stands where the marker file goes
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain("could not record the unreturned marker");
  expect(r.stdout.match(/ran-here/g)).toHaveLength(1); // only the local retry ran the command
  expect(await exists(join(work, w.key, "produced.txt"))).toBe(false);
  expect(r.stderr).toContain("retrying locally"); expect(await w.log()).toContain("--why setup-failed");
}, 60000);
it("leaves everything on the machine and says where when the wrapper is interrupted during the return, in the default placement too", async () => {
  const w = await world(), ready = join(w.dir, "return-started"), resume = join(w.dir, "return-resume");
  const child = launch(w.args("mkdir -p out; echo remote > out/interrupt.txt; echo command-finished"), { cwd: w.repo, detached: true, env: w.env({ RETURN_READY: ready, RETURN_RESUME: resume }) });
  let stderr = ""; child.stderr!.on("data", d => { stderr += String(d); });
  const result = exited(child);
  try {
    await waitFor(ready); expect(child.kill("SIGINT")).toBe(true); await writeFile(resume, ""); await result;
    expect(stderr).toContain("may not have come back"); expect(stderr).toContain("~/.bb-slots/returns/term_");
    expect(await exists(join(w.repo, "out/interrupt.txt"))).toBe(false);
    expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
    expect((await readdir(join(w.home, ".bb-slots", "work"))).filter(f => f.includes(".unreturned."))).toHaveLength(1);
  } finally { if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL"); }
}, 60000);
it("keeps the copies on the machine when the wrapper is interrupted after applying and before cleaning up", async () => {
  const w = await world();
  // The apply script signals the wrapper (its parent) once the file is placed; the signal is handled when the script ends.
  const r = await w.sh("mkdir -p out; echo remote > out/applied.txt", { SLOTS_RUN_TEST_AT_placed: 'kill -INT $(ps -o ppid= -p $PPID)' });
  expect(r.stderr).toContain("are applied here, but the copies in"); expect(r.stderr).toContain("~/.bb-slots/returns/term_");
  expect(await w.read("out/applied.txt")).toBe("remote\n");
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
  expect((await readdir(join(w.home, ".bb-slots", "work"))).filter(f => f.includes(".unreturned."))).toHaveLength(1);
}, 60000);
it("does not accept a read that finished after its limit because the wrapper was stopped, and applies nothing", async () => {
  const w = await world(), clock = join(w.dir, "clock"); await writeFile(clock, "1000000");
  // The part is read in full, then the clock stands 181 seconds later: a read has 180, whatever stopped the wrapper in between.
  const r = await w.sh("echo remote > newfile.txt", { SLOTS_RUN_TEST_CLOCK: clock, CLOCK_READ_GLOB: "*/ret.1", CLOCK_AFTER_READ: String(1_000_000 + 181) });
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("could not read the files"); expect(r.stderr).toContain("~/.bb-slots/returns/term_");
  expect(await exists(join(w.repo, "newfile.txt"))).toBe(false);
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
  expect((await readdir(join(w.home, ".bb-slots", "work"))).filter(f => f.includes(".unreturned."))).toHaveLength(1);
}, 60000);
it("counts the 30 minutes of the return from the runner's answer, not from when the wrapper gets to read", async () => {
  const w = await world(), clock = join(w.dir, "clock"); await writeFile(clock, "1000000");
  // The runner has answered; the wrapper is then stopped (the clock moves while it asks for the home folder) before it reads anything.
  const r = await w.sh("echo remote > newfile.txt", { SLOTS_RUN_TEST_CLOCK: clock, AFTER_RUN_CLOCK: String(1_000_000 + 1900) });
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("within 30 minutes"); expect(r.stderr).toContain("~/.bb-slots/returns/term_");
  expect(await exists(join(w.repo, "newfile.txt"))).toBe(false);
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
}, 60000);
// --- Second review: verified roots, strict names, the end of the run stamped by the runner, a pipe at a lock file, a lock directory with more in it ---
it("never opens a link as a managed folder, and cleans the temp directory only when it is the configured alias", async () => {
  const h = await plHelper(), outside = join(h.root, "outside"); await mkdir(outside);
  const old = async (p: string) => { await agedBy(p, 20); };
  await mkdir(join(outside, "term_aaaaaaaaaa")); await writeFile(join(outside, "term_aaaaaaaaaa", "f"), "x"); await old(join(outside, "term_aaaaaaaaaa/f")); await old(join(outside, "term_aaaaaaaaaa"));
  await mkdir(join(outside, "bb-slots-u-term_bbbbbbbbbb")); await old(join(outside, "bb-slots-u-term_bbbbbbbbbb"));
  await writeFile(join(outside, "bb-slots-term_cccccccccc.in.b64"), "x"); await old(join(outside, "bb-slots-term_cccccccccc.in.b64"));
  const rd = join(h.root, "returns"), ud = join(h.root, "up"); await symlink(outside, rd); await symlink(outside, ud);
  expect(h.perl("sweep", ud, rd, "term_zzzzzzzzzz").status).toBe(0);
  for (const n of ["term_aaaaaaaaaa", "bb-slots-u-term_bbbbbbbbbb", "bb-slots-term_cccccccccc.in.b64"]) expect(await exists(join(outside, n)), n).toBe(true);
  // a link where the work folder should be
  const real = join(h.root, "realwork"); await mkdir(join(real, OLD), { recursive: true }); await writeFile(join(real, OLD, "a.txt"), "x"); await old(join(real, OLD, "a.txt")); await old(join(real, OLD));
  const lw = join(h.root, "linkwork"); await symlink(real, lw);
  expect(h.perl("reap", lw, OWN, "1").status).toBe(0); expect(await exists(join(real, OLD))).toBe(true);
  expect(h.perl("reap", real, OWN, "1").status).toBe(0); expect(await exists(join(real, OLD))).toBe(false); // the same folder, reached for real, is cleaned
  // The temp-directory alias: a link is accepted as the transfer folder only when it is the temp directory the environment names.
  const realTmp = join(h.root, "realtmp"), aliasTmp = join(h.root, "aliastmp"); await mkdir(join(realTmp, "bb-slots-u-term_dddddddddd"), { recursive: true }); await old(join(realTmp, "bb-slots-u-term_dddddddddd")); await symlink(realTmp, aliasTmp);
  const run = (tmp: string | undefined) => spawnSync("perl", ["-e", pl, "sweep", aliasTmp, join(h.root, "norets"), "term_zzzzzzzzzz"], { encoding: "utf8", env: { ...process.env, TMPDIR: tmp ?? "" } });
  const pl = await SUPERVISOR();
  expect(run(undefined).status).toBe(0); expect(await exists(join(realTmp, "bb-slots-u-term_dddddddddd"))).toBe(true);
  expect(run(aliasTmp).status).toBe(0); expect(await exists(join(realTmp, "bb-slots-u-term_dddddddddd"))).toBe(false);
});
it("matches the managed names exactly: a trailing newline or an extra suffix is not a managed name", async () => {
  const h = await plHelper(), ud = join(h.root, "up"), rd = join(h.root, "returns"); await mkdir(ud); await mkdir(rd);
  const old = async (p: string) => { await agedBy(p, 20); };
  const keepDirs = [join(ud, "bb-slots-u-term_aaaaaaaaaa\n"), join(ud, "bb-slots-u-term_hhhhhhhhhh-x"), join(rd, "term_cccccccccc\n"), join(rd, "term_gggggggggg.bak")];
  const keepFiles = [join(ud, "bb-slots-term_bbbbbbbbbb.in.b64\n"), join(ud, "bb-slots-term_bbbbbbbbbb.ret.meta\n"), join(ud, "bb-slots-term_bbbbbbbbbb.b64.part.1\n")];
  const goneDirs = [join(ud, "bb-slots-u-term_dddddddddd"), join(rd, "term_eeeeeeeeee")], goneFiles = [join(ud, "bb-slots-term_ffffffffff.in.b64")];
  for (const d of [...keepDirs, ...goneDirs]) { await mkdir(d); await writeFile(join(d, "f"), "x"); await old(join(d, "f")); await old(d); }
  for (const f of [...keepFiles, ...goneFiles]) { await writeFile(f, "x"); await old(f); }
  expect(h.perl("sweep", ud, rd, "term_zzzzzzzzzz").status).toBe(0);
  for (const p of [...keepDirs, ...keepFiles]) expect(await exists(p), p).toBe(true);
  for (const p of [...goneDirs, ...goneFiles]) expect(await exists(p), p).toBe(false);
  // the unreturned markers of the own key
  await writeFile(join(h.base, `${OWN}.unreturned.abc\n`), "m"); await old(join(h.base, `${OWN}.unreturned.abc\n`));
  await writeFile(join(h.base, `${OWN}.unreturned.abc`), "m"); await old(join(h.base, `${OWN}.unreturned.abc`));
  expect(h.perl("reap", h.base, OWN, "1").status).toBe(0);
  expect(await h.has(`${OWN}.unreturned.abc\n`)).toBe(true); expect(await h.has(`${OWN}.unreturned.abc`)).toBe(false);
});
it("counts the 30 minutes of the return from the end of the run as the runner stamped it, even when the wrapper was stopped before its own stamp", async () => {
  const w = await world(), clock = join(w.dir, "clock"); await writeFile(clock, "1000000");
  // The clock moves right as the terminal ends, before the wrapper can stamp anything: only the stamp the runner wrote tells how long ago it ended.
  const r = await w.sh("echo remote > newfile.txt", { SLOTS_RUN_TEST_CLOCK: clock, AFTER_RUN_CLOCK: String(1_000_000 + 1900), JUMP_AT_END: "1" });
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("within 30 minutes"); expect(r.stderr).toContain("~/.bb-slots/returns/term_");
  expect(await exists(join(w.repo, "newfile.txt"))).toBe(false);
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
  expect((await readdir(join(w.home, ".bb-slots", "work"))).filter(f => f.includes(".unreturned."))).toHaveLength(1);
}, 60000);
it("does not wait on a pipe at a lock file path: the reaper passes it by and the runner refuses it", async () => {
  const h = await plHelper(); await h.mirror(OLD, 9); await h.mirror(OLD2, 9);
  expect(spawnSync("mkfifo", [join(h.base, `${OLD}.flock`)]).status).toBe(0);
  const r = spawnSync("perl", ["-e", await SUPERVISOR(), "reap", h.base, OWN, "1"], { encoding: "utf8", timeout: 10000 });
  expect(r.status, `${r.signal} ${r.stderr}`).toBe(0);
  expect(await h.has(OLD)).toBe(true); expect(await h.has(OLD2)).toBe(false); // the scan went on past the pipe
  const w = await world(), work = join(w.home, ".bb-slots", "work"); await mkdir(work, { recursive: true });
  expect(spawnSync("mkfifo", [join(work, `${w.key}.flock`)]).status).toBe(0);
  const run = await w.sh("echo ran-here");
  expect(run.status, run.stderr).toBe(0); expect(run.stdout).toContain("is not a regular file"); expect(run.stdout).toContain("ran-here");
}, 60000);
it("takes over a lock directory only when the marker is all that is in it, and keeps the marker when it cannot", async () => {
  const h = await plHelper(), lk = join(h.base, "x.lock");
  await mkdir(lk); await writeFile(join(lk, "flock-owner"), ""); await writeFile(join(lk, "other"), "o");
  expect(h.perl("takeover", lk).status).toBe(1);
  expect(await exists(join(lk, "flock-owner"))).toBe(true); expect(await exists(join(lk, "other"))).toBe(true);
  // the reaper: a stale mirror whose lock directory holds more than the marker is skipped, with the marker still there
  await h.mirror(OLD, 9); const dir = join(h.base, `${OLD}.lock`); await mkdir(dir); await writeFile(join(dir, "flock-owner"), ""); await mkdir(join(dir, "sub"));
  expect(h.perl("reap", h.base, OWN, "1").status).toBe(0);
  expect(await h.has(OLD)).toBe(true); expect(await exists(join(dir, "flock-owner"))).toBe(true); expect(await exists(join(dir, "sub"))).toBe(true);
  await rm(join(dir, "sub"), { recursive: true }); expect(h.perl("reap", h.base, OWN, "1").status).toBe(0);
  expect(await h.has(OLD)).toBe(false); expect(await h.has(`${OLD}.lock`)).toBe(false); // with only the marker, the lock is taken over and the mirror goes
});
// Snapshot all mirror entries and every unreturned marker, including their bytes.
async function unreturnedSnapshot(w: Awaited<ReturnType<typeof world>>) {
  const tree: string[] = [];
  async function walk(dir: string, prefix = "") {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix + entry.name, path = join(dir, entry.name);
      if (entry.isDirectory()) { tree.push(`dir:${name}`); await walk(path, `${name}/`); }
      else if (entry.isSymbolicLink()) tree.push(`link:${name}:${await readlink(path)}`);
      else tree.push(`file:${name}:${createHash("sha256").update(await readFile(path)).digest("hex")}`);
    }
  }
  await walk(w.mirror);
  const work = join(w.home, ".bb-slots", "work");
  const markers = await Promise.all((await readdir(work)).filter(f => f.includes(".unreturned.")).sort().map(async f => [f, (await readFile(join(work, f))).toString("base64"), (await stat(join(work, f), { bigint: true })).mtimeNs.toString()]));
  return { tree, markers };
}
async function expectRefusalAdjacent(w: Awaited<ReturnType<typeof world>>, cause: string) {
  const raw = await readFile(join(w.dir, "log.runner"), "utf8");
  const lines = raw.split("\n").filter(line => !line.startsWith("slots-run mirror-locked "));
  expect(lines).toHaveLength(3); expect(lines[2]).toBe("");
  const marker = lines.findIndex(line => line.startsWith("slots-run setup-failed "));
  expect(marker).toBe(1);
  const line = lines[marker - 1]!;
  expect(line).toMatch(/^slots-run: an earlier run from this worktree on this machine left files that exist only in the mirror /);
  expect(line).toContain(`cause: ${cause}`); expect(line).toMatch(/^[\x20-\x7e]+$/);
}
// --- Third review: files that exist only in the mirror, trailing slashes, exact counts, ownership of the mirror preparation ---
it("does not refresh a mirror that holds the only copy of an earlier run's files, until the owner has removed the marker", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work");
  const first = await w.sh("echo remote-content-over-ten > newfile.txt", { SLOTS_RUN_RETURN_MAX: "10" }); // over the limit: stays in the mirror only
  expect(first.status, first.stderr).toBe(0); expect(first.stderr).toContain("SLOTS_RUN_RETURN_MAX");
  expect(await readFile(join(w.mirror, "newfile.txt"), "utf8")).toBe("remote-content-over-ten\n");
  const marks = (await readdir(work)).filter(f => f.includes(".unreturned.")); expect(marks).toHaveLength(1);
  const before = await unreturnedSnapshot(w);
  const second = await w.sh("echo ran-here", { TRACE_RUNNER: "1" });
  await expectRefusalAdjacent(w, "result over the limit");
  expect(await unreturnedSnapshot(w)).toEqual(before);
  expect(second.status, second.stderr).toBe(0); expect(second.stdout).toContain("exist only in the mirror"); expect(second.stdout).toContain("ran-here");
  const done = (await w.log()).split("\n").find(x => x.includes("--setup-error mirror-unreturned"));
  expect(done).toBeTruthy(); expect(done).not.toContain("~/.bb-slots"); expect(done).not.toContain("status=");
  expect(second.stderr).toContain("retrying locally");
  expect(second.stderr).toContain("on host_example:"); expect(second.stderr).toContain("bb slots mirror recover --host host_example --worktree");
  expect(second.stdout).toContain(`~/.bb-slots/work/${w.key}`);
  expect(second.stdout).toMatch(/~\/\.bb-slots\/returns\/term_[a-z0-9]{10}; cause: result over the limit; use=use-1, run term_[a-z0-9]{10}/);
  expect(await readFile(join(w.mirror, "newfile.txt"), "utf8")).toBe("remote-content-over-ten\n"); // the only copy is still there
  expect((await readdir(work)).filter(f => f.includes(".unreturned."))).toEqual(marks);
  await rm(join(work, marks[0]!)); // recovered: the next run refreshes the mirror as usual
  const third = await w.sh("echo again");
  expect(third.status, third.stderr).toBe(0); expect(third.stdout).not.toContain("exist only in the mirror"); expect(third.stderr).not.toContain("retrying locally");
  expect(await exists(join(w.mirror, "newfile.txt"))).toBe(false);
}, 90000);
it.each([
  ["missing", "", "no result summary"],
  ["literal missing", "status=missing\n", "unknown result state"],
  ["non-ascii attempt", "", "no result summary"],
  ["unreadable", "status=packed\nparts=bad\n", "unreadable result summary"],
  ["incomplete", "status=packed\nparts=1\n", "result parts missing"],
  ["skipped", "status=skipped\n", "result over the limit"],
  ["failed", "status=failed\n", "result could not be prepared"],
  ["empty", "status=\n", "unknown result state"],
  ["nul", "status=failed\u0000\n", "unknown result state"],
  ["malformed", "status=bad\nstatus=evil\u0001\n", "unknown result state"],
  ["bad attempt", "", "no result summary"],
])("reports an unreturned result safely: %s", async (kind, meta, cause) => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), attempt = kind === "bad attempt" ? "unsafe-value" : kind === "non-ascii attempt" ? "term_abcdefghié" : "term_abcdefghij";
  await mkdir(w.mirror, { recursive: true }); await writeFile(join(w.mirror, "only"), "preserve");
  const marker = join(work, `${w.key}.unreturned.test`), markerText = `attempt=${attempt}\n`;
  await writeFile(marker, markerText);
  if (meta) { const result = join(w.home, ".bb-slots", "returns", attempt); await mkdir(result, { recursive: true }); await writeFile(join(result, "ret.meta"), meta); }
  const before = await unreturnedSnapshot(w);
  const r = await w.sh("echo local", { TRACE_RUNNER: "1", ...(kind === "non-ascii attempt" ? { LC_ALL: "en_US.UTF-8" } : {}) });
  await expectRefusalAdjacent(w, cause);
  expect(await unreturnedSnapshot(w)).toEqual(before);
  const line = r.stdout.split("\n").find(x => x.includes("an earlier run from this worktree on this machine left files"))!;
  expect(line).toContain(`~/.bb-slots/work/${w.key}`); expect(line).toContain(`cause: ${cause}`);
  expect(line).toContain(kind === "bad attempt" || kind === "non-ascii attempt" ? "no result folder recorded" : `~/.bb-slots/returns/${attempt}`);
  expect(line).toMatch(/^[\x20-\x7e]+$/); expect(line).not.toContain("unsafe-value"); expect(line).not.toContain("é");
  expect(r.stderr).toContain("do not interrupt a remote run"); expect(r.stderr).toContain("retrying locally");
  const done = (await w.log()).split("\n").find(x => x.includes("--setup-error mirror-unreturned"));
  expect(done).toBeTruthy(); expect(done).not.toContain("~/.bb-slots"); expect(done).not.toContain("status=");
  expect(await readFile(marker, "utf8")).toBe(markerText); expect(await readFile(join(w.mirror, "only"), "utf8")).toBe("preserve");
}, 90000);
// The list of `bb slots mirror recover --dry-run` must say a marker blocks runs exactly when the runner refuses the next run: one table, both sides.
it.each([
  ["none", "term_abcdefghij", "status=none\n", {}, 0],
  ["packed, every part there", "term_abcdefghij", "status=packed\nparts=2\ndel=1\n", { "ret.1": "a", "ret.2": "b", "ret.del": "d" }, 0],
  ["packed, a part missing", "term_abcdefghij", "status=packed\nparts=2\n", { "ret.1": "a" }, 0],
  ["packed, the deletion list missing", "term_abcdefghij", "status=packed\nparts=1\ndel=1\n", { "ret.1": "a" }, 0],
  ["packed, unreadable parts", "term_abcdefghij", "status=packed\nparts=bad\n", {}, 0],
  ["no result folder", "term_abcdefghij", undefined, {}, 0],
  ["no attempt in the marker", "", undefined, {}, 0],
  ["skipped", "term_abcdefghij", "status=skipped\n", {}, 0],
  ["failed", "term_abcdefghij", "status=failed\n", {}, 0],
  ["a state nobody writes", "term_abcdefghij", "status=bad\n", {}, 0],
  ["skipped, 7 d 23 h old", "term_abcdefghij", "status=skipped\n", {}, 7 * DAY + 23 * 3600],
  ["skipped, 8 d 1 min old", "term_abcdefghij", "status=skipped\n", {}, 8 * DAY + 60],
  ["a marker that is a directory", "dir", undefined, {}, 0],
])("agrees with the runner about which unreturned marker blocks a run: %s", async (_name, attempt, meta, parts, ageSeconds) => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), marker = join(work, `${w.key}.unreturned.test`);
  await mkdir(w.mirror, { recursive: true }); await writeFile(join(w.mirror, "only"), "preserve");
  if (attempt === "dir") await mkdir(marker); else await writeFile(marker, attempt ? `attempt=${attempt}\n` : "returns=x\n");
  if (attempt && attempt !== "dir" && meta !== undefined) {
    const result = join(w.home, ".bb-slots", "returns", attempt); await mkdir(result, { recursive: true }); await writeFile(join(result, "ret.meta"), meta);
    for (const [f, t] of Object.entries(parts)) await writeFile(join(result, f), t);
  }
  if (ageSeconds) { const t = Date.now() / 1000 - ageSeconds; await utimes(marker, t, t); }
  const listed = spawnSync("perl", ["-e", await SUPERVISOR(), "recover", "list"], { env: { ...process.env, HOME: w.home }, encoding: "utf8" });
  expect(listed.status, listed.stderr).toBe(0);
  const [m] = JSON.parse(listed.stdout).markers as { blocksRuns: boolean }[];
  const r = await w.sh("echo local", { TRACE_RUNNER: "1" });
  const refused = r.stdout.includes("exist only in the mirror");
  expect(m!.blocksRuns).toBe(refused);
  // The refusal names the command that recovers the files.
  if (refused) expect(r.stderr).toContain(`bb slots mirror recover --host host_example --worktree`);
}, 90000);
it("uses the resolved Perl for result validation", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), attempt = "term_abcdefghij";
  await mkdir(w.mirror, { recursive: true }); await writeFile(join(w.mirror, "only"), "preserve");
  await writeFile(join(work, `${w.key}.unreturned.test`), `attempt=${attempt}\n`);
  const result = join(w.home, ".bb-slots", "returns", attempt); await mkdir(result, { recursive: true });
  await writeFile(join(result, "ret.meta"), "status=skipped\n");
  await writeFile(join(w.bin, "perl"), "#!/bin/sh\necho broken-perl >&2\nexit 1\n", { mode: 0o755 });
  const before = await unreturnedSnapshot(w), r = await w.sh("echo local", { TRACE_RUNNER: "1" });
  await expectRefusalAdjacent(w, "result over the limit");
  expect(r.stdout + r.stderr).not.toContain("broken-perl"); expect(await unreturnedSnapshot(w)).toEqual(before);
}, 90000);
it.each([
  ["nul", "attempt=term_abcde\0fghij\n", "term_abcdefghij"],
  ["empty duplicate", "attempt=term_abcdefghij\nattempt=\n", "term_abcdefghij"],
  ["duplicate", "attempt=term_abcdefghij\nattempt=term_abcdefghij\n", "term_abcdefghij\nterm_abcdefghij"],
  ["non-ascii", "attempt=term_abcdefghié\n", "term_abcdefghié"],
])("protects the mirror for malformed marker: %s", async (_kind, markerText, attempt) => {
  const w = await world(), work = join(w.home, ".bb-slots", "work");
  await mkdir(w.mirror, { recursive: true }); await writeFile(join(w.mirror, "only"), "preserve");
  await writeFile(join(work, `${w.key}.unreturned.test`), markerText);
  const result = join(w.home, ".bb-slots", "returns", attempt); await mkdir(result, { recursive: true });
  await writeFile(join(result, "ret.meta"), "status=packed\nparts=1\n"); await writeFile(join(result, "ret.1"), "packed");
  const before = await unreturnedSnapshot(w), r = await w.sh("echo local", { TRACE_RUNNER: "1", LC_ALL: "en_US.UTF-8" });
  await expectRefusalAdjacent(w, "no result summary"); expect(r.stdout).toContain("result: no result folder recorded");
  expect(await unreturnedSnapshot(w)).toEqual(before);
  const done = (await w.log()).split("\n").find(x => x.includes("--setup-error mirror-unreturned"));
  expect(done).toBeTruthy(); expect(done).not.toContain(attempt); expect(done).not.toContain(w.home); expect(done).not.toContain("attempt=");
}, 90000);
it("protects the mirror when the marker cannot be read", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), attempt = "term_abcdefghij";
  await mkdir(w.mirror, { recursive: true }); await writeFile(join(w.mirror, "only"), "preserve");
  const marker = join(work, `${w.key}.unreturned.test`); await writeFile(marker, `attempt=${attempt}\n`);
  const result = join(w.home, ".bb-slots", "returns", attempt); await mkdir(result, { recursive: true });
  await writeFile(join(result, "ret.meta"), "status=packed\nparts=1\n"); await writeFile(join(result, "ret.1"), "packed");
  const before = await unreturnedSnapshot(w); await chmod(marker, 0o000);
  try {
    const r = await w.sh("echo local", { TRACE_RUNNER: "1" });
    await expectRefusalAdjacent(w, "no result summary"); expect(r.stdout).toContain("result: no result folder recorded");
  } finally { await chmod(marker, 0o600); }
  expect(await unreturnedSnapshot(w)).toEqual(before);
}, 90000);
it.each(["none", "packed"])("uses the canonical result path for a valid %s marker", async status => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), attempt = "term_abcdefghij";
  await mkdir(w.mirror, { recursive: true }); await writeFile(join(w.mirror, "only"), "old");
  await writeFile(join(work, `${w.key}.unreturned.test`), `attempt=${attempt}\nreturns=conflicting-path\u0000\n`);
  const result = join(w.home, ".bb-slots", "returns", attempt); await mkdir(result, { recursive: true });
  await writeFile(join(result, "ret.meta"), `status=${status}\nparts=1\n`); await writeFile(join(result, "ret.1"), "packed");
  const r = await w.sh("echo remote", { TRACE_RUNNER: "1" });
  const output = await readFile(join(w.dir, "log.runner"), "utf8");
  expect(output).toContain(result); expect(output).not.toContain("conflicting-path");
  expect(r.stderr).not.toContain("retrying locally"); expect(await exists(join(w.mirror, "only"))).toBe(false);
}, 90000);
it("stops a targeted run when the mirror has an unreturned result", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"); await mkdir(w.mirror, { recursive: true });
  const marker = join(work, `${w.key}.unreturned.test`); await writeFile(marker, "attempt=term_abcdefghij\n"); await writeFile(join(w.mirror, "only"), "preserve");
  const before = await unreturnedSnapshot(w);
  const r = await runSh(targetArgs(w, "touch sentinel"), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env({ TARGET_GRANT: targetGrant() }) });
  expect(await unreturnedSnapshot(w)).toEqual(before);
  expect(r.status).toBe(69); expect(r.stdout).toContain(`~/.bb-slots/work/${w.key}`);
  expect(r.stdout).toContain("~/.bb-slots/returns/term_abcdefghij; cause: no result summary");
  expect(r.stderr).toContain("bb slots mirror recover --host host_example --worktree"); expect(r.stderr).toContain("stopping on target host_example");
  expect(r.stderr).not.toContain("retrying locally"); expect(r.stdout).not.toContain("retrying locally"); expect(await exists(join(w.repo, "sentinel"))).toBe(false);
  expect(await readFile(marker, "utf8")).toBe("attempt=term_abcdefghij\n"); expect(await readFile(join(w.mirror, "only"), "utf8")).toBe("preserve");
}, 90000);
it("checks a managed folder on its normalized path: a trailing slash, a doubled one or a dot never turns a link into its target", async () => {
  const h = await plHelper(), outside = join(h.root, "outside"); await mkdir(outside);
  const old = async (p: string) => { await agedBy(p, 20); };
  await mkdir(join(outside, "bb-slots-u-term_bbbbbbbbbb")); await old(join(outside, "bb-slots-u-term_bbbbbbbbbb"));
  await writeFile(join(outside, "bb-slots-term_cccccccccc.in.b64"), "x"); await old(join(outside, "bb-slots-term_cccccccccc.in.b64"));
  await mkdir(join(outside, "term_aaaaaaaaaa")); await old(join(outside, "term_aaaaaaaaaa"));
  await mkdir(join(outside, OLD)); await writeFile(join(outside, OLD, "a.txt"), "x"); await old(join(outside, OLD, "a.txt")); await old(join(outside, OLD));
  const link = join(h.root, "link"); await symlink(outside, link);
  for (const spelled of [`${link}/`, `${link}//`, `${link}/.`, `${h.root}//link`, `${h.root}/./link/`]) {
    const env = { ...process.env, TMPDIR: link }; // even the configured temp directory is a link only by its own normalized path
    expect(spawnSync("perl", ["-e", await SUPERVISOR(), "sweep", spelled, spelled, "term_zzzzzzzzzz"], { encoding: "utf8", env: { ...env, TMPDIR: "" } }).status, spelled).toBe(0);
    expect(spawnSync("perl", ["-e", await SUPERVISOR(), "reap", spelled, OWN, "1"], { encoding: "utf8" }).status, spelled).toBe(0);
    for (const n of ["bb-slots-u-term_bbbbbbbbbb", "bb-slots-term_cccccccccc.in.b64", "term_aaaaaaaaaa", OLD]) expect(await exists(join(outside, n)), `${n} via ${spelled}`).toBe(true);
  }
  // a relative path or one with .. is no managed folder at all
  for (const bad of ["up", `${h.root}/../${h.root.split("/").pop()}/link`]) {
    expect(spawnSync("perl", ["-e", await SUPERVISOR(), "sweep", bad, bad, "term_zzzzzzzzzz"], { encoding: "utf8", cwd: h.root }).status, bad).toBe(0);
  }
  // the configured temp directory still works when it is given with a trailing slash
  const env = { ...process.env, TMPDIR: link };
  expect(spawnSync("perl", ["-e", await SUPERVISOR(), "sweep", `${link}/`, join(h.root, "norets"), "term_zzzzzzzzzz"], { encoding: "utf8", env }).status).toBe(0);
  expect(await exists(join(outside, "bb-slots-u-term_bbbbbbbbbb"))).toBe(false);
});
it.each<[string, Record<string, string>, string, string?]>([
  ["a deletion record cut short after the first of two announced deletions", { FORGE_DELCOUNT: "2", FORGE_DELBYTES: "19", FORGE_BYTES: "20" }, "deletion record"],
  ["fewer entries than announced", { FORGE_COUNT: "3" }, "fewer entries than announced"],
  ["less data than announced", { FORGE_BYTES: "5000" }, "less data than announced"],
  ["a deletion record of another length than announced", { FORGE_DELBYTES: "5", FORGE_BYTES: "6" }, "deletion record"],
])("applies nothing and keeps the copies when the return has %s", async (_label, env, text) => {
  const w = await world(), forged = join(w.dir, "forged.b64"), delFile = join(w.dir, "del.b64");
  await writeFile(forged, tarOf([{ name: "ok.txt", data: "1" }]));
  await writeFile(delFile, Buffer.from("pkg/a.txt\0").toString("base64")); // the second announced deletion, edit.txt, is missing
  const r = await w.sh("exit 2", { FORGE: forged, FORGE_DEL: delFile, ...env });
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("rejected the files from"); expect(r.stderr).toContain(text); expect(r.stderr).toContain("nothing was written");
  expect(await exists(join(w.repo, "ok.txt"))).toBe(false); expect(await exists(join(w.repo, "pkg/a.txt"))).toBe(true); expect(await w.read("edit.txt")).toBe("orig");
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
}, 30000);
it("does not call a result that says nothing changed complete when it announces files", async () => {
  const w = await world();
  const r = await w.sh("exit 2", { FORGE: "-", FORGE_STATUS: "none", FORGE_COUNT: "3" });
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("says nothing changed but announces files");
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
});
it("leaves a mirror it never prepared exactly as it found it when the budget is over before the runner starts", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), gm = `${w.mirror}-git`, clock = join(w.dir, "clock");
  await writeFile(clock, "1000000"); await mkdir(join(gm, ".git"), { recursive: true });
  await writeFile(join(gm, ".git", "HEAD"), "ref: refs/heads/earlier\n"); await writeFile(`${gm}.tgz`, "t"); await writeFile(`${gm}.new.raw`, "r");
  const r = await runSh(w.args("echo ran-here", ["--git"]), { cwd: w.repo, encoding: "utf8", timeout: 60000, env: w.env({ SLOTS_RUN_TEST_CLOCK: clock, CLOCK_AT_RUN: String(1_000_000 + 7300) }) });
  expect(r.status, r.stderr).toBe(0);
  const out = r.stdout + r.stderr;
  expect(out, out).toContain("the transfer budget of this attempt ended before it started here"); expect(out).toContain("ran-here");
  expect(await readFile(join(gm, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/earlier\n");
  expect(await exists(`${gm}.tgz`)).toBe(true); expect(await exists(`${gm}.new.raw`)).toBe(true);
  expect(await exists(`${gm}.lock`)).toBe(false); // the lock of this run is gone all the same
  expect((await readdir(work)).filter(f => f.includes(".unreturned."))).toEqual([]);
}, 60000);
it("refuses a link where the work folder or the results folder should be", async () => {
  for (const which of ["work", "returns"] as const) {
    const w = await world(), bb = join(w.home, ".bb-slots"), outside = join(w.dir, "outside"); await mkdir(bb, { recursive: true }); await mkdir(outside);
    await symlink(outside, join(bb, which));
    const r = await w.sh("echo ran-here");
    expect(r.status, r.stderr).toBe(0); expect(r.stdout).toMatch(/is (a link|or goes through a link)/); expect(r.stdout).toContain("ran-here");
    expect(await readdir(outside)).toEqual([]); // nothing was made through the link
  }
}, 60000);
it("takes its deadline as an absolute time and starts nothing once it has passed", async () => {
  const script = `now() { date +%s; }; interval=0.05\n${execFileSync("sed", ["-n", "/^bounded() {/,/^}/p", join(import.meta.dirname, "slots-run.sh")], { encoding: "utf8" })}\n` +
    `out=$1\nbounded $(( $(now) - 1 )) sh -c 'echo ran > "$0"' "$out.past"; echo "past=$?"\n` +
    `bounded $(( $(now) + 30 )) sh -c 'echo ran > "$0"' "$out.future"; echo "future=$?"\n` +
    `bounded $(( $(now) + 1 )) sleep 20; echo "slow=$?"\n`;
  const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-bounded-"))); dirs.push(dir);
  const r = spawnSync("sh", ["-c", script, "sh", join(dir, "o")], { encoding: "utf8", timeout: 30000 });
  expect(r.stdout).toContain("past=124"); expect(await exists(join(dir, "o.past"))).toBe(false); // never dispatched
  expect(r.stdout).toContain("future=0"); expect(await exists(join(dir, "o.future"))).toBe(true);
  expect(r.stdout).toContain("slow=124");
}, 40000);
it("works out the return cutoff before it reads the first result file", async () => {
  const w = await world(), clock = join(w.dir, "clock"); await writeFile(clock, "1000000");
  // The run ended at 1000000 on the runner's clock and the wrapper was stopped before it stamped anything: when it asks the machine for its home folder
  // the clock stands 1900 s later, so the window is over before the first result file is read, though the wrapper's own stamp says otherwise.
  const r = await w.sh("echo remote > newfile.txt", { SLOTS_RUN_TEST_CLOCK: clock, AFTER_RUN_CLOCK: String(1_000_000 + 1900), JUMP_AT_END: "1" });
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("within 30 minutes"); expect(r.stderr).toContain("~/.bb-slots/returns/term_");
  expect(await w.log()).not.toMatch(/file read [^\n]*ret\.meta/);
  expect(await exists(join(w.repo, "newfile.txt"))).toBe(false);
}, 60000);
// --- Fifth review: nothing is created or removed by a path before it is checked ---
/** Every path under a folder with its kind and size, sorted: a full listing to compare before and after, so a create followed by a remove shows nothing. */
async function listing(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, rel: string) => {
    for (const name of (await readdir(dir)).sort()) {
      const st = await import("node:fs/promises").then(m => m.lstat(join(dir, name)));
      out.push(`${rel}${name}${st.isDirectory() ? "/" : st.isSymbolicLink() ? "@" : ""}${st.isFile() ? ` ${st.size}` : ""}`);
      if (st.isDirectory()) await walk(join(dir, name), `${rel}${name}/`);
    }
  };
  await walk(root, ""); return out;
}
const traced = async (w: { dir: string; home: string }, file: string) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(l => l.startsWith(`${w.home}\t`));
it("refuses an upload path with a dot component without creating or removing anything on the machine", async () => {
  const w = await world(), trace = join(w.dir, "trace");
  const r = await w.sh("echo ran-here", { SLOTS_RUN_UPLOAD_DIR: `${w.dir}/sub/..`, TRACE_FS: trace });
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain("invalid upload path"); expect(r.stdout).toContain("ran-here");
  expect(await traced(w, trace)).toEqual([]); // the runner made and removed nothing, not even a pair that leaves no trace
  expect(await exists(join(w.home, ".bb-slots"))).toBe(false);
}, 60000);
it("creates and removes nothing through a link in the results folder, and does not remove by a path that failed its check", async () => {
  const w = await world(), trace = join(w.dir, "trace"), bb = join(w.home, ".bb-slots"), outside = join(w.dir, "outside");
  await mkdir(bb, { recursive: true }); await mkdir(join(outside, "keep"), { recursive: true }); await writeFile(join(outside, "keep", "f"), "x"); await symlink(outside, join(bb, "returns"));
  const before = await listing(outside);
  const r = await w.sh("echo ran-here", { TRACE_FS: trace });
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain("is or goes through a link"); expect(r.stdout).toContain("ran-here");
  expect(await listing(outside)).toEqual(before);
  const calls = await traced(w, trace);
  expect(calls.filter(l => /\t(mkdir|rmdir)\t/.test(l) && l.includes("returns")), calls.join("\n")).toEqual([]); // not even a create and remove that leave no trace
}, 60000);
it("reads the home probe without creating anything and without going through a link", async () => {
  const w = await world(), bb = join(w.home, ".bb-slots");
  // The command swaps the results folder for a link once the runner has written into it: the probe must see that, and nothing is read or removed through it.
  const r = await w.sh('mv "$HOME/.bb-slots/returns" "$HOME/.bb-slots/returns.real" && ln -s "$HOME/.bb-slots/returns.real" "$HOME/.bb-slots/returns"; mkdir -p out; echo hi > out/x.txt');
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("is or goes through a link"); expect(r.stderr).toContain("nothing was read or removed");
  expect(await exists(join(w.repo, "out", "x.txt"))).toBe(false); expect(await w.log()).not.toMatch(/^file (read|remove) /m);
  expect((await readdir(join(bb, "returns.real"))).length).toBe(1); // the result folder is where it was
}, 60000);

// --- Generated identifiers stay finite when the launcher ignores SIGPIPE ---
// A launcher that ignores SIGPIPE hands that to everything below it. A reader that has already exited then no longer stops its writer, so an
// unbounded `tr </dev/urandom | head` keeps filtering random bytes (on BSD-derived tools) and the wrapper never gets its identifier.
// Each scenario starts the wrapper in a fixture group of its own with SIGPIPE set to ignore before exec, and a command that exits at once
// without reading its input; the helper waits a bounded time for the group to empty and checks it through groupAlive/ownedBy before any reap.
const pipeIgnored = (args: string[]) => ["-c", 'trap "" PIPE; exec sh "$@"', "pipe-ignored", ...args];
async function runPipeIgnored(args: string[], { cwd, env, timeout = 25_000 }: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number }) {
  const child = launch(pipeIgnored(args), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const pgid = child.pid!;
  let stdout = "", stderr = "";
  child.stdout!.setEncoding("utf8").on("data", d => { stdout += d; }); child.stderr!.setEncoding("utf8").on("data", d => { stderr += d; });
  const exit = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  try {
    const status = await within(exit, timeout);
    let leftover = false;
    if (status !== undefined) {
      for (const end = Date.now() + 5000; groupAlive(pgid) && Date.now() < end;) await sleep(20);
      leftover = groupAlive(pgid) || (await ownedBy([child])).mine.size > 0;
    }
    return { status, timedOut: status === undefined, leftover, child, pgid, stdout, stderr };
  } finally { await reap([child]); }
}
const SHOWS_IGNORE = `echo "pipe=$(perl -e 'print $SIG{PIPE}')"; exit 0`;
const resyncEnv = () => ({ CLOCK_CONFIG: clockConfig(), RESYNC_CONFIG: resyncConfig(), CLOCK_RESULT: clockResult("clock-range 62000 64000"), CLOCK_RESULT2: clockResult("clock-range -1000 1000"),
  IDENT_RESULT: clockResult(`colima-vm default ${MID}`), STEP_RESULT: exitWith(0) });
const pipeScenarios: [string, string[], () => Record<string, string>, boolean][] = [
  ["a local run", ["--local", "--local-reason", "canvas-replay"], () => ({}), false],
  ["a remote run", [], () => ({}), true],
  ["a remote run behind the Docker clock check", ["--check-docker-clock"], () => ({ CLOCK_CONFIG: clockConfig(), CLOCK_RESULT: clockResult("clock-range -1000 1000") }), true],
  ["a remote run behind the Docker clock resync", ["--check-docker-clock"], resyncEnv, true],
];
it.each(pipeScenarios)("%s exits promptly and leaves nothing behind when SIGPIPE is ignored, with every identifier in its alphabet and length", async (_name, options, extra, remote) => {
  const w = await world();
  const r = await runPipeIgnored(w.args(SHOWS_IGNORE, options), { cwd: w.repo, env: w.env(extra()) });
  expect(r.timedOut, r.stderr).toBe(false);
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toBe("pipe=IGNORE\n"); // the fixture really ran the command with SIGPIPE ignored
  expect(r.leftover).toBe(false);
  const log = await w.log();
  const ids = log.split("\n").filter(l => l.startsWith("terminal run ")).map(l => /--id (\S+)/.exec(l)?.[1]);
  if (remote) {
    expect(ids.length).toBeGreaterThanOrEqual(options.length ? 3 : 2);
    expect(log).toMatch(/ [2-9a-km-np-z]{24} /); // the attempt nonce
    expect(log).toMatch(/ @bb-slots-input-[a-z0-9]{16}@ /);
  }
  for (const id of ids) expect(id).toMatch(/^term_[2-9a-km-np-z]{10}$/);
}, 60_000); // the helper may wait 25 s for the exit and 5 s for the group to drain: 30 s more for setup, the assertions and the reap
const tokenFunction = async () => (await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8")).match(/^random_token\(\) \{\n[\s\S]*?\n\}\n/m)![0];
it("prints exactly the requested length from the requested alphabet, with SIGPIPE ignored", async () => {
  const fn = await tokenFunction();
  const script = `${fn}for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do random_token 23456789abcdefghijkmnpqrstuvwxyz 24; echo; random_token a-z0-9 16; echo; done`;
  const r = await runPipeIgnored(["-c", script], { env: process.env, timeout: 15_000 });
  expect(r.timedOut).toBe(false); expect(r.status, r.stderr).toBe(0); expect(r.leftover).toBe(false); expect(r.stderr).toBe("");
  const lines = r.stdout.split("\n").slice(0, -1);
  expect(lines).toHaveLength(40);
  lines.forEach((line, i) => expect(line).toMatch(i % 2 === 0 ? /^[2-9a-km-np-z]{24}$/ : /^[a-z0-9]{16}$/));
  expect(new Set(lines).size).toBe(40); // not a constant
}, 50_000); // inner waits 15 s + 5 s, and 30 s of room
it("reads at most 1024 bytes per attempt, tries twice, then fails with a message and prints nothing", async () => {
  const fn = await tokenFunction(), dir = await mkdtemp(join(tmpdir(), "slots-token-")); dirs.push(dir);
  const real = spawnSync("sh", ["-c", "command -v head"], { encoding: "utf8" }).stdout.trim();
  // The shim logs each call as made and, for the entropy read, returns zero bytes instead of random ones: none of them is in the alphabet below,
  // so both attempts are short whatever /dev/urandom would have said. Other calls (the truncation of the filtered text) reach the real head.
  await writeFile(join(dir, "head"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$HEAD_LOG"\ncase "$*" in */dev/urandom) set -- "$1" "$2" /dev/zero ;; esac\nexec "${real}" "$@"\n`); await chmod(join(dir, "head"), 0o755);
  const r = await runPipeIgnored(["-c", `${fn}out=$(random_token '@' 12); echo "status=$? out=[$out]"`], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HEAD_LOG: join(dir, "log") }, timeout: 15_000 });
  expect(r.timedOut).toBe(false); expect(r.leftover).toBe(false);
  expect(r.stdout).toBe("status=1 out=[]\n");
  expect(r.stderr).toContain("could not read 12 random characters");
  const calls = (await readFile(join(dir, "log"), "utf8")).split("\n").filter(l => l.includes("/dev/urandom"));
  expect(calls).toEqual(["-c 1024 /dev/urandom", "-c 1024 /dev/urandom"]);
}, 50_000); // inner waits 15 s + 5 s, and 30 s of room
// The negative control: the wrapper with the 0.35.1 generator (an unbounded `tr -dc <alphabet> </dev/urandom | head -c <length>`) put back in place of
// random_token hangs under the same scenario. Only tools whose `tr` keeps writing to a closed pipe show it (BSD, macOS); elsewhere `tr` stops by itself.
it.skipIf(process.platform !== "darwin")("the previous unbounded generator hangs under the same scenario, and its group is gone after the reap", async () => {
  const w = await world();
  const source = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
  const previous = source.replace(/^random_token\(\) \{\n[\s\S]*?\n\}\n/m, 'random_token() { LC_ALL=C tr -dc "$1" </dev/urandom | head -c "$2"; }\n');
  expect(previous).not.toBe(source); expect(previous).not.toContain("head -c 1024");
  const copy = join(w.dir, "slots-run-previous.sh"); await writeFile(copy, previous); await chmod(copy, 0o755);
  const [, ...rest] = w.args(SHOWS_IGNORE, ["--local", "--local-reason", "canvas-replay"]);
  const r = await runPipeIgnored([copy, ...rest], { cwd: w.repo, env: w.env(), timeout: 4000 });
  expect(r.timedOut).toBe(true); // the reap in the helper's finally has already run
  expect(groupAlive(r.pgid)).toBe(false);
  expect((await ownedBy([r.child])).mine.size).toBe(0);
}, 30_000); // inner wait 4 s, the reap at most 3 s, setup and checks: well inside


it("recognizes runner errors before HTTP text in their path", async () => {
  const script = await readFile(new URL("./slots-run.sh", import.meta.url), "utf8");
  const fn = script.slice(script.indexOf("error_known() {"), script.indexOf("# Closed codes"));
  const result = spawnSync("sh", ["-c", `${fn}\nerror_code "$1"`, "sh", "slots-run: dependency install failed in pkg/HTTP 503 fixture"], { encoding: "utf8" });
  expect(result.stdout).toBe("dependency-install");
});

describe("bounded fixture waits", () => {
  it.each(["-e", "-s"] as const)("times out and releases only when %s is satisfied", async predicate => {
    const dir = await mkdtemp(join(tmpdir(), "slots-bounded-")); dirs.push(dir);
    for (const release of [false, true]) {
      const stop = join(dir, `stop-${release}`), ready = join(dir, `ready-${release}`);
      const child = launch(["-c", receiptWait(1000, predicate) + 'echo local-result'], {
        env: { ...process.env, STOP: stop, READY: ready }, stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout!.on("data", d => { stdout += String(d); });
      child.stderr!.on("data", d => { stderr += String(d); });
      const exit = new Promise<number | null>(resolve => child.once("exit", resolve));
      try {
        if (release) { await sleep(300); await writeFile(stop, "ready"); }
        const status = await within(exit, 3000);
        expect(status).toBe(release ? 0 : 97);
        expect(stdout).toBe(release ? "local-result\n" : "");
        expect(stderr.includes("bounded-wait-timeout")).toBe(!release);
        expect(groupAlive(child.pid!)).toBe(false);
        expect(await esrch(child.pid!)).toBe("ESRCH");
        expect((await ownedBy([child])).mine.size).toBe(0);
      } finally { await reap([child]); }
    }
  });
});


it.each([false, true])("retries a changing Git snapshot (continuous: %s)", async continuous => {
  const w = await world();
  const tar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, "tar"), `#!/bin/sh
case "$*" in *upload.tar*--null*)
  if [ "${continuous ? "yes" : "no"}" = yes ] || [ ! -f "$MARK" ]; then
    n=$(cat "$MARK" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$MARK"; echo new > "$REPO/change-$n"
  fi ;; esac
exec "${tar}" "$@"
`, { mode: 0o755 });
  const result = await runSh(targetArgs(w, "echo command-ran", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), MARK: join(w.dir, "mark"), REPO: w.repo }), encoding: "utf8" });
  if (continuous) {
    expect(result.status).toBe(69);
    expect(result.stderr).toContain("stop whatever writes to it and run again");
    expect(await w.log()).not.toContain("file write");
    expect(doneLines(await w.log())[0]).toContain("--outcome setup-failed --setup-step git-snapshot");
    expect(result.stdout).not.toContain("command-ran");
  } else {
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stderr.match(/copying it again/g)).toHaveLength(1);
    expect(result.stdout).toContain("command-ran");
    expect(await readFile(join(w.mirror + "-git", "change-1"), "utf8")).toBe("new\n");
  }
}, 30000);

it("removes stale unmanifested node_modules links from a Git mirror", async () => {
  const w = await world();
  const run = () => runSh(w.args("true", ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  const first = await run();
  expect(first.status, first.stderr + first.stdout).toBe(0);
  const stale = join(w.mirror + "-git", "stale", "sub");
  await mkdir(stale, { recursive: true });
  await symlink("/missing", join(stale, "node_modules"));
  const second = await run();
  expect(second.status, second.stderr + second.stdout).toBe(0);
  expect(second.stderr).not.toContain("retrying locally");
  expect(await exists(join(w.mirror + "-git", "stale"))).toBe(false);
}, 30000);

it("retains an ignored include across a snapshot retry", async () => {
  const w = await world();
  await writeFile(join(w.repo, ".gitignore"), "ignored/\n");
  await mkdir(join(w.repo, "ignored"));
  await writeFile(join(w.repo, "ignored", "input.txt"), "included");
  const tar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, "tar"), `#!/bin/sh\ncase "$*" in *upload.tar*--null*)\n  if [ ! -f "$MARK" ]; then touch "$MARK"; echo new > "$REPO/new-file"; fi ;; esac\nexec "${tar}" "$@"\n`, { mode: 0o755 });
  const result = await runSh(targetArgs(w, "cat ignored/input.txt; echo remote > new-file", "host_example", ["--git", "--include", "ignored/input.txt"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), MARK: join(w.dir, "mark") }), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stderr.match(/copying it again/g)).toHaveLength(1);
  expect(result.stdout).toContain("included");
  expect(await readFile(join(w.repo, "new-file"), "utf8")).toBe("remote\n");
}, 30000);

it.each(["after-list", "deleted", "untracked-child"] as const)("retries a snapshot when %s changes during capture", async scenario => {
  const w = await world();
  await writeFile(join(w.repo, "victim"), "file");
  await mkdir(join(w.repo, "untracked"));
  await writeFile(join(w.repo, "untracked", "first"), "file");
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const tar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
  if (scenario === "after-list") await writeFile(join(w.bin, "git"), `#!/bin/sh\ncase "$*" in *'ls-files -z -co --deduplicate --exclude-standard'*)\n  "${git}" "$@"; rc=$?; if [ ! -f "$MARK" ]; then touch "$MARK"; echo new > "$REPO/after-list"; fi; exit "$rc" ;; esac\nexec "${git}" "$@"\n`, { mode: 0o755 });
  else await writeFile(join(w.bin, "tar"), `#!/bin/sh\ncase "$*" in *upload.tar*--null*)\n  if [ ! -f "$MARK" ]; then touch "$MARK"; ${scenario === "deleted" ? 'rm "$REPO/victim"' : 'echo new > "$REPO/untracked/second"'}; fi ;; esac\nexec "${tar}" "$@"\n`, { mode: 0o755 });
  const command = scenario === "after-list" ? "cat after-list" : scenario === "deleted" ? "test ! -e victim && echo deleted" : "cat untracked/second";
  const result = await runSh(targetArgs(w, command, "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), MARK: join(w.dir, "mark") }), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stderr.match(/copying it again/g)).toHaveLength(1);
  expect(result.stdout).toContain(scenario === "deleted" ? "deleted" : "new");
}, 30000);

it("keeps the archive failure for a stable Git worktree", async () => {
  const w = await world();
  const tar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, "tar"), `#!/bin/sh\ncase "$*" in *upload.tar*--null*) exit 1 ;; esac\nexec "${tar}" "$@"\n`, { mode: 0o755 });
  const result = await runSh(targetArgs(w, "echo never", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant() }), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(result.stderr).toContain("could not archive the Git snapshot");
  expect(result.stderr).not.toContain("copying it again");
  expect(doneLines(await w.log())[0]).toContain("--setup-step archive --setup-error archive-failed");
}, 30000);

it("retains an input across a snapshot retry", async () => {
  const w = await inputWorld();
  const file = await w.put("data/input.txt", "carried");
  const tar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
  await writeFile(join(w.bin, "tar"), `#!/bin/sh\ncase "$*" in *upload.tar*--null*) if [ ! -f "$MARK" ]; then touch "$MARK"; echo new > "$REPO/new-file"; fi ;; esac\nexec "${tar}" "$@"\n`, { mode: 0o755 });
  const result = await w.run([file], ["cat", file], { MARK: join(w.dir, "mark") });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stderr.match(/copying it again/g)).toHaveLength(1);
  expect(result.stdout.trim()).toBe("carried");
  expect(await w.log()).toContain("--event staged");
}, 30000);

it("does not retry a stable ignored include", async () => {
  const w = await world();
  await writeFile(join(w.repo, ".gitignore"), "ignored/\n");
  await mkdir(join(w.repo, "ignored"));
  await writeFile(join(w.repo, "ignored", "input.txt"), "included");
  const result = await runSh(w.args("cat ignored/input.txt", ["--git", "--include", "ignored/input.txt"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stderr).not.toContain("copying it again");
  expect(result.stdout.trim()).toBe("included");
}, 30000);

it("keeps active symlinked dependencies and ignores real dependency directories in return diffs", async () => {
  const w = await world();
  const lock = '{}';
  await writeFile(join(w.repo, ".gitignore"), "out/\nnode_modules\n");
  await writeFile(join(w.repo, "package-lock.json"), lock);
  const mirror = w.mirror + "-git", dependencies = join(w.dir, "deps");
  await mkdir(mirror, { recursive: true });
  await mkdir(dependencies);
  await writeFile(join(dependencies, ".bb-slots-lock"), createHash("sha1").update(lock).digest("hex"));
  await symlink(dependencies, join(mirror, "node_modules"));
  await mkdir(join(mirror, "other", "node_modules"), { recursive: true });
  await writeFile(join(mirror, "other", "node_modules", "keep"), "kept");
  const result = await runSh(targetArgs(w, 'test -L node_modules && echo changed > node_modules/result && echo changed > other/node_modules/keep && echo ok', "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant() }), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain("ok");
  expect(result.stdout).not.toContain("installing dependencies");
  expect(result.stderr).not.toContain("installing dependencies");
  expect(await readFile(join(mirror, "other", "node_modules", "keep"), "utf8")).toBe("changed\n");
  expect((await readFile(`${mirror}.snap`)).includes(Buffer.from("node_modules"))).toBe(false);
  expect(result.stderr).not.toContain("brought back");
  expect(await exists(join(w.repo, "node_modules", "result"))).toBe(false);
  expect(await exists(join(w.repo, "other", "node_modules", "keep"))).toBe(false);
}, 30000);

it("keeps a node_modules symlink present in the new manifest", async () => {
  const w = await world();
  await mkdir(join(w.repo, "linked"));
  await symlink("../pkg", join(w.repo, "linked", "node_modules"));
  const result = await runSh(targetArgs(w, 'test -L linked/node_modules && echo kept', "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant() }), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain("kept");
}, 30000);

it.each([false, true])("prints status differences on stderr (recovered: %s)", async recovered => {
  const w = await world();
  const records = ["R  renamed", "original", "?? control\u0001path", "?? " + "x".repeat(220), "?? alpha", "?? beta", "ZZ later"];
  const status = join(w.dir, "status");
  await writeFile(status, records.join("\0") + "\0");
  await shim(w, "git", 'case " $* " in *" status --porcelain -z "*) cat "$STATUS_FIXTURE"; exit 0 ;; esac');
  const result = await runSh(targetArgs(w, "echo never", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), STATUS_FIXTURE: status, ...(recovered ? { FAKE_RECOVER: "1" } : {}) }), encoding: "utf8" });
  expect(result.status).toBe(69);
  const lines = result.stderr.split("\n").filter(line => line.startsWith("slots-run: differs: "));
  expect(lines).toHaveLength(5);
  expect(lines.some(line => line.includes("R  renamed <- original"))).toBe(true);
  expect(lines.some(line => line.includes("control?path"))).toBe(true);
  expect(lines.every(line => line.length <= "slots-run: differs: ".length + 200)).toBe(true);
  expect(lines.some(line => line.length === "slots-run: differs: ".length + 200)).toBe(true);
  expect(result.stdout).not.toContain("slots-run: differs:");
  expect(result.stdout).toMatch(/Git status differs from the local snapshot\nslots-run setup-failed [^\n]+ git-verify/);
  expect(doneLines(await w.log())[0]).toBe("slots done use-11 --outcome setup-failed --setup-step git-verify");
}, 30000);

it("distinguishes a HEAD mismatch", async () => {
  const w = await world();
  await shim(w, "git", 'case " $* " in *" rev-list --parents -n 1 HEAD "*) echo mismatch; exit 0 ;; esac');
  const result = await runSh(targetArgs(w, "echo never", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant() }), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(result.stdout).toContain("Git HEAD or parents differ from the local snapshot");
}, 30000);

it("refuses an initially local run when the orphan registry is full", async () => {
  const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
  const { result, log } = await run(registering("none registry-full"), "echo should-not-run", "", [], { HOME: home });
  expect(result.status).toBe(69);
  expect(result.stdout).not.toContain("should-not-run");
  expect(result.stderr).toContain("the orphan registry on host_local is full; the run was not started");
  expect(log.match(/slots acquire/g)).toHaveLength(1);
});
it("refuses a remote run when the orphan registry is full", async () => {
  const w = await remoteWorld('echo "none registry-full"');
  const result = await w.run("echo should-not-run");
  expect(result.status).toBe(69);
  expect(result.stdout).not.toContain("should-not-run");
  expect(result.stderr).toContain("the orphan registry on host_example is full; the run was not started");
  expect((await w.log()).match(/slots acquire/g)).toHaveLength(1);
});
it("refuses the local retry when the orphan registry is full", async () => {
  const w = await remoteWorld('echo "none off"');
  await writeFile(join(w.home, "..", "bin", "bb"), `#!/bin/sh
printf '%s\\n' "$*" >> "$LOG"
case "$1 $2" in
  "slots acquire") case "$*" in *"--place local"*) echo "use use-3 lease lease-4 renew 30 local-host host_local" ;; *) echo "use use-1 lease lease-2 renew 30 host host_example" ;; esac ;;
  "slots run") case "$*" in *"--host"*) echo "none off" ;; *) echo "none registry-full" ;; esac ;;
  "file write") cat >/dev/null ;;
  "terminal run") case "$*" in *slots-home*) printf '%s\\n' "\${FAKE_HOME:-/home/example}"; exit 0 ;; esac; shift 2; while [ "$1" != -- ]; do [ "$1" = --id ] && id=$2; shift; done; shift; echo "slots-run setup-failed ${NONCE_ARG}"; echo "Terminal $id exited with code 69."; exit 69 ;;
esac
`);
  const result = await w.run("echo should-not-run");
  expect(result.status).toBe(69);
  expect(result.stdout).not.toContain("should-not-run");
  expect(result.stderr).toContain("the orphan registry on host_local is full; the run was not started");
  expect((await w.log()).match(/slots acquire/g)).toHaveLength(2);
});
it("refuses a targeted remote run when the orphan registry is full", async () => {
  const w = await world();
  await writeFile(join(w.bin, "bb"), FAKE_BB.replace('case "$1 $2" in', 'case "$1 $2" in\n  "slots run") echo "none registry-full" ;;'));
  const result = await runSh(targetArgs(w, "echo should-not-run"), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), HOME: w.home }) });
  expect(result.status).toBe(69);
  expect(result.stdout).not.toContain("should-not-run");
  expect(result.stderr).toContain("the orphan registry on host_example is full; the run was not started");
  expect((await w.log()).match(/slots acquire/g)).toHaveLength(1);
});


it("redacts an unsafe executable in the Perl runner", async () => {
  const pl = await SUPERVISOR();
  const word = "x".repeat(293) + "/marker";
  const result = spawnSync("perl", ["-e", pl, "exec", word], { encoding: "utf8", timeout: 5000 });
  expect(result.status).toBe(127);
  expect(result.stderr).toContain("cannot run the command:");
  expect(result.stderr).not.toContain("marker");
});


it("runs a long sh script without printing its argument", async () => {
  const script = `printf ok; exit 42 #${"x".repeat(300)}`;
  const { result } = await run(registering("none off"), script);
  expect(result.status).toBe(42);
  expect(result.stdout).toBe("ok");
  expect(result.stderr).not.toContain("x".repeat(300));
});


it("preserves a working executable with an unsafe name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-space-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log"), command = join(dir, "has space");
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac\n`);
  await writeFile(command, "#!/bin/sh\nprintf works\nexit 42\n");
  await chmod(bb, 0o755); await chmod(command, 0o755);
  const result = await runSh(["./slots-run.sh", "--est", "1m", "--job", "test", "--", command], {
    cwd: import.meta.dirname, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, SLOTS_RUN_TEST_STEP: "0.01" }, timeout: 30000,
  });
  expect(result.status).toBe(42); expect(result.stdout).toBe("works");
  expect(await readFile(log, "utf8")).not.toContain("--command-name");
});


it("redacts a missing unsafe command on the remote runner and in audit calls", async () => {
  const w = await remoteWorld('echo "none off"');
  const word = "x".repeat(293) + "/marker";
  const result = await w.run(word, {}, [], true);
  const audit = (await w.log()).split("\n").filter(line => line.startsWith("slots ")).join("\n");
  expect(result.status).toBe(127);
  expect(result.stdout + result.stderr).toContain("cannot run the command:");
  expect(result.stdout + result.stderr + audit).not.toContain("marker");
  expect(audit).not.toContain("--command-name");
});


it("redacts existing unsafe names when Perl cannot execute them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-exec-")); dirs.push(dir);
  const pl = await SUPERVISOR();
  for (const [name, content, mode] of [["not executable", "x", 0o644], ["missing interpreter", "#!/missing/interpreter\n", 0o755]] as const) {
    const path = join(dir, name); await writeFile(path, content); await chmod(path, mode);
    for (const args of [["exec", path], ["execsup", "none", String(process.pid), join(dir, "status"), path]]) {
      const result = spawnSync("perl", ["-e", pl, ...args], { encoding: "utf8", timeout: 5000 });
      expect(result.status).toBe(127);
      expect(result.stderr).toContain("cannot run the command:");
      expect(result.stderr).not.toContain(name);
    }
  }
});


it("matrix: remote and registered Perl paths redact existing unsafe executable names", async () => {
  const w = await remoteWorld(`echo "${REG_ID} host_example"`);
  const localDir = await mkdtemp(join(tmpdir(), "slots-matrix-perl-")); dirs.push(localDir);
  const bb = join(localDir, "bb"), log = join(localDir, "log");
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\n${registering(`${REG_ID} host_local`)}\n`); await chmod(bb, 0o755);
  for (const [name, content, mode] of [["bad permission", "no", 0o644], ["bad interpreter", "#!/missing/interpreter\n", 0o755]] as const) {
    const localPath = join(localDir, name), remotePath = join(w.repo, "pkg", name);
    await writeFile(localPath, content); await chmod(localPath, mode); await writeFile(remotePath, content); await chmod(remotePath, mode);
    const local = await runSh(["./slots-run.sh", "--est", "1m", "--job", "test", "--", localPath], { cwd: import.meta.dirname, encoding: "utf8", timeout: 30000, env: { ...process.env, LC_ALL: "C", HOME: localDir, PATH: `${localDir}:${process.env.PATH}`, LOG: log, SLOTS_RUN_TEST_STEP: "0.01" } });
    const remote = await w.run(`./${name}`, { LC_ALL: "C" }, [], true);
    for (const result of [local, remote]) {
      expect(result.status, result.stderr + result.stdout).toBe(127);
      expect(result.stderr + result.stdout).toContain(`slots-run: cannot run the command: ${mode === 0o644 ? "Permission denied" : "No such file or directory"}`);
      expect(result.stderr + result.stdout).not.toContain(name);
    }
  }
});


it("matrix: the runner on the remote machine preserves a short absolute name", async () => {
  const w = await remoteWorld('echo "none off"');
  await writeFile(join(w.repo, "pkg", "runner.pl"), await SUPERVISOR());
  const result = await w.run(`perl runner.pl exec "$(printf '\\057nonexistent\\057command')"`);
  expect(result.status).toBe(127);
  expect(result.stderr + result.stdout).toContain("cannot run /nonexistent/command:");
});

it("omits an unsafe executable's safe-looking suffix from audit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-audit-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log");
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac\n`);
  await chmod(bb, 0o755);
  const word = "x".repeat(80) + "/markersuffix";
  const result = await runSh(["./slots-run.sh", "--est", "1m", "--job", "test", "--", word], {
    cwd: import.meta.dirname, encoding: "utf8", timeout: 30000,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, SLOTS_RUN_TEST_STEP: "0.01" },
  });
  expect(result.status).toBe(127);
  const audit = await readFile(log, "utf8");
  expect(audit).not.toContain("markersuffix");
  expect(audit).not.toContain("--command-name");
});

describe("per-run temporary folders", () => {
  it("sets a private local TMPDIR and preserves GOTMPDIR", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac',
      'test -d "$TMPDIR" || exit 9; echo "$TMPDIR"; echo "$GOTMPDIR"; echo data > "$TMPDIR/file"', "", [], { HOME: home, GOTMPDIR: "/custom-go" });
    expect(r.result.status, r.result.stderr).toBe(0);
    const [folder, go] = r.result.stdout.trim().split("\n");
    expect(folder).toMatch(/\/\.bb-slots\/tmp\/local-[2-9a-kmnp-z]{24}$/);
    expect(go).toBe("/custom-go");
    expect(await readFile(join(home, ".bb-slots/tmp/.slots-tmp"), "utf8")).toBe("slots-tmp 1\n");
    expect(await stat(folder!).then(() => true, () => false)).toBe(false);
    expect(await stat(`${folder}.flock`).then(() => true, () => false)).toBe(false);
  });
  it("keeps the path short for a 30-byte home", async () => {
    const base = await mkdtemp("/tmp/slots-"); dirs.push(base);
    const home = join(base, "h".repeat(29 - base.length)); await mkdir(home);
    expect(Buffer.byteLength(home)).toBe(30);
    const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', 'echo "$TMPDIR"', "", [], { HOME: home });
    expect(r.result.status, r.result.stderr).toBe(0); expect(Buffer.byteLength(r.result.stdout.trim())).toBeLessThan(80);
  });
  it.each([false, true])("command holds the lock on the local path (registered=%s)", async registered => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const bb = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) ${registered ? 'echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa"' : ':'} ;; esac`;
    const command = `perl -MFcntl=:flock -e 'open my $f, ">>", "$ENV{TMPDIR}.flock" or die; exit(flock($f, LOCK_EX|LOCK_NB) ? 4 : 0)'`;
    const r = await run(bb, command, "", [], { HOME: home });
    expect(r.result.status, r.result.stderr).toBe(0);
  });
  it("creates and removes a folder on the remote runner", async () => {
    const w = await world();
    const r = await w.sh(`test -d "$TMPDIR" || exit 9; perl -MFcntl=:flock -e 'open my $f, ">>", "$ENV{TMPDIR}.flock" or die; exit(flock($f, LOCK_EX|LOCK_NB) ? 4 : 0)' || exit $?; echo "TEMP=$TMPDIR"; echo data > "$TMPDIR/file"`);
    expect(r.status, r.stderr).toBe(0);
    const folder = r.stdout.match(/TEMP=(.*)/)?.[1];
    expect(folder).toMatch(/\/\.bb-slots\/tmp\/term_[2-9a-kmnp-z]{10}$/);
    expect(await stat(folder!).then(() => true, () => false)).toBe(false);
  });
  it("refuses pre-existing lock links and directories", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), name = "term_aaaaaaaaaa", lock = join(root, `${name}.flock`), target = join(home, "target");
    const pl = await SUPERVISOR(), call = (mode: string) => spawnSync("perl", ["-e", pl, mode, root, name], { env: { ...process.env, HOME: home } });
    expect(call("tmpinit").status).toBe(0); await writeFile(target, "safe"); await symlink(target, lock);
    expect(call("tmpcreate").status).toBe(1); expect(await readFile(target, "utf8")).toBe("safe");
    await rm(lock); await mkdir(lock); expect(call("tmpcreate").status).toBe(1);
    expect(await exists(lock)).toBe(true);
  });
  it("keeps the folder while a detached child retains the descriptor", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', '(exec >/dev/null 2>&1; sleep 2) & echo "$TMPDIR"', "", [], { HOME: home });
    expect(r.result.status, r.result.stderr).toBe(0);
    const folder = r.result.stdout.trim(), root = join(home, ".bb-slots/tmp"), pl = await SUPERVISOR();
    expect(await exists(folder)).toBe(true);
    await agedBy(folder, 2); await agedBy(`${folder}.flock`, 2);
    const sweep = () => spawnSync("perl", ["-e", pl, "tmpsweep", root, ""], { env: { ...process.env, HOME: home } });
    expect(sweep().status).toBe(0); expect(await exists(folder)).toBe(true);
    await sleep(2200); expect(sweep().status).toBe(0); expect(await exists(folder)).toBe(false);
  });
  it("removes the folder when a detached child closes the descriptor", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', '(exec 7>&- >/dev/null 2>&1; sleep 2) & echo "$TMPDIR"', "", [], { HOME: home });
    expect(r.result.status, r.result.stderr).toBe(0); expect(await exists(r.result.stdout.trim())).toBe(false);
  });
  it("does not remove a lock created just before a sweep", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), name = "local-aaaaaaaaaaaaaaaaaaaaaaaa", pl = await SUPERVISOR();
    const call = (mode: string, value: string) => spawnSync("perl", ["-e", pl, mode, root, value], { env: { ...process.env, HOME: home } });
    expect(call("tmpcreate", name).status).toBe(0); expect(call("tmpsweep", "").status).toBe(0);
    expect(await exists(join(root, `${name}.flock`))).toBe(true); await mkdir(join(root, name));
    expect(await exists(join(root, name))).toBe(true);
  });
  it("keeps a remote command locked after the runner is killed", async () => {
    const w = await world(), ready = join(w.home, "ready");
    const child = w.start('echo x > "$TMPDIR/file"; echo "$TMPDIR $$ $PPID" > "$HOME/ready"; exec sleep 30');
    await waitFor(ready);
    const [folder, , parent] = (await readFile(ready, "utf8")).trim().split(" ");
    await agedBy(join(folder!, "file"), 2); await agedBy(folder!, 2); await agedBy(`${folder}.flock`, 2);
    process.kill(Number(parent), "SIGKILL");
    const pl = await SUPERVISOR(), root = join(w.home, ".bb-slots/tmp");
    const sweep = () => spawnSync("perl", ["-e", pl, "tmpsweep", root, ""], { env: { ...process.env, HOME: w.home } });
    expect(sweep().status).toBe(0); expect(await readFile(join(folder!, "file"), "utf8")).toBe("x\n");
    await reap([child]);
    expect(sweep().status).toBe(0); expect(await stat(folder!).then(() => true, () => false)).toBe(false);
  });
  it("fails open when the managed parent is a symlink", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const target = join(home, "target"), callerTmp = join(home, "caller");
    await mkdir(target); await mkdir(callerTmp); await symlink(target, join(home, ".bb-slots"));
    const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', 'echo "$TMPDIR"; exit 5', "", [], { HOME: home, TMPDIR: callerTmp });
    expect(r.result.status).toBe(5); expect(r.result.stdout.trim()).toBe(callerTmp);
    expect(r.result.stderr).toContain("per-run temp folder unavailable");
    expect(await readdir(target)).toEqual([]);
  });
  it("lets the command override TMPDIR", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', 'TMPDIR=/example; export TMPDIR; echo "$TMPDIR"; echo "${GOTMPDIR-unset}"', "", [], { HOME: home, GOTMPDIR: undefined });
    expect(r.result.status, r.result.stderr).toBe(0); expect(r.result.stdout).toBe("/example\nunset\n");
  });
  it("keeps a directory on a different device for both cleanup paths", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), name = "local-aaaaaaaaaaaaaaaaaaaaaaaa", folder = join(root, name);
    await mkdir(join(folder, "foreign"), { recursive: true }); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n");
    await writeFile(`${folder}.flock`, ""); await agedBy(join(folder, "foreign"), 2); await agedBy(folder, 2); await agedBy(`${folder}.flock`, 2);
    const pl = await SUPERVISOR(), env = { ...process.env, HOME: home, SLOTS_RUN_TEST_FOREIGN_DEV: "foreign" };
    for (const mode of ["tmprm", "tmpsweep"]) expect(spawnSync("perl", ["-e", pl, mode, root, mode === "tmprm" ? name : ""], { env }).status).toBe(0);
    expect(await stat(folder).then(() => true, () => false)).toBe(true);
    expect(await stat(`${folder}.flock`).then(() => true, () => false)).toBe(true);
  });
  it("keeps a live command locked after the wrapper is killed", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const bin = join(home, "bin"), ready = join(home, "ready"); await mkdir(bin);
    await writeFile(join(bin, "bb"), '#!/bin/sh\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac\n', { mode: 0o755 });
    const child = launch([join(import.meta.dirname, "slots-run.sh"), "--est", "1m", "--job", "test", "--", "sh", "-c", 'echo x > "$TMPDIR/file"; echo "$TMPDIR" > "$READY"; exec sleep 30'],
      { env: { ...process.env, HOME: home, READY: ready, PATH: `${bin}:${process.env.PATH}`, SLOTS_RUN_TEST_STEP: "0.01" }, stdio: "ignore" });
    for (let n = 0; n < 300 && !(await stat(ready).then(() => true, () => false)); n++) await sleep(10);
    const folder = (await readFile(ready, "utf8")).trim(), root = join(home, ".bb-slots/tmp"), name = folder.split("/").at(-1)!;
    await agedBy(join(folder, "file"), 2); await agedBy(folder, 2); await agedBy(`${folder}.flock`, 2);
    child.kill("SIGKILL"); await new Promise(resolve => child.once("exit", resolve));
    const sweep = () => spawnSync("perl", ["-e", "" + pl, "tmpsweep", root, ""], { env: { ...process.env, HOME: home } });
    const pl = await SUPERVISOR(); sweep();
    expect(await readFile(join(folder, "file"), "utf8")).toBe("x\n");
    await reap([child]);
    sweep();
    expect(await stat(folder).then(() => true, () => false)).toBe(false);
    expect(name).toMatch(/^local-/);
  });
  it("does not wait for another sweeper", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), folder = join(root, "local-aaaaaaaaaaaaaaaaaaaaaaaa"), ready = join(home, "ready");
    await mkdir(folder, { recursive: true }); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n"); await agedBy(folder, 2);
    const holder = launch(["-c", `perl -MFcntl=:flock -e 'open my $f, ">>", $ARGV[0] or die; flock($f, LOCK_EX) or die; open my $o, ">", $ARGV[1] or die; close $o; sleep 30' "$1" "$2"`, "sh", join(root, ".sweep.flock"), ready], { stdio: "ignore" });
    for (let n = 0; n < 300 && !(await stat(ready).then(() => true, () => false)); n++) await sleep(10);
    expect(await stat(ready).then(() => true, () => false)).toBe(true);
    const pl = await SUPERVISOR(), sweep = () => spawnSync("perl", ["-e", pl, "tmpsweep", root, ""], { env: { ...process.env, HOME: home }, timeout: 2000 });
    expect(sweep().status).toBe(0); expect(await stat(folder).then(() => true, () => false)).toBe(true);
    await reap([holder]); expect(sweep().status).toBe(0);
    expect(await stat(folder).then(() => true, () => false)).toBe(false);
  });
  it("sweeps old readonly trees and orphan locks without following links", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), folder = join(root, "local-aaaaaaaaaaaaaaaaaaaaaaaa"), sub = join(folder, "readonly");
    const outside = join(home, "outside"), link = join(sub, "link"), lock = join(root, "local-bbbbbbbbbbbbbbbbbbbbbbbb.flock");
    await mkdir(sub, { recursive: true }); await mkdir(outside); await writeFile(join(outside, "keep"), "safe");
    await symlink(outside, link); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n"); await writeFile(lock, "");
    const old = Date.now() / 1000 - 2 * DAY; await lutimes(link, old, old); await chmod(sub, 0o500);
    for (const p of [sub, folder, lock]) await utimes(p, old, old);
    try {
      const result = spawnSync("perl", ["-e", await SUPERVISOR(), "tmpsweep", root, ""], { env: { ...process.env, HOME: home } });
      expect(result.status).toBe(0); expect(await exists(folder)).toBe(false); expect(await exists(lock)).toBe(false);
      expect(await readFile(join(outside, "keep"), "utf8")).toBe("safe");
    } finally { await chmod(sub, 0o700).catch(() => {}); }
  });
  it("never cleans an unmarked root or an entry that is a link", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), outside = join(home, "outside"), name = "local-aaaaaaaaaaaaaaaaaaaaaaaa";
    await mkdir(root, { recursive: true }); await mkdir(outside); await writeFile(join(outside, "keep"), "safe");
    await symlink(outside, join(root, name));
    const pl = await SUPERVISOR(), sweep = () => spawnSync("perl", ["-e", pl, "tmpsweep", root, ""], { env: { ...process.env, HOME: home } });
    expect(sweep().status).toBe(0); expect(await exists(join(root, name))).toBe(true);
    await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n");
    expect(sweep().status).toBe(0); expect(await exists(join(root, name))).toBe(true);
    expect(await readFile(join(outside, "keep"), "utf8")).toBe("safe");
  });
  it("leaves folders whose newest entry is less than a day old", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), folder = join(root, "local-aaaaaaaaaaaaaaaaaaaaaaaa");
    await mkdir(folder, { recursive: true }); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n");
    await writeFile(`${folder}.flock`, ""); await writeFile(join(folder, "entry"), "young");
    const almost = Date.now() / 1000 - 86340; for (const p of [folder, `${folder}.flock`, join(folder, "entry")]) await utimes(p, almost, almost);
    const result = spawnSync("perl", ["-e", await SUPERVISOR(), "tmpsweep", root, ""], { env: { ...process.env, HOME: home } });
    expect(result.status).toBe(0); expect(await exists(folder)).toBe(true);
  });
  it("stops the age walk at a young subtree", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), folder = join(root, "local-aaaaaaaaaaaaaaaaaaaaaaaa"), young = join(folder, "young"), log = join(home, "walk");
    await mkdir(young, { recursive: true }); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n");
    for (let n = 0; n < 5000; n++) await writeFile(join(young, `item-${n}`), "");
    await agedBy(folder, 2);
    const result = spawnSync("perl", ["-e", await SUPERVISOR(), "tmpsweep", root, ""], { env: { ...process.env, HOME: home, SLOTS_RUN_TEST_TMP_WALK_LOG: log } });
    expect(result.status).toBe(0); expect((await readFile(log, "utf8")).trim().split("\n").length).toBeLessThanOrEqual(3);
    expect(await exists(folder)).toBe(true);
  });
  it("sweeps only old folders", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"); await mkdir(root, { recursive: true });
    await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n");
    const old = "local-aaaaaaaaaaaaaaaaaaaaaaaa", young = "local-bbbbbbbbbbbbbbbbbbbbbbbb";
    await mkdir(join(root, old)); await mkdir(join(root, young));
    await writeFile(join(root, `${old}.flock`), "");
    await agedBy(join(root, old), 2); await agedBy(join(root, `${old}.flock`), 2);
    const result = spawnSync("perl", ["-e", await SUPERVISOR(), "tmpsweep", root, ""], { env: { ...process.env, HOME: home }, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(await stat(join(root, old)).then(() => true, () => false)).toBe(false);
    expect(await stat(join(root, young)).then(() => true, () => false)).toBe(true);
  });
});

describe("temp cleanup review regressions", () => {
  it.each(["tmprm", "tmpsweep"])("removes mode-000 subdirectories in %s", async mode => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), name = "local-aaaaaaaaaaaaaaaaaaaaaaaa", folder = join(root, name), locked = join(folder, "locked");
    await mkdir(locked, { recursive: true }); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n");
    await writeFile(`${folder}.flock`, ""); await writeFile(join(locked, "file"), "x");
    for (const p of [join(locked, "file"), locked, folder, `${folder}.flock`]) await agedBy(p, 2);
    await chmod(locked, 0);
    try {
      const r = spawnSync("perl", ["-e", await SUPERVISOR(), mode, root, mode === "tmprm" ? name : ""], { env: { ...process.env, HOME: home }, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0); expect(await exists(folder)).toBe(false);
    } finally { await chmod(locked, 0o700).catch(() => {}); }
  });
  it.each(["TERM", "INT", "HUP"])("does not start a remote command after %s during the temp sweep", async signal => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const script = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
    const start = script.indexOf("cmdpid= cancel_sig=\nfwd()"), end = script.indexOf('wait "$cmdpid"; rc=$?', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const fake = join(home, "perl"), marker = join(home, "started"), unreturned = join(home, "unreturned");
    await writeFile(unreturned, "attempt=term_aaaaaaaaaa\n");
    await mkdir(join(home, ".bb-slots/tmp"), { recursive: true });
    await writeFile(fake, '#!/bin/sh\ncase "$3" in tmpcreate) : > "$4/$5.flock" ;; tmpsweep) kill -"$SIGNAL" "$PPID" ;; tmprm) rm -rf "$4/$5"; rm -f "$4/$5.flock" ;; exec) shift 3; exec "$@" ;; esac\n', { mode: 0o755 });
    const shell = `expired() { return 1; }; mark="$UNRETURNED"; perl="$FAKE"; pl=x; attempt=term_aaaaaaaaaa; nosweep=; reg=; set -- sh -c 'echo started > "$MARKER"';\n${script.slice(start, end)}\nwait "$cmdpid" 2>/dev/null || :\n`;
    const r = spawnSync("sh", ["-c", shell], { env: { ...process.env, HOME: home, FAKE: fake, MARKER: marker, UNRETURNED: unreturned, SIGNAL: signal }, encoding: "utf8", timeout: 5000 });
    expect(r.error).toBeUndefined(); expect(await exists(marker)).toBe(false); expect(await exists(unreturned)).toBe(false);
    expect(await exists(join(home, ".bb-slots/tmp/term_aaaaaaaaaa"))).toBe(false);
  });
});

describe("temp setup review regressions", () => {
  it.each([false, true])("runs unchanged if the local final lock open fails (registered=%s)", async registered => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const hook = join(home, "hook"), callerTmp = join(home, "caller"); await mkdir(callerTmp);
    await writeFile(hook, '#!/bin/sh\nrm -f "$1"; mkdir "$1"\n', { mode: 0o755 });
    const bb = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) ${registered ? 'echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa"' : ':'} ;; esac`;
    const r = await run(bb, 'echo "$TMPDIR"; exit 5', "", [], { HOME: home, TMPDIR: callerTmp, SLOTS_RUN_TEST_TMP_BEFORE_OPEN: hook });
    expect(r.result.status, r.result.stderr).toBe(5); expect(r.result.stdout.trim()).toBe(callerTmp);
    expect(r.result.stderr.match(/per-run temp folder unavailable/g)).toHaveLength(1);
  });
  it("runs unchanged if the remote final lock open fails", async () => {
    const w = await world(), hook = join(w.dir, "hook"), callerTmp = join(w.dir, "caller"), planted = join(w.dir, "planted"); await mkdir(callerTmp);
    await writeFile(hook, '#!/bin/sh\nrm -f "$1"; mkdir "$1"; echo safe > "$1/keep"; echo "$1" > "$PLANTED"\n', { mode: 0o755 });
    const r = await w.sh('echo "HOME=$HOME"; echo "TEMP=$TMPDIR"; exit 5', { TMPDIR: callerTmp, SLOTS_RUN_TEST_TMP_BEFORE_OPEN: hook, PLANTED: planted });
    expect(r.status, r.stderr + r.stdout).toBe(5); expect(r.stdout).toContain(`HOME=${w.home}`); expect(r.stdout).toContain(`TEMP=${callerTmp}`);
    expect((r.stderr + r.stdout).match(/per-run temp folder unavailable/g)).toHaveLength(1);
    const lock = (await readFile(planted, "utf8")).trim();
    expect(lock.startsWith(join(w.home, ".bb-slots/tmp/term_"))).toBe(true);
    expect((await stat(lock)).isDirectory()).toBe(true); expect(await readFile(join(lock, "keep"), "utf8")).toBe("safe\n");
  });
  it.each(["SLOTS_RUN_TEST_TMP_INIT_FAIL", "SLOTS_RUN_TEST_TMP_INIT_CRASH"])("recovers initialization after %s", async failure => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), pl = await SUPERVISOR();
    const call = (extra: NodeJS.ProcessEnv) => spawnSync("perl", ["-e", pl, "tmpinit", root], { env: { ...process.env, HOME: home, ...extra } });
    const first = call({ [failure]: "1" }); expect(first.status === 1 || first.signal === "SIGKILL").toBe(true);
    expect(await exists(root)).toBe(false); expect(call({}).status).toBe(0);
    expect(await readFile(join(root, ".slots-tmp"), "utf8")).toBe("slots-tmp 1\n");
  });
  it("publishes one complete root under concurrent first initialization", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), pl = await SUPERVISOR();
    const calls = Array.from({ length: 8 }, () => new Promise<number | null>((resolve, reject) => {
      const p = spawn("perl", ["-e", pl, "tmpinit", root], { env: { ...process.env, HOME: home }, stdio: "ignore" });
      p.once("error", reject); p.once("exit", resolve);
    }));
    expect(await Promise.all(calls)).toEqual(Array(8).fill(0));
    expect(await readFile(join(root, ".slots-tmp"), "utf8")).toBe("slots-tmp 1\n");
  });
  it("never adopts a pre-existing unmarked root", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"); await mkdir(root, { recursive: true });
    const r = spawnSync("perl", ["-e", await SUPERVISOR(), "tmpinit", root], { env: { ...process.env, HOME: home } });
    expect(r.status).toBe(1); expect(await readdir(root)).toEqual([]);
  });
});

describe("additional temp review checks", () => {
  it("fails open on the remote runner when the temp root is a symlink", async () => {
    const w = await world(), target = join(w.dir, "target"), callerTmp = join(w.dir, "caller");
    await mkdir(target); await mkdir(callerTmp); await writeFile(join(target, "keep"), "safe");
    await mkdir(join(w.home, ".bb-slots")); await symlink(target, join(w.home, ".bb-slots/tmp"));
    const r = await w.sh('echo "TEMP=$TMPDIR"; exit 5', { TMPDIR: callerTmp });
    expect(r.status, r.stderr + r.stdout).toBe(5); expect(r.stdout).toContain(`TEMP=${callerTmp}`);
    expect((r.stderr + r.stdout).match(/per-run temp folder unavailable/g)).toHaveLength(1);
    expect(await readdir(target)).toEqual(["keep"]); expect(await readFile(join(target, "keep"), "utf8")).toBe("safe");
  });
  it.each([[false, "create"], [true, "create"], [false, "open"], [true, "open"], [false, "mkdir"], [true, "mkdir"]] as const)("sweeps on local %s/%s failure", async (registered, failure) => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), old = join(root, "local-aaaaaaaaaaaaaaaaaaaaaaaa"), hook = join(home, "hook");
    await mkdir(old, { recursive: true }); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n"); await agedBy(old, 2);
    const action = failure === "create" ? 'mkdir "$1"' : failure === "open" ? 'rm -f "$1"; mkdir "$1"' : 'mkdir "${1%.flock}"';
    await writeFile(hook, `#!/bin/sh\n${action}\n`, { mode: 0o755 });
    const bb = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) ${registered ? 'echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa"' : ':'} ;; esac`;
    const env = failure === "create" ? { SLOTS_RUN_TEST_TMP_BEFORE_CREATE: hook } : { SLOTS_RUN_TEST_TMP_BEFORE_OPEN: hook };
    const result = await run(bb, 'exit 5', "", [], { HOME: home, ...env });
    expect(result.result.status, result.result.stderr).toBe(5); expect(await exists(old)).toBe(false);
    expect(result.result.stderr.match(/per-run temp folder unavailable/g)).toHaveLength(1);
  });
  it.each([false, true])("respects --no-sweep on local final-open failure (registered=%s)", async registered => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), old = join(root, "local-aaaaaaaaaaaaaaaaaaaaaaaa"), hook = join(home, "hook");
    await mkdir(old, { recursive: true }); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n"); await agedBy(old, 2);
    await writeFile(hook, '#!/bin/sh\nrm -f "$1"; mkdir "$1"\n', { mode: 0o755 });
    const bb = `case "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) ${registered ? 'echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa"' : ':'} ;; esac`;
    const result = await run(bb, 'exit 5', "", ["--no-sweep"], { HOME: home, SLOTS_RUN_TEST_TMP_BEFORE_OPEN: hook });
    expect(result.result.status, result.result.stderr).toBe(5); expect(await exists(old)).toBe(true);
    expect(result.result.stderr.match(/per-run temp folder unavailable/g)).toHaveLength(1);
  });
  it("keeps the grouped command lock after both launcher and supervisor release their descriptors", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const bin = join(home, "bin"), ready = join(home, "ready"), closed = join(home, "closed"); await mkdir(bin);
    await writeFile(join(bin, "bb"), '#!/bin/sh\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa" ;; esac\n', { mode: 0o755 });
    const command = 'echo "$PPID $PPID" >> "$SLOTS_TEST_REG"; echo "$TMPDIR $PPID" > "$READY"; exec sleep 30';
    const wrapper = launch([join(import.meta.dirname, "slots-run.sh"), "--est", "1m", "--job", "test", "--", "sh", "-c", command],
      { env: { ...process.env, HOME: home, READY: ready, SLOTS_RUN_TEST_TMP_LAUNCHER_CLOSED: closed, PATH: `${bin}:${process.env.PATH}`, SLOTS_RUN_TEST_STEP: "0.01" }, stdio: "ignore" });
    await waitFor(ready); await waitFor(closed);
    const [folder, supervisor] = (await readFile(ready, "utf8")).trim().split(" ");
    process.kill(Number(supervisor), "SIGKILL");
    const probe = spawnSync("perl", ["-MFcntl=:flock", "-e", 'open my $f, ">>", $ARGV[0] or die; exit(flock($f, LOCK_EX|LOCK_NB) ? 0 : 1)', `${folder}.flock`]);
    expect(probe.status).toBe(1);
    await reap([wrapper]);
    const removed = spawnSync("perl", ["-e", await SUPERVISOR(), "tmprm", join(home, ".bb-slots/tmp"), folder!.split("/").at(-1)!], { env: { ...process.env, HOME: home } });
    expect(removed.status).toBe(0); expect(await exists(folder!)).toBe(false);
  });
  it("sweeps the aged grouped folder after the supervisor ends the group", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const bin = join(home, "bin"), ready = join(home, "ready"), closed = join(home, "closed"); await mkdir(bin);
    await writeFile(join(bin, "bb"), '#!/bin/sh\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa" ;; esac\n', { mode: 0o755 });
    const command = 'echo "$PPID $PPID" >> "$SLOTS_TEST_REG"; echo data > "$TMPDIR/file"; echo "$TMPDIR $PPID" > "$READY"; exec sleep 30';
    const wrapper = launch([join(import.meta.dirname, "slots-run.sh"), "--est", "1m", "--job", "test", "--", "sh", "-c", command],
      { env: { ...process.env, HOME: home, READY: ready, SLOTS_RUN_TEST_TMP_LAUNCHER_CLOSED: closed, PATH: `${bin}:${process.env.PATH}`, SLOTS_RUN_TEST_STEP: "0.01" }, stdio: "ignore" });
    await waitFor(ready); await waitFor(closed);
    const [folder, supervisor] = (await readFile(ready, "utf8")).trim().split(" ");
    for (const p of [join(folder!, "file"), folder!, `${folder}.flock`]) await agedBy(p, 2);
    wrapper.kill("SIGKILL"); await exited(wrapper);
    expect(await vanished(-Number(supervisor))).toBe(true);
    const swept = spawnSync("perl", ["-e", await SUPERVISOR(), "tmpsweep", join(home, ".bb-slots/tmp"), ""], { env: { ...process.env, HOME: home } });
    expect(swept.status).toBe(0); expect(await exists(folder!)).toBe(false);
  });
});

describe("second review repros", () => {
  const descriptorShells = dashPath ? ["sh", dashPath] : ["sh"];
  it.each(["TERM", "INT", "HUP", "cleanup", "none"])("handles expired deadline with cancellation=%s", async signal => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const script = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
    const start = script.indexOf("cmdpid= cancel_sig=\nfwd()"), end = script.indexOf('wait "$cmdpid"; rc=$?', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const fake = join(home, "perl"), marker = join(home, "started"), unreturned = join(home, "unreturned");
    await writeFile(unreturned, "attempt=term_aaaaaaaaaa\n"); await mkdir(join(home, ".bb-slots/tmp"), { recursive: true });
    await writeFile(fake, '#!/bin/sh\ncase "$3" in tmpcreate) : > "$4/$5.flock" ;; tmprm) if [ "$SIGNAL" = cleanup ]; then kill -TERM "$PPID"; fi; rm -rf "$4/$5"; rm -f "$4/$5.flock" ;; exec) shift 3; exec "$@" ;; esac\n', { mode: 0o755 });
    const shell = `expired() { if [ "$SIGNAL" != none ] && [ "$SIGNAL" != cleanup ]; then kill -"$SIGNAL" $$; fi; return 0; }; fail() { echo "slots-run setup-failed nonce"; exit 69; }; mark="$UNRETURNED"; perl="$FAKE"; pl=x; attempt=term_aaaaaaaaaa; nosweep=1; reg=; set -- sh -c 'echo started > "$MARKER"';\n${script.slice(start, end)}\nwait "$cmdpid" 2>/dev/null || :\n`;
    const r = spawnSync("sh", ["-c", shell], { env: { ...process.env, HOME: home, FAKE: fake, MARKER: marker, UNRETURNED: unreturned, SIGNAL: signal }, encoding: "utf8", timeout: 5000 });
    expect(r.status, r.stderr + r.stdout).toBe(signal !== "none" ? 130 : 69);
    if (signal !== "none") expect(r.stdout).not.toContain("setup-failed"); else expect(r.stdout).toContain("setup-failed");
    expect(await exists(marker)).toBe(false); expect(await exists(unreturned)).toBe(false);
  });
  it("does not reach launch when cancellation arrives after the deadline check", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const script = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
    const start = script.indexOf("cmdpid= cancel_sig=\nfwd()"), end = script.indexOf('wait "$cmdpid"; rc=$?', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const fake = join(home, "perl"), hook = join(home, "hook"), reached = join(home, "reached"), unreturned = join(home, "unreturned");
    await writeFile(unreturned, "attempt=term_aaaaaaaaaa\n"); await mkdir(join(home, ".bb-slots/tmp"), { recursive: true });
    await writeFile(fake, '#!/bin/sh\ncase "$3" in tmpcreate) : > "$4/$5.flock" ;; tmprm) rm -rf "$4/$5"; rm -f "$4/$5.flock" ;; exec) shift 3; exec "$@" ;; esac\n', { mode: 0o755 });
    await writeFile(hook, '#!/bin/sh\nkill -TERM "$PPID"\n', { mode: 0o755 });
    const launch = 'tmp_launch "$@" </dev/null 9>&- &';
    const block = script.slice(start, end).replace(launch, '"$HOOK"; : > "$REACHED"; ' + launch);
    expect(block).not.toBe(script.slice(start, end));
    const shell = `expired() { return 1; }; mark="$UNRETURNED"; perl="$FAKE"; pl=x; attempt=term_aaaaaaaaaa; nosweep=1; reg=; set -- sh -c 'exit 0';\n${block}\nwait "$cmdpid" 2>/dev/null || :\n`;
    const r = spawnSync("sh", ["-c", shell], { env: { ...process.env, HOME: home, FAKE: fake, HOOK: hook, REACHED: reached, UNRETURNED: unreturned }, encoding: "utf8", timeout: 5000 });
    expect(r.status, r.stderr + r.stdout).toBe(130); expect(await exists(reached)).toBe(false); expect(await exists(unreturned)).toBe(false);
  });
  it("forwards cancellation arriving after launch and before pid assignment", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const script = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
    const start = script.indexOf("cmdpid= cancel_sig=\nfwd()"), end = script.indexOf('wait "$cmdpid"; rc=$?', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const fake = join(home, "perl"), hook = join(home, "hook"), started = join(home, "started"), retry = join(home, "retry"), unreturned = join(home, "unreturned");
    await writeFile(unreturned, "attempt=term_aaaaaaaaaa\n"); await mkdir(join(home, ".bb-slots/tmp"), { recursive: true });
    await writeFile(fake, '#!/bin/sh\ncase "$3" in tmpcreate) : > "$4/$5.flock" ;; tmprm) rm -rf "$4/$5"; rm -f "$4/$5.flock" ;; exec) shift 3; exec "$@" ;; esac\n', { mode: 0o755 });
    await writeFile(hook, `#!/bin/sh\n${boundedWait("$STARTED", { predicate: "-e", maxMs: 5000 })}\nkill -TERM "$PPID"\n`, { mode: 0o755 });
    const launchLine = 'tmp_launch "$@" </dev/null 9>&- &';
    const block = script.slice(start, end).replace(launchLine, launchLine + '\n  "$HOOK"');
    expect(block).not.toBe(script.slice(start, end));
    const shell = `expired() { return 1; }; fail() { : > "$RETRY"; exit 69; }; mark="$UNRETURNED"; perl="$FAKE"; pl=x; attempt=term_aaaaaaaaaa; nosweep=1; reg=; set -- sh -c 'echo started > "$STARTED"; exec sleep 30';\n${block}\nwait "$cmdpid"; exit $?\n`;
    const child = launch(["-c", shell], { env: { ...process.env, HOME: home, FAKE: fake, HOOK: hook, STARTED: started, RETRY: retry, UNRETURNED: unreturned }, stdio: "ignore" });
    try {
      const rc = await within(exited(child), 7000);
      expect(rc).not.toBeUndefined(); expect([130, 143]).toContain(rc);
      expect(await exists(started)).toBe(true); expect(await exists(retry)).toBe(false);
    } finally { await reap([child]); }
  });
  it.each(descriptorShells.flatMap(shell => [[shell, false, false], [shell, true, false], [shell, false, true], [shell, true, true]] as [string, boolean, boolean][]))("preserves caller fd 6 with %s (registered=%s, open failure=%s)", async (shell, registered, failure) => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const bin = join(home, "bin"), out = join(home, "fd6"), callerTmp = join(home, "caller"), hook = join(home, "hook"); await mkdir(bin); await mkdir(callerTmp);
    const bb = `#!/bin/sh\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) ${registered ? 'echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa"' : ':'} ;; esac\n`;
    await writeFile(join(bin, "bb"), bb, { mode: 0o755 });
    await writeFile(hook, '#!/bin/sh\nrm -f "$1"; mkdir "$1"\n', { mode: 0o755 });
    const cmd = `exec 6>"$FD_OUT"; exec "$WRAPPER_SHELL" "$SCRIPT" --est 1m --job test -- sh -c 'echo kept >&6; echo "$TMPDIR"; exit 5'`;
    const r = await runSh(["-c", cmd], { env: { ...process.env, HOME: home, TMPDIR: callerTmp, FD_OUT: out, WRAPPER_SHELL: shell, SCRIPT: join(import.meta.dirname, "slots-run.sh"), PATH: `${bin}:${process.env.PATH}`, SLOTS_RUN_TEST_STEP: "0.01", ...(failure ? { SLOTS_RUN_TEST_TMP_BEFORE_OPEN: hook } : {}) }, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(5); expect(await readFile(out, "utf8")).toBe("kept\n");
    if (failure) { expect(r.stdout.trim()).toBe(callerTmp); expect(r.stderr.match(/per-run temp folder unavailable/g)).toHaveLength(1); }
    else { expect(r.stdout.trim()).toMatch(/\/\.bb-slots\/tmp\/local-/); expect(r.stderr).not.toContain("per-run temp folder unavailable"); }
  });
  it.each(descriptorShells.flatMap(shell => [3, 4, 5, 6, 8].flatMap(n => [[shell, n, false], [shell, n, true]] as [string, number, boolean][])))("uses free fd with %s/%s (registered=%s)", async (shell, spare, registered) => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const bin = join(home, "bin"), out = join(home, "fds"); await mkdir(bin);
    const bb = `#!/bin/sh\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) ${registered ? 'echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa"' : ':'} ;; esac\n`;
    await writeFile(join(bin, "bb"), bb, { mode: 0o755 });
    const used = [3, 4, 5, 6, 8].filter(n => n !== spare), opens = used.map(n => `${n}>"$FD_OUT.${n}"`).join(" ");
    const writes = used.map(n => `echo kept >&${n}`).join("; ");
    const cmd = `exec ${opens}; exec "$WRAPPER_SHELL" "$SCRIPT" --est 1m --job test -- sh -c '${writes}; echo "$TMPDIR"; exit 5'`;
    const r = await runSh(["-c", cmd], { env: { ...process.env, HOME: home, FD_OUT: out, WRAPPER_SHELL: shell, SCRIPT: join(import.meta.dirname, "slots-run.sh"), PATH: `${bin}:${process.env.PATH}`, SLOTS_RUN_TEST_STEP: "0.01" }, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(5); expect(r.stdout.trim()).toMatch(/\/\.bb-slots\/tmp\/local-/);
    expect(r.stderr).not.toContain("per-run temp folder unavailable");
    for (const n of used) expect(await readFile(`${out}.${n}`, "utf8")).toBe("kept\n");
  });
  it("preserves caller fd 6 on the remote runner", async () => {
    const w = await world(), out = join(w.dir, "fd6");
    const cmd = `exec 6>"$FD_OUT"; exec sh "$SCRIPT" --anywhere --est 1m --job test -- sh -c 'echo kept >&6; echo "HOME=$HOME"; exit 5'`;
    const r = await runSh(["-c", cmd], { cwd: w.repo, env: w.env({ FD_OUT: out, SCRIPT: join(import.meta.dirname, "slots-run.sh") }), encoding: "utf8" });
    expect(r.status, r.stderr + r.stdout).toBe(5); expect(r.stdout, r.stderr).toContain(`HOME=${w.home}`); expect(await readFile(out, "utf8")).toBe("kept\n");
  });
  it.each([false, true])("preserves occupied caller descriptors when no save fd is available (registered=%s)", async registered => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const bin = join(home, "bin"), out = join(home, "fds"); await mkdir(bin);
    const bb = `#!/bin/sh\ncase $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) ${registered ? 'echo "reg-aaaaaaaaaaaaaaaaaaaaaaaa"' : ':'} ;; esac\n`;
    await writeFile(join(bin, "bb"), bb, { mode: 0o755 });
    const cmd = 'exec 3>"$FD_OUT.3" 4>"$FD_OUT.4" 5>"$FD_OUT.5" 6>"$FD_OUT.6" 8>"$FD_OUT.8"; exec sh "$SCRIPT" --est 1m --job test -- sh -c "echo kept >&3; echo kept >&4; echo kept >&5; echo kept >&6; echo kept >&8; exit 5"';
    const r = await runSh(["-c", cmd], { env: { ...process.env, HOME: home, FD_OUT: out, SCRIPT: join(import.meta.dirname, "slots-run.sh"), PATH: `${bin}:${process.env.PATH}`, SLOTS_RUN_TEST_STEP: "0.01" }, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(5); expect(r.stderr.match(/per-run temp folder unavailable/g)).toHaveLength(1);
    for (const n of [3, 4, 5, 6, 8]) expect(await readFile(`${out}.${n}`, "utf8")).toBe("kept\n");
  });
  it("runs the grouped command directly when Perl is absent", async () => {
    const script = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
    const start = script.indexOf("run_grouped() {"), end = script.indexOf("run_local() {", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const shell = `tmp_prepare() { perl=; return 1; }; tmp_sweep() { :; }; tmp_warn() { echo warning >&2; };\n${script.slice(start, end)}\nrun_grouped sh -c 'echo "$TMPDIR"; exit 5'\n`;
    const r = spawnSync("sh", ["-c", shell], { encoding: "utf8", env: { ...process.env, TMPDIR: "/caller" } });
    expect(r.status, r.stderr).toBe(5); expect(r.stdout).toBe("/caller\n"); expect(r.stderr).toBe("warning\n");
  });
  it.each(["young", "foreign"])("restores restrictive modes when a %s descendant prevents sweeping", async reason => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), folder = join(root, "local-aaaaaaaaaaaaaaaaaaaaaaaa"), locked = join(folder, "locked"), item = join(locked, reason === "foreign" ? "foreign" : "young");
    await mkdir(locked, { recursive: true }); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n"); await writeFile(`${folder}.flock`, "");
    if (reason === "foreign") { await mkdir(item); await agedBy(item, 2); } else await writeFile(item, "young");
    for (const p of [locked, folder, `${folder}.flock`]) await agedBy(p, 2); await chmod(locked, 0); await chmod(folder, 0o500);
    try {
      const r = spawnSync("perl", ["-e", await SUPERVISOR(), "tmpsweep", root, ""], { env: { ...process.env, HOME: home, SLOTS_RUN_TEST_FOREIGN_DEV: "foreign" } });
      expect(r.status).toBe(0); expect(await exists(folder)).toBe(true); expect((await stat(locked)).mode & 0o777).toBe(0); expect((await stat(folder)).mode & 0o777).toBe(0o500);
    } finally { await chmod(folder, 0o700).catch(() => {}); await chmod(locked, 0o700).catch(() => {}); }
  });
  it("restores restrictive modes if removal fails", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const root = join(home, ".bb-slots/tmp"), folder = join(root, "local-aaaaaaaaaaaaaaaaaaaaaaaa"), locked = join(folder, "locked"), bin = join(home, "bin");
    await mkdir(locked, { recursive: true }); await mkdir(bin); await writeFile(join(root, ".slots-tmp"), "slots-tmp 1\n");
    await writeFile(`${folder}.flock`, ""); await writeFile(join(locked, "file"), "x"); await writeFile(join(bin, "rm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await chmod(locked, 0);
    try {
      const r = spawnSync("perl", ["-e", await SUPERVISOR(), "tmprm", root, "local-aaaaaaaaaaaaaaaaaaaaaaaa"], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } });
      expect(r.status).toBe(0); expect(await exists(folder)).toBe(true); expect((await stat(locked)).mode & 0o777).toBe(0);
    } finally { await chmod(locked, 0o700).catch(() => {}); }
  });

});
