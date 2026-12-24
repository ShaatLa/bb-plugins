// Fixtures shared by the wrapper-*.test.ts files. Importing this module gives the importing file a temporary HOME. It does not import vitest (the SDK import check allows that only in test files), so each file registers the cleanup hooks itself.
import { rm, stat, readFile, mkdtemp, writeFile, chmod, realpath, mkdir, readdir, utimes, symlink } from "node:fs/promises";
import { realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChildProcess, type SpawnOptions, spawn, spawnSync, execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export const dirs: string[] = [];
export const cleanupFixtures = async () => { await reapFixtures(); for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); };
// The wrapper keeps state under HOME, so no fixture here may launch it with the developer's: a fixture that sets none of its own inherits this one.
const testHome = realpathSync(mkdtempSync(join(tmpdir(), "slots-local-home-")));
process.env.HOME = testHome;
export const removeTestHome = () => rmSync(testHome, { recursive: true, force: true });

// macOS checks a new executable file on its first run (0.1-0.3 s, in one daemon for all processes), and the shared fixtures
// write several per test. So each of their fake tools is a link to one read-only stub, checked once per test file, which
// sources the script beside the link; `$0` and the arguments are those of a script of its own.
const STUB = join(testHome, "fake-exe");
writeFileSync(STUB, '#!/bin/sh\n. "$0.body"\n', { mode: 0o555 });
/** Writes (or replaces) the fake `sh` tool at `path`. */
export async function fakeExe(path: string, script: string) {
  await writeFile(`${path}.body`, script.replace(/^#!\/bin\/sh\n/, ""));
  await rm(path, { force: true });
  await symlink(STUB, path);
}

// --- Fixture process harness: each slots-run.sh fixture owns one process group, and every group is reaped ---
// The fixture runs under `launch` (its own detached group, registered before anything waits on it). Descendants that move
// to another group are found through the PID/PPID/PGID tree before any signal. A group that may outlive its parent is
// registered, so it is found even after the parent has exited: a fixture command that detaches itself on purpose appends
// "<pid> <pgid>" to $SLOTS_TEST_REG, and the fake `terminal run` does it for the command the real runner moves into its own
// group (the runner's setpgrp) before that command starts. Nothing is signaled by name, and never the group of this test
// process. Without a usable `ps` the reaper still signals the root and registered groups.
export const fixtures = new Map<ChildProcess, string>(); // root child -> its registration file
let regSeq = 0;
export const psQuery = { bin: "ps", timeoutMs: 5000 }; // the process table query is bounded; a test may point these at a missing or hung ps
// Prefixed to the command of a fake `terminal run` (see TRACK_COMMAND): registers that shell and its group.
const REGISTER_SELF = `perl -e 'open F, ">>", $ENV{SLOTS_TEST_REG}; print F getppid(), " ", getpgrp(), $/'; `;
/** Shell for a fake `terminal run`, before it runs the runner: a trailing `sh -c <text>` command registers its own group first. */
export const TRACK_COMMAND = `if [ -n "$SLOTS_TEST_PRELUDE" ]; then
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
export const NONCE_ARG = '$(shift $((8 + $5 + $6)); echo "$5")';
const UPLOAD_ARG = '$(shift $((8 + $5 + $6)); echo "$4")';
/** The per-attempt id the wrapper passes after the 13 older runner arguments (key, rel, hash, upload, nonce, retmax, git mode, parts, reg, iuse, ilease, input token, input file). */
const ATTEMPT_ARG = '$(shift $((8 + $5 + $6)); echo "${14}")';
/** The mirror key the wrapper passes to the runner (the first runner argument). */
const KEY_ARG = '$(shift $((8 + $5 + $6)); echo "$1")';
export function launch(args: string[], opts: SpawnOptions = {}) {
  const reg = join(tmpdir(), `slots-fixture-${process.pid}-${++regSeq}.reg`); dirs.push(reg);
  const child = spawn("sh", args, { ...opts, detached: true, env: { ...(opts.env ?? process.env), SLOTS_TEST_REG: reg, SLOTS_TEST_PRELUDE: REGISTER_SELF } });
  fixtures.set(child, reg);
  return child;
}
type Proc = { pid: number; ppid: number; pgid: number; zombie: boolean };
/** The process table, or undefined where `ps` cannot run; the reaper then falls back to the registered groups alone. */
const procTable = (): Proc[] | undefined => {
  const ran = spawnSync(psQuery.bin, ["-axo", "pid=,ppid=,pgid=,stat="], { encoding: "utf8", timeout: psQuery.timeoutMs, killSignal: "SIGKILL", maxBuffer: 32 << 20 });
  const out = ran.error || ran.status !== 0 ? undefined : ran.stdout;
  return out === undefined ? undefined : out.split("\n").flatMap(line => {
    const [pid, ppid, pgid, stat] = line.trim().split(/\s+/);
    return stat && [pid, ppid, pgid].every(n => Number.isInteger(Number(n))) ? [{ pid: +pid, ppid: +ppid, pgid: +pgid, zombie: stat.startsWith("Z") }] : [];
  });
};
// EPERM means the group exists but cannot be signaled (or only a zombie is left): not gone.
export const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
export async function registered(reg: string) {
  return (await readFile(reg, "utf8").catch(() => "")).split("\n").flatMap(line => { const [pid, pgid] = line.split(" ").map(Number); return pid > 0 && pgid > 0 ? [{ pid, pgid }] : []; });
}
/** The groups of these fixtures and every transitive descendant outside them, wherever it has moved. */
export async function ownedBy(roots: ChildProcess[]) {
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
export async function reap(roots: ChildProcess[]) {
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
export async function reapFixtures() { const roots = [...fixtures.keys()]; try { await reap(roots); } finally { for (const c of roots) fixtures.delete(c); } }
/** ESRCH for a pid or (negative) group, allowing the moment the kernel needs to reap an orphaned zombie (macOS answers EPERM for a group of zombies). */
export const esrch = async (id: number) => {
  let last: string | undefined = "alive";
  for (let i = 0; i < 300; i++) {
    try { process.kill(id, 0); last = "alive"; } catch (e) { last = (e as NodeJS.ErrnoException).code; if (id > 0 || last !== "EPERM") return last; }
    await sleep(10);
  }
  return last;
};
export const within = async <T,>(p: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([p, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]); } finally { clearTimeout(timer); }
};
type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number; encoding?: string };
/** Run slots-run.sh (or any `sh` argument list) as a fixture: stdout/stderr collected, result at exit, bounded by `timeout`. */
export async function runSh(args: string[], { input = "", timeout = 60000, cwd, env }: RunOptions = {}) {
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
export const boundedWait = (path: string, { predicate, maxMs = 30000, step = 10000 }: { predicate: "-e" | "-s"; maxMs?: number; step?: number }) => {
  if (maxMs <= 0 || maxMs > 60000) throw new Error("invalid fixture deadline");
  return `perl -MTime::HiRes=clock_gettime,usleep,CLOCK_MONOTONIC -e 'my ($path,$pred,$ms,$step)=@ARGV; my $end=clock_gettime(CLOCK_MONOTONIC)+$ms/1000; while (1) { exit 0 if $pred eq "-e" ? -e $path : -s $path; if (clock_gettime(CLOCK_MONOTONIC) >= $end) { print STDERR "bounded-wait-timeout $path\\n"; exit 97; } usleep($step); }' -- "${path}" "${predicate}" ${maxMs} ${step} || exit $?`;
};
export const receiptWait = (maxMs = 30000, predicate: "-e" | "-s" = "-e") => `: > "$READY"; ${boundedWait("$STOP", { predicate, maxMs })}; `;

/** A command that waits until the log holds `count` heartbeats (at most 10 s), then runs `then`: a heartbeat cycle is slower on some hosts. */
export const waitLog = (count: number, then = ":") => `i=0; until [ "$(grep -c "slots heartbeat" "$LOG")" -ge ${count} ] || [ $i -ge 1000 ]; do i=$((i + 1)); sleep 0.01; done; ${then}`;
export async function run(body: string, command: string, input = "", args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), "slots-wrapper-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log");
  await fakeExe(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\n${body}\n`);
  const result = await runSh(["./slots-run.sh", ...args, "--est", "1m", "--job", "test", "--", "sh", "-c", command], {
    cwd: import.meta.dirname, input, encoding: "utf8", env: { ...process.env, LOG: log, SLOTS_RUN_TEST_STEP: "0.01", ...extraEnv, PATH: `${dir}:${extraEnv.PATH ?? process.env.PATH}` }, timeout: 30000,
  });
  return { result, log: await readFile(log, "utf8") };
}
export const REG_ID = "reg-" + "q".repeat(24);
export const registering = (reply: string) => `case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) echo "${reply}" ;; esac`;
// The supervisor must get the caller's stdin: dash replaces fd 0 of a background command before `<&0` is read. The command sees no
// copy of the stdin at fd 9; with a closed fd 0 the command still runs and its status comes back. Run by the system sh and by dash.
export const dashPath = spawnSync("sh", ["-c", "command -v dash"], { encoding: "utf8" }).stdout.trim();
/** Waits for a pid or (negative) group to disappear; the supervisor needs about a second to notice a lost wrapper, three more to insist. */
export const vanished = async (id: number, ms = 12_000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { process.kill(id, 0); } catch { return true; } await sleep(50); } return false; };
export const SUPERVISOR = async () => (await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8")).match(/^PL='\n([\s\S]*?)\n'$/m)![1]!;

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
/** The remote scenario of the spill test with a fake `slots run register`: the fake machine runs the runner locally under its own HOME. */
export async function remoteWorld(register: string, acquireOut = "use use-1 lease lease-2 renew 30 host host_example") {
  const dir = await mkdtemp(join(tmpdir(), "slots-spill-")); dirs.push(dir);
  const repo = join(dir, "repo"), home = join(dir, "home"), log = join(dir, "log"), bb = join(dir, "bin", "bb");
  spawnSync("mkdir", ["-p", join(repo, "pkg"), join(dir, "bin"), home]);
  spawnSync("git", ["init", "-q", repo]); await writeFile(join(repo, "pkg", "a.txt"), "tracked");
  spawnSync("git", ["-C", repo, "add", "."]); spawnSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init"]);
  await writeFile(join(dir, "terminal-helper.py"), REMOTE_PTY);
  await fakeExe(bb, `#!/bin/sh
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
`);
  const run = (command: string, extra: NodeJS.ProcessEnv = {}, options: string[] = [], raw = false) => runSh([join(import.meta.dirname, "slots-run.sh"), "--spill", ...options, "--est", "1m", "--job", "t", "--", ...(raw ? [command] : ["sh", "-c", command])], {
    cwd: join(repo, "pkg"), encoding: "utf8", timeout: 20000,
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, LOG: log, FAKE_HOME: home, PTY_HELPER: join(dir, "terminal-helper.py"), SLOTS_RUN_UPLOAD_DIR: dir, SLOTS_RUN_TEST_STEP: "0.01", ...extra, HOME: home } });
  return { run, home, repo, dir, log: () => readFile(log, "utf8") };
}

// --- Files written by a remote run come back (the fake bb runs the real runner on this machine with a separate HOME) ---
export const FAKE_BB = `#!/bin/sh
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
  "slots run") [ -z "$REGISTER_REPLY" ] || echo "$REGISTER_REPLY" ;;
  "slots done")
    case " $* " in *" --setup-error "*) [ -z "$DONE_ERROR_FAIL" ] || exit 2 ;; esac
    case " $* " in *" --setup-step "*)
      [ -z "$DONE_STEP_FAIL" ] || exit 2
      [ -z "$DONE_STEP_HANG" ] || exec sleep 20 ;;
    esac ;;
  "slots heartbeat")
    # MIRROR_CLEAR_FAIL: the first report that the mirror wait ended does not arrive.
    case " $* " in *" --mirror-wait 0 "*) if [ -n "$MIRROR_CLEAR_FAIL" ] && [ ! -e "$LOG.clear-failed" ]; then : > "$LOG.clear-failed"; exit 1; fi ;; esac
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
  "file remove") if [ -n "$REMOVE_FAIL" ]; then case $last in *.unreturned.*) exit 1 ;; esac; fi; if [ -n "$REMOVE_RESULT_FAIL" ]; then case $last in */returns/*) exit 1 ;; esac; fi; rm -rf "$last" ;;
  # TERMINAL_CLOSE: as the BB host daemon closes a terminal: HUP to the group of its root process, the runner, and KILL to that group 2 s later.
  "terminal close") if [ -n "$TERMINAL_CLOSE" ] && p=$(cat "$LOG.term.$3" 2>/dev/null); then kill -s HUP -- "-$p" 2>/dev/null; sleep 2; kill -s KILL -- "-$p" 2>/dev/null; fi ;;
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
    # \${#a} counts bytes in the C locale (the subshell keeps it from the runner); a wc per argument is hundreds of processes a run.
    shape_max=$(LC_ALL=C; m=0; for a; do [ \${#a} -le "$m" ] || m=\${#a}; done; echo "$m")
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
    # The runner of a terminal that can be closed leads a group of its own, so it outlives a signal to the wrapper's group.
    if [ -n "$TERMINAL_CLOSE" ]; then
      ${TRACK_COMMAND}HOME="$FAKE_HOME" perl -e '$SIG{INT} = $SIG{QUIT} = "DEFAULT"; setpgrp(0, 0); open my $r, ">>", $ENV{SLOTS_TEST_REG} or die; print $r "$$ $$\\n"; close $r; my $f = shift; open my $h, ">", "$f.tmp" or die; print $h $$; close $h; rename "$f.tmp", $f; exec @ARGV' "$LOG.term.$id" "$@" & wait $!; rc=$?; echo "Terminal $id exited with code $rc."; exit "$rc"
    fi
    ${TRACK_COMMAND}HOME="$FAKE_HOME" "$@"; rc=$?; [ -z "$AFTER_RUN_CLOCK" ] || { : > "$LOG.ran"; [ -z "$JUMP_AT_END" ] || echo "$AFTER_RUN_CLOCK" > "$SLOTS_RUN_TEST_CLOCK"; }; echo "Terminal $id exited with code $rc."; exit "$rc" ;;
esac
`;
export async function world(setup: Record<string, string> = {}, base = tmpdir()) {
  const dir = await realpath(await mkdtemp(join(base, "slots-return-"))); dirs.push(dir);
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
  await fakeExe(join(bin, "bb"), FAKE_BB);
  // How many entries and file bytes a forged archive holds: what an honest runner announces for it.
  await writeFile(join(bin, "tarcount.cjs"), `const z=require("zlib"),fs=require("fs");const b=z.gunzipSync(Buffer.from(fs.readFileSync(process.argv[2],"latin1"),"base64"));let o=0,c=0,t=0;while(o+512<=b.length&&!b.subarray(o,o+512).every(x=>x===0)){const ty=String.fromCharCode(b[o+156]||48);const sz=parseInt(b.toString("ascii",o+124,o+136).replace(/\\0.*$/s,"").trim()||"0",8);o+=512;if(ty!=="x"){c++;if(ty==="0")t+=sz}o+=Math.ceil(sz/512)*512}console.log(c+" "+t)\n`);
  // Shims: the date of the remote machine follows its test clock; rm, rmdir and mkdir log what they were asked (TRACE_FS), as "<HOME>\t<tool>\t<arguments>".
  // They are on PATH only for a run that sets one of the two: each call through a shim costs one more shell.
  const shims = join(dir, "shims"); await mkdir(shims);
  await fakeExe(join(shims, "date"), `#!/bin/sh\nif [ "$1" = "+%s" ] && [ -n "$SLOTS_RUN_TEST_CLOCK" ]; then cat "$SLOTS_RUN_TEST_CLOCK"; exit 0; fi\nexec /bin/date "$@"\n`);
  for (const tool of ["rm", "rmdir", "mkdir"]) { await fakeExe(join(shims, tool), `#!/bin/sh\n[ -z "$TRACE_FS" ] || printf '%s\\t%s\\t%s\\n' "$HOME" "${tool}" "$*" >> "$TRACE_FS"\nexec /bin/${tool} "$@"\n`); }
  await fakeExe(join(bin, "trash"), `#!/bin/sh\nmkdir -p "${dir}/trash"; for a; do echo "$a" >> "${dir}/trashed"; mv "$a" "${dir}/trash/$(echo "$a" | tr / _)"; done\n`);
  const log = join(dir, "log");
  const env = (extra: Record<string, string> = {}) => ({ ...process.env, HOME: local, PATH: `${bin}:${extra.SLOTS_RUN_TEST_CLOCK || extra.TRACE_FS ? `${shims}:` : ""}${process.env.PATH}`, LOG: log, FAKE_HOME: home, REPO: repo, SLOTS_RUN_UPLOAD_DIR: dir,
    SLOTS_RUN_TRASH: join(bin, "trash"), SLOTS_RUN_TEST_STEP: "0.01", ...extra });
  const args = (command: string, options: string[] = []) => [join(import.meta.dirname, "slots-run.sh"), "--anywhere", ...options, "--est", "1m", "--job", "t", "--", "sh", "-c", command];
  const sh = (command: string, extra: Record<string, string> = {}) => runSh(args(command), { cwd: repo, encoding: "utf8", timeout: 60000, env: env(extra) });
  const start = (command: string, extra: Record<string, string> = {}) => launch(args(command), { cwd: repo, detached: true, env: env(extra), stdio: "ignore" });
  const key = createHash("sha1").update(repo).digest("hex").slice(0, 16);
  return { dir, repo, home, local, key, args, env, mirror: join(home, ".bb-slots", "work", key), sh, start, log: () => readFile(log, "utf8"), read: (f: string) => readFile(join(repo, f), "utf8"), bin };
}
export const exists = (p: string) => stat(p).then(() => true, () => false);
/** Every file the fake machine still holds in its result folders (~/.bb-slots/returns/<attempt>/...), as "<attempt>/<name>". */
export const returnFiles = async (w: { home: string }) => {
  const root = join(w.home, ".bb-slots", "returns"), out: string[] = [];
  for (const a of await readdir(root).catch(() => [] as string[])) for (const f of await readdir(join(root, a)).catch(() => [] as string[])) out.push(`${a}/${f}`);
  return out;
};
export const waitFor = async (p: string, tries = 1000) => { for (let i = 0; i < tries; i++) { if (await exists(p)) return; await sleep(10); } throw new Error("timeout waiting for " + p); };
export const exited = (c: ReturnType<typeof spawn>) => new Promise<number | null>(resolve => { if (c.exitCode !== null) resolve(c.exitCode); else c.once("exit", resolve); });

export const targetGrant = (hostId = "host_example", useId = "use-11", leaseId = "lease-12", placement = "remote") =>
  JSON.stringify({ ok: true, data: { kind: "leased", useId, lease: { id: leaseId, hostId, placement }, renewSeconds: 30 } });
export const targetArgs = (w: Awaited<ReturnType<typeof world>>, command: string, host = "host_example", extra: string[] = []) => {
  const [script, , ...args] = w.args(command, ["--target-host", host, ...extra]);
  return [script, ...args];
};

export const clockConfig = (value: number | string = 20) => JSON.stringify({ ok: true, data: { key: "dockerClockSkewLimitMs", value } });
export const clockResult = (output: string) => JSON.stringify({ observation: "exited", exitCode: 0, output: "\n" + output + "\n" });
export const clockCommand = 'if [ "$HOME" = "$FAKE_HOME" ]; then echo remote; else echo local; fi';

// A minimal tar writer for hostile archives.
export function tarOf(entries: { name: string; type?: string; data?: string; link?: string; pax?: Record<string, string> }[]) {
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

// --- Docker clock resync on the remote Colima VM, under the machine's clock hold ---
export const MID = "0123456789abcdef0123456789abcdef", TOKEN = "abcdefghijklmnopqrstuvwx";
export const exitWith = (code: number, output = "") => JSON.stringify({ observation: "exited", exitCode: code, output });
export const resyncConfig = (value = "on") => JSON.stringify({ ok: true, data: { key: "dockerClockResync", value } });

// --- setup-failed names the preparation phase that failed ---
export const doneLines = (log: string) => log.split("\n").filter(line => line.startsWith("slots done "));
/** A tool that fails or acts only inside the other machine's runner (HOME is the fake one there); the wrapper itself runs the real tool. */
export async function shim(w: Awaited<ReturnType<typeof world>>, tool: string, body: string) {
  const real = execFileSync("which", [tool], { encoding: "utf8" }).trim();
  await fakeExe(join(w.bin, tool), `#!/bin/sh\nif [ "$HOME" = "$FAKE_HOME" ]; then\n${body}\nfi\nexec "${real}" "$@"\n`);
}

// --- Carried inputs: `--git --input <path>` (the fake bb runs the real runner with a separate HOME) ---
export const INPUT_ON = '{"ok":true,"data":{"values":{"inputTransport":"on","inputRoots":""}}}';
export async function inputWorld(config = INPUT_ON, base?: string) {
  const w = await world({}, base);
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
export const tree = async (dir: string): Promise<string[]> => (await readdir(dir, { recursive: true })).sort();

// --- BB Terminal refuses an argument over 10000 characters and a command over 256 elements, so RUNNER and PL travel as bounded chunks ---
const slotsRunSource = () => readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
/** The text of a single-quoted shell variable of slots-run.sh (RUNNER, PL), final newline included. */
export const embeddedScript = async (name: string) => {
  const found = new RegExp(`^${name}='([\\s\\S]*?\\n)'$`, "m").exec(await slotsRunSource());
  if (!found) throw new Error(`${name} not found in slots-run.sh`);
  return found[1];
};
export const lines = (log: string, start: string) => log.split("\n").filter(line => line.startsWith(start));

// --- Remote cleanup: mirrors, transfer folders, result folders and the unreturned marker ---
export const DAY = 86400;
export const agedBy = async (p: string, days: number) => { const t = Date.now() / 1000 - days * DAY; await utimes(p, t, t); };
export const OLD = "0123456789abcdef", OLD2 = "fedcba9876543210", OWN = "aaaaaaaaaaaaaaaa";
/** `df` shim: `seq` reports the successive words of DF_SEQ call after call; `badexit` prints a valid row for DF_KB free and exits 1; `fixed` reports DF_KB free; `count` reports DF_BASE_KB plus DF_STEP_KB for every mirror folder (a name without a dot) gone since DF_TOTAL were there; `fail` and `garbage` give no reading. */
export const DF_SHIM = `#!/bin/sh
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
export async function plHelper() {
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
  await fakeExe(join(shim, "df"), DF_SHIM);
  /** Runs the helper with the df shim first on PATH; `env` carries the shim's settings and any test hook. */
  const perlEnv = (env: Record<string, string>, ...args: string[]) => spawnSync("perl", ["-e", pl, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${shim}:${process.env.PATH}`, DF_WORK: base, ...env } });
  return { root, base, perl, perlEnv, shim, mirror, side, has: (n: string) => exists(join(base, n)) };
}
export const K3 = "1111aaaa2222bbbb", K4 = "3333cccc4444dddd", K5 = "5555eeee6666ffff", K6 = "7777000088889999";
