import { vi, afterEach, afterAll, it, expect, describe } from "vitest";
import { mkdir, writeFile, chmod, readdir, symlink, readFile, stat, rm, readlink, utimes, realpath, mkdtemp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn, execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { dirs, cleanupFixtures, removeTestHome, launch, groupAlive, ownedBy, reap, esrch, within, runSh, boundedWait, receiptWait, run, SUPERVISOR, world, exists, returnFiles, waitFor, exited, targetGrant, targetArgs, clockConfig, clockResult, tarOf, MID, exitWith, resyncConfig, shim, tree, lines, DAY, agedBy, OLD, OLD2, OWN, plHelper, K3 } from "./wrapper-harness.js";

// A remote-run test starts hundreds of processes: on a loaded Mac one takes 20 s and more, several times that under a busy suite. This limit only catches a hang.
vi.setConfig({ testTimeout: 90000 });
afterEach(cleanupFixtures);
afterAll(removeTestHome);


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
  // A long interval: the watch of the wait is then inside its sleep when it is stopped, which is when the shell would report the kill.
  const watching = { LIVE_OUTPUT: "1", SLOTS_RUN_TEST_STEP: "0.3" };
  const one = watched(w, command, watching);
  let two: ReturnType<typeof watched> | undefined;
  try {
    await until(() => exists(second), "the first command");
    two = watched(w, command, watching);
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
  expect(one.seen.err + two.seen.err).not.toContain("Killed"); // the watch of the wait ends without a shell message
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
it("does not extend the transfer budget when the mirror lock was free", async () => {
  const w = await world(), clock = join(w.dir, "clock"); await writeFile(clock, "1000000");
  // The budget ends while the free directory lock is taken: nothing was waited for.
  await shim(w, "mkdir", `case "$1" in *.lock) echo ${1_000_000 + 7300} > "$SLOTS_RUN_TEST_CLOCK" ;; esac`);
  const r = await w.sh('if [ "$HOME" = "$FAKE_HOME" ]; then echo ran-remote; else echo ran-local; fi', { SLOTS_RUN_TEST_CLOCK: clock });
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain("ran-local"); expect(r.stdout).not.toContain("ran-remote");
  expect(r.stdout).toContain("the transfer budget of this attempt ended"); expect(r.stderr).toContain("retrying locally");
}, 60000);
it("reports the end of a mirror wait again when the report did not arrive, while the command still runs", async () => {
  const w = await world(), work = join(w.home, ".bb-slots", "work"), finish = join(w.dir, "finish");
  await mkdir(work, { recursive: true });
  const holder = await holdMirror(join(work, `${w.key}.flock`));
  const run = watched(w, `${boundedWait(finish, { predicate: "-e" })}; echo done-here`, { LIVE_OUTPUT: "1", MIRROR_CLEAR_FAIL: "1" });
  const reports = async () => waitReports(await w.log().catch(() => "")); // the log appears with the first call
  const cleared = async () => (await reports()).filter(line => line.endsWith("--mirror-wait 0")).length;
  try {
    await until(async () => (await reports()).length > 0, "the report to Slots");
    holder.stdin.end();
    await until(async () => await cleared() === 2, "the second report");
    await sleep(500); // many intervals
    expect(await cleared()).toBe(2); expect(run.child.exitCode).toBeNull();
    await writeFile(finish, "");
    expect(await run.done).toBe(0);
  } finally { holder.kill("SIGKILL"); run.child.kill("SIGKILL"); }
  expect(await cleared()).toBe(2);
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
/** `bounded` alone, run by sh in its own process group; `$1` is a fresh folder. */
async function bounded(body: string, step: string, input = "") {
  const source = execFileSync("sed", ["-n", "/^bounded() {/,/^}/p", join(import.meta.dirname, "slots-run.sh")], { encoding: "utf8" });
  const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-bounded-"))); dirs.push(dir);
  const r = await runSh(["-c", `echo $$ > "$1/pgid"; now() { date +%s; }; interval=${step}\n${source}\n${body}`, "sh", dir], { input, timeout: 30000 });
  return { ...r, pgid: Number(await readFile(join(dir, "pgid"), "utf8")) };
}
it("returns when the command ends, not at the next step of its watchdog, and leaves no process", async () => {
  // Many commands that end at once, some before the watchdog has set its trap: the shell must not report a signalled job on stderr.
  const r = await bounded(`i=0; while [ $i -lt 20 ]; do bounded $(( $(date +%s) + 60 )) true || exit 9; i=$((i + 1)); done\n` +
    `bounded $(( $(date +%s) + 60 )) sleep 0.2; echo "rc=$?"`, "20");
  expect(r.stdout).toBe("rc=0\n"); // one full step would pass the 30 s limit of this fixture
  expect(r.stderr).toBe("");
  expect(await esrch(-r.pgid)).toBe("ESRCH");
}, 40000);
it("keeps the command's status, stdin and both output streams, and stops a command that ignores TERM", async () => {
  const r = await bounded(`bounded $(( $(date +%s) + 30 )) sh -c 'cat; echo to-stderr >&2; exit 7'; echo "rc=$?"\n` +
    `bounded $(( $(date +%s) + 2 )) sh -c 'trap "" TERM; exec sleep 20'; echo "stubborn=$?"`, "0.05", "from-stdin\n");
  expect(r.stdout).toBe("from-stdin\nrc=7\nstubborn=124\n");
  expect(r.stderr).toBe("to-stderr\n");
  expect(await esrch(-r.pgid)).toBe("ESRCH");
}, 40000);
it("waits on through a signal the wrapper only notes, and keeps the deadline", async () => {
  const r = await bounded(`trap 'signalled=1' TERM\n` +
    `( sleep 0.3; kill -TERM $$ ) & bounded $(( $(date +%s) + 30 )) sh -c 'sleep 1; exit 5'; echo "rc=$?"\n` +
    `( sleep 0.3; kill -TERM $$ ) & bounded $(( $(date +%s) + 2 )) sleep 20; echo "slow=$?"\n` +
    `( trap '' TERM; bounded $(( $(date +%s) + 2 )) sleep 20; echo "ignored=$?" )`, "0.05");
  expect(r.stdout).toBe("rc=5\nslow=124\nignored=124\n");
  expect(await esrch(-r.pgid)).toBe("ESRCH");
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
