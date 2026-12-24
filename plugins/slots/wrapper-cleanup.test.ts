import { vi, afterEach, afterAll, it, expect, describe } from "vitest";
import { readdir, readFile, mkdir, writeFile, symlink, stat, mkdtemp, chmod, rm, lutimes, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { createOrphanManager, ProbeLock } from "./orphan-manager.js";
import { realDeps, snapshot } from "./orphans-host.js";
import { dirs, cleanupFixtures, removeTestHome, launch, registered, reap, within, runSh, boundedWait, run, dashPath, vanished, SUPERVISOR, world, exists, returnFiles, waitFor, exited, embeddedScript, DAY, agedBy, OLD, OLD2, OWN, DF_SHIM, plHelper, shim, K3, K4, K5, K6 } from "./wrapper-harness.js";

// A remote-run test starts hundreds of processes: on a loaded Mac one takes 20 s and more, several times that under a busy suite. This limit only catches a hang.
vi.setConfig({ testTimeout: 90000 });
afterEach(cleanupFixtures);
afterAll(removeTestHome);

/** The return state files of remote runs on this machine, by run id. */
const returnStates = async (w: { local: string }) => {
  const root = join(w.local, ".bb-slots", "return-state");
  return Object.fromEntries(await Promise.all((await readdir(root).catch(() => [] as string[])).map(async f => [f, await readFile(join(root, f), "utf8")] as const)));
};
const unreturned = async (w: { home: string }) => (await readdir(join(w.home, ".bb-slots", "work"))).filter(f => f.includes(".unreturned."));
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
it("says folder-left, not complete, when the result folder could not be removed", async () => {
  const w = await world();
  const r = await w.sh("mkdir -p out; echo remote > out/x.txt", { REMOVE_RESULT_FAIL: "1" });
  expect(r.status, r.stderr).toBe(0); expect(r.stderr).toContain("could not be removed and expire there");
  expect(Object.values(await returnStates(w))).toEqual([expect.stringMatching(/\nresult=folder-left\n$/)]);
  expect(await w.read("out/x.txt")).toBe("remote\n"); expect(await unreturned(w)).toEqual([]);
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(true);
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
  ["has returned it and left the result folder", "pid=1\nresult=folder-left\n", /use=use-7 \(run term_abcdefghij\) has since come back, nothing is lost/],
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
  it("keeps a remote command locked after its supervisor is killed", async () => {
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
    const start = script.indexOf("cmdpid= cancel_sig= post_command= post_cleanup= packpid="), end = script.indexOf('wait "$cmdpid"; rc=$?', start);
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
    const start = script.indexOf("cmdpid= cancel_sig= post_command= post_cleanup= packpid="), end = script.indexOf('wait "$cmdpid"; rc=$?', start);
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
    const start = script.indexOf("cmdpid= cancel_sig= post_command= post_cleanup= packpid="), end = script.indexOf('wait "$cmdpid"; rc=$?', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const fake = join(home, "perl"), hook = join(home, "hook"), reached = join(home, "reached"), unreturned = join(home, "unreturned");
    await writeFile(unreturned, "attempt=term_aaaaaaaaaa\n"); await mkdir(join(home, ".bb-slots/tmp"), { recursive: true });
    await writeFile(fake, '#!/bin/sh\ncase "$3" in tmpcreate) : > "$4/$5.flock" ;; tmprm) rm -rf "$4/$5"; rm -f "$4/$5.flock" ;; exec) shift 3; exec "$@" ;; esac\n', { mode: 0o755 });
    await writeFile(hook, '#!/bin/sh\nkill -TERM "$PPID"\n', { mode: 0o755 });
    const launch = 'tmp_launch "$@" </dev/null &';
    const block = script.slice(start, end).replace(launch, '"$HOOK"; : > "$REACHED"; ' + launch);
    expect(block).not.toBe(script.slice(start, end));
    const shell = `expired() { return 1; }; mark="$UNRETURNED"; perl="$FAKE"; pl=x; attempt=term_aaaaaaaaaa; nosweep=1; reg=; set -- sh -c 'exit 0';\n${block}\nwait "$cmdpid" 2>/dev/null || :\n`;
    const r = spawnSync("sh", ["-c", shell], { env: { ...process.env, HOME: home, FAKE: fake, HOOK: hook, REACHED: reached, UNRETURNED: unreturned }, encoding: "utf8", timeout: 5000 });
    expect(r.status, r.stderr + r.stdout).toBe(130); expect(await exists(reached)).toBe(false); expect(await exists(unreturned)).toBe(false);
  });
  it("forwards cancellation arriving after launch and before pid assignment", async () => {
    const home = await mkdtemp(join(tmpdir(), "slots-home-")); dirs.push(home);
    const script = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
    const start = script.indexOf("cmdpid= cancel_sig= post_command= post_cleanup= packpid="), end = script.indexOf('wait "$cmdpid"; rc=$?', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const fake = join(home, "perl"), hook = join(home, "hook"), started = join(home, "started"), retry = join(home, "retry"), unreturned = join(home, "unreturned");
    await writeFile(unreturned, "attempt=term_aaaaaaaaaa\n"); await mkdir(join(home, ".bb-slots/tmp"), { recursive: true });
    await writeFile(fake, '#!/bin/sh\ncase "$3" in tmpcreate) : > "$4/$5.flock" ;; tmprm) rm -rf "$4/$5"; rm -f "$4/$5.flock" ;; exec) shift 3; exec "$@" ;; esac\n', { mode: 0o755 });
    await writeFile(hook, `#!/bin/sh\n${boundedWait("$STARTED", { predicate: "-e", maxMs: 5000 })}\nkill -TERM "$PPID"\n`, { mode: 0o755 });
    const launchLine = 'tmp_launch "$@" </dev/null &';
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

// --- A canceled remote run leaves no process behind, and one that survives keeps the mirror locked and is reported ---
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lockFree = (file: string) => spawnSync("perl", ["-e", 'use Fcntl ":flock"; open my $f, ">>", $ARGV[0] or die; exit(flock($f, LOCK_EX|LOCK_NB) ? 0 : 1)', file]).status === 0;
const size = async (p: string) => (await stat(p).catch(() => undefined))?.size ?? 0;
const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await check());) { if (Date.now() > end) throw new Error("timeout waiting for " + what); await sleep(20); }
};
/** A remote command with a background writer that ignores the signals and, under a node child, a writer in a group of its own with no inherited descriptors. */
async function writers(w: Awaited<ReturnType<typeof world>>, ownSession = false) {
  const writer = `process.on("SIGHUP",()=>{});process.on("SIGINT",()=>{});process.on("SIGTERM",()=>{});setInterval(()=>require("fs").appendFileSync(process.env.HOME+"/sep","."),50)`;
  await writeFile(join(w.home, "spawner.cjs"), `const c=require("child_process").spawn(process.execPath,["-e",${JSON.stringify(writer)}],{detached:true,stdio:"ignore"});require("fs").writeFileSync(process.env.HOME+"/pid.sep",String(c.pid));setInterval(()=>{},1000);`);
  const script = `echo $$ > "$HOME/pid.sh"; echo $PPID > "$HOME/pid.parent"; (trap "" HUP INT TERM; while :; do echo . >> "$HOME/bg"; sleep 0.05; done) & echo $! > "$HOME/pid.bg"; node "$HOME/spawner.cjs" & echo $! > "$HOME/pid.node"; wait`;
  // ownSession: the foreground command itself leaves the supervisor's group, as one that calls setsid() does.
  await writeFile(join(w.home, "command.sh"), script);
  const command = ownSession ? `exec perl -MPOSIX -e 'POSIX::setsid() > 0 or die; exec @ARGV' sh "$HOME/command.sh"` : script;
  const pids = async () => {
    await until("the writers", async () => (await size(join(w.home, "bg"))) > 0 && (await size(join(w.home, "sep"))) > 0 && (await size(join(w.home, "pid.node"))) > 0);
    const read = async (name: string) => Number((await readFile(join(w.home, `pid.${name}`), "utf8")).trim());
    return { sh: await read("sh"), parent: await read("parent"), bg: await read("bg"), node: await read("node"), sep: await read("sep") };
  };
  const runner = async () => {
    const name = (await readdir(w.dir)).find(f => f.startsWith("log.term.") && !f.endsWith(".tmp"))!;
    return Number(await readFile(join(w.dir, name), "utf8"));
  };
  return { command, pids, runner };
}
const killAll = (pids: Record<string, number> | undefined) => { for (const pid of Object.values(pids ?? {})) if (pid > 1) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } };

it.each([["in the supervisor's group", false], ["that calls setsid()", true]])("canceling a remote run of a command %s ends its background and detached processes, past the kill of the runner's group, and nothing else", async (_name, ownSession) => {
  const w = await world(), { command, pids, runner } = await writers(w, ownSession);
  const unrelated = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  let run: Awaited<ReturnType<typeof pids>> | undefined;
  try {
    const c = w.start(command, { TERMINAL_CLOSE: "1", SLOTS_RUN_TEST_GRACE: "6" });
    run = await pids(); const root = await runner();
    const group = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(run.sh)], { encoding: "utf8" }).stdout.trim());
    expect(group).toBe(ownSession ? run.sh : run.parent);
    process.kill(-c.pid!, "SIGTERM");
    expect(await exited(c)).toBe(130);
    // The terminal is closed: the runner is gone, the writers that ignore the signals are not yet, and the mirror is still held.
    await until("the runner", () => !alive(root), 5000);
    expect([alive(run.parent), alive(run.bg), alive(run.sep), lockFree(`${w.mirror}.flock`)]).toEqual([true, true, true, false]);
    for (const [name, pid] of Object.entries(run)) await until(`${name} to end`, () => !alive(pid));
    const before = [await size(join(w.home, "bg")), await size(join(w.home, "sep"))];
    await sleep(300);
    expect([await size(join(w.home, "bg")), await size(join(w.home, "sep"))]).toEqual(before);
    expect(lockFree(`${w.mirror}.flock`)).toBe(true);
    expect(alive(unrelated.pid!)).toBe(true);
  } finally { killAll(run); unrelated.kill("SIGKILL"); }
}, 90000);

it("a cancel while the process table cannot be read signals nothing and keeps the mirror, and ends the run once it can be read", async () => {
  const w = await world(), { command, pids, runner } = await writers(w), blind = join(w.home, "no-ps");
  await shim(w, "ps", '[ ! -e "$HOME/no-ps" ] || exit 1');
  let run: Awaited<ReturnType<typeof pids>> | undefined;
  try {
    const c = w.start(command, { TERMINAL_CLOSE: "1", SLOTS_RUN_TEST_GRACE: "1" });
    run = await pids(); const root = await runner();
    await writeFile(blind, "");
    process.kill(-c.pid!, "SIGTERM");
    expect(await exited(c)).toBe(130);
    await until("the runner", () => !alive(root), 5000);
    await sleep(2000); // past the grace
    expect([alive(run.parent), alive(run.sh), alive(run.node), alive(run.sep), lockFree(`${w.mirror}.flock`)]).toEqual([true, true, true, true, false]);
    await rm(blind);
    for (const [name, pid] of Object.entries(run)) await until(`${name} to end`, () => !alive(pid));
    expect(lockFree(`${w.mirror}.flock`)).toBe(true);
  } finally { killAll(run); }
}, 90000);

it("a cancel during packaging ends the writer once the process table can be read, though it never could before", async () => {
  const w = await world(), ready = join(w.home, "pack-ready"), blind = join(w.home, "no-ps"), pidfile = join(w.home, "writer-pid");
  await shim(w, "ps", '[ ! -e "$HOME/no-ps" ] || exit 1');
  await writeFile(blind, "");
  const writer = 'process.on("SIGHUP",()=>{});process.on("SIGTERM",()=>{});require("fs").writeFileSync(process.env.HOME+"/writer-ready","");setInterval(()=>{},1000)';
  const command = `node -e '${writer}' >/dev/null 2>&1 & echo $! > "$HOME/writer-pid"; ${boundedWait("$HOME/writer-ready", { predicate: "-e" })}`;
  let pid = 0;
  try {
    const c = w.start(command, { TERMINAL_CLOSE: "1", SLOTS_RUN_TEST_GRACE: "1", SLOTS_RUN_TEST_PACK_READY: ready, SLOTS_RUN_TEST_PACK_RELEASE: join(w.home, "pack-release") });
    await until("packaging after foreground exit", () => exists(ready));
    pid = Number(await readFile(pidfile, "utf8"));
    process.kill(-c.pid!, "SIGTERM");
    expect(await exited(c)).toBe(130);
    await sleep(3000); // past the grace
    expect([alive(pid), lockFree(`${w.mirror}.flock`)]).toEqual([true, false]);
    await rm(blind);
    await until("writer exit", () => !alive(pid));
    await until("mirror unlocked", () => lockFree(`${w.mirror}.flock`));
  } finally { if (pid && alive(pid)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
}, 90000);

it("a process that survives the cancel is reported, not clean, and keeps the next run of the same mirror waiting", async () => {
  const w = await world(), other = await world(), { command, pids, runner } = await writers(w);
  await shim(w, "ps", 'if [ -e "$HOME/partial-ps" ] && [ "$1" = "-U" ]; then /bin/ps -p "$PPID" -o pid=,ppid=,pgid=,sess=,stat=,lstart=; exit 1; fi');
  let skew = 0;
  const now = () => Date.now() + skew;
  const state = { leases: [{ id: "lease-2", hostId: "host_example", grantedAt: now(), estMs: 600_000, uses: [{ id: "use-1", threadId: "thr_example", expiresAt: now() + 1_800_000 }] }] as any[], requests: [] as any[] };
  const host = { ...realDeps(), proofDir: join(w.home, ".bb-slots", "runs"), now };
  const dir = await mkdtemp(join(tmpdir(), "slots-orphans-")); dirs.push(dir);
  const manager = createOrphanManager({
    dir, probeLock: new ProbeLock(), now, monotonic: () => performance.now(), sleep: ms => sleep(ms), mode: () => "report", state: () => state as never,
    lookup: async () => ({ archivedAt: 1 }), host: { snapshot: (_id, input) => snapshot(host, input) }, cwdRoots: async () => ({}), audit: async () => {}, notify: async () => {}, publish: () => {}, warn: () => {},
  });
  await manager.load();
  const { regId } = await manager.register("thr_example", "use-1");
  let run: Awaited<ReturnType<typeof pids>> | undefined;
  try {
    const c = w.start(command, { TERMINAL_CLOSE: "1", REGISTER_REPLY: `${regId} host_example`, SLOTS_RUN_TEST_GRACE: "1", SLOTS_RUN_TEST_SPARE: join(w.home, "pid.sep") });
    run = await pids(); const root = await runner();
    process.kill(-c.pid!, "SIGTERM");
    expect(await exited(c)).toBe(130);
    state.leases = []; await manager.sync();
    for (const name of ["sh", "bg", "node"] as const) await until(`${name} to end`, () => !alive(run![name]));
    expect([alive(root), alive(run.sep), alive(run.parent)]).toEqual([false, true, true]);
    const proof = join(w.home, ".bb-slots", "runs", `${regId}.json`);
    await until("detached survivor proof", async () => (await readFile(proof, "utf8")).includes(`"pid":${run!.sep}`));
    const recorded = await readFile(proof, "utf8");
    await writeFile(join(w.home, "partial-ps"), "");
    await sleep(2200);
    expect(await readFile(proof, "utf8")).toBe(recorded);
    expect([alive(run.sep), lockFree(`${w.mirror}.flock`)]).toEqual([true, false]);
    await rm(join(w.home, "partial-ps"));

    skew = 120_000; await manager.runDue();
    expect(manager.find(regId!)).toMatchObject({ useId: "use-1", lastVerdict: "would-stop" });
    const started = spawnSync("ps", ["-o", "lstart=", "-p", String(run.sep)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).stdout.trim().replace(/\s+/g, " ");
    expect(manager.find(regId!)!.groups).toEqual(expect.arrayContaining([expect.objectContaining({ pgid: run.sep, members: [{ pid: run.sep, start: started }] })]));
    const refreshed = await manager.refresh("host_example", performance.now(), async publish => publish());
    const row = refreshed.preparedReport!.candidates.find(r => r.regId === regId)!;
    expect(row).toMatchObject({ useId: "use-1", state: "present", verdict: "would-stop" });
    // The supervisor (and at times the ps it runs) and the survivor, which its dead parent no longer links to the run.
    expect(row.groupViews!.flatMap(g => g.members.map(m => m.pid))).toEqual(expect.arrayContaining([run.parent, run.sep]));

    await writeFile(join(w.repo, "edit.txt"), "changed here");
    let ended = false;
    const second = w.sh('echo second > "$HOME/second"', { LIVE_OUTPUT: "1" }).finally(() => { ended = true; });
    await until("the mirror wait", async () => (await Promise.all((await readdir(w.dir)).filter(f => f.startsWith("log.live.")).map(f => readFile(join(w.dir, f), "utf8")))).some(t => t.includes("slots-run mirror-wait ")));
    await sleep(1000);
    expect(ended).toBe(false);
    expect([await readFile(join(w.mirror, "edit.txt"), "utf8"), await exists(join(w.home, "second")), await exists(join(w.local, "second"))]).toEqual(["orig", false, false]);
    const elsewhere = await other.sh("echo other-mirror", { FAKE_HOME: w.home });
    expect(elsewhere.status, elsewhere.stderr).toBe(0); expect(elsewhere.stderr).toContain("running on");

    process.kill(run.sep, "SIGKILL");
    await until("the supervisor", () => !alive(run!.parent));
    const done = await second;
    expect(done.status, done.stderr).toBe(0);
    expect(done.stderr).toContain("waiting for the work mirror");
    expect(done.stderr).toContain("an earlier run left files only in the mirror");
    expect(await readFile(join(w.local, "second"), "utf8")).toBe("second\n");
    skew = 3_600_000; await manager.runDue();
    expect(manager.find(regId!)).toMatchObject({ phase: "clean", membersLeft: 0 });
  } finally { await rm(join(w.home, "partial-ps"), { force: true }); killAll(run); }
}, 90000);

it.each([["packaging", false], ["packaging", true], ["transition", false]])("cancel during %s stops the writer and fences the mirror (survivor=%s)", async (stage, spare) => {
  const w = await world(), other = await world();
  const ready = join(w.home, "pack-ready"), release = join(w.home, "pack-release"), pidfile = join(w.home, "writer-pid");
  let skew = 0;
  const now = () => Date.now() + skew;
  const state = { leases: [{ id: "lease-2", hostId: "host_example", grantedAt: now(), estMs: 600_000, uses: [{ id: "use-1", threadId: "thr_example", expiresAt: now() + 1_800_000 }] }] as any[], requests: [] as any[] };
  const host = { ...realDeps(), proofDir: join(w.home, ".bb-slots", "runs"), now };
  const dir = await mkdtemp(join(tmpdir(), "slots-orphans-")); dirs.push(dir);
  const manager = createOrphanManager({
    dir, probeLock: new ProbeLock(), now, monotonic: () => performance.now(), sleep: ms => sleep(ms), mode: () => "report", state: () => state as never,
    lookup: async () => ({ archivedAt: 1 }), host: { snapshot: (_id, input) => snapshot(host, input) }, cwdRoots: async () => ({}), audit: async () => {}, notify: async () => {}, publish: () => {}, warn: () => {},
  });
  await manager.load();
  const { regId } = await manager.register("thr_example", "use-1");
  const writer = 'process.on("SIGHUP",()=>{});process.on("SIGTERM",()=>{});require("fs").writeFileSync(process.env.HOME+"/writer-ready","");setInterval(()=>require("fs").appendFileSync(process.env.HOME+"/writing","."),50)';
  const command = `node -e '${writer}' >/dev/null 2>&1 & echo $! > "$HOME/writer-pid"; ${boundedWait("$HOME/writer-ready", { predicate: "-e" })}`;
  let pid = 0;
  try {
    const c = w.start(command, { TERMINAL_CLOSE: "1", REGISTER_REPLY: `${regId} host_example`, SLOTS_RUN_TEST_GRACE: "1", ...(stage === "packaging" ? { SLOTS_RUN_TEST_PACK_READY: ready, SLOTS_RUN_TEST_PACK_RELEASE: release } : { SLOTS_RUN_TEST_TRANSITION_READY: ready, SLOTS_RUN_TEST_TRANSITION_RELEASE: release }), ...(spare ? { SLOTS_RUN_TEST_SPARE: pidfile } : {}) });
    await until("packaging after foreground exit", () => exists(ready));
    pid = Number(await readFile(pidfile, "utf8"));
    expect(alive(pid)).toBe(true);
    process.kill(-c.pid!, "SIGTERM");
    expect(await exited(c)).toBe(130);
    state.leases = []; await manager.sync();
    if (spare) {
      expect(alive(pid)).toBe(true); expect(lockFree(`${w.mirror}.flock`)).toBe(false);
      skew = 120_000; await manager.runDue();
      expect(manager.find(regId!)).toMatchObject({ useId: "use-1", lastVerdict: "would-stop" });
      const refreshed = await manager.refresh("host_example", performance.now(), async publish => publish());
      const row = refreshed.preparedReport!.candidates.find(r => r.regId === regId)!;
      expect(row).toMatchObject({ state: "present", verdict: "would-stop" });
      expect(row.groupViews!.flatMap(g => g.members.map(m => m.pid))).toContain(pid);
      await writeFile(join(w.repo, "edit.txt"), "changed here");
      let ended = false;
      const next = w.sh('echo second > "$HOME/second"', { LIVE_OUTPUT: "1" }).finally(() => { ended = true; });
      await until("mirror wait", async () => (await Promise.all((await readdir(w.dir)).filter(f => f.startsWith("log.live.")).map(f => readFile(join(w.dir, f), "utf8")))).some(t => t.includes("slots-run mirror-wait ")));
      expect(ended).toBe(false);
      expect([await readFile(join(w.mirror, "edit.txt"), "utf8"), await exists(join(w.home, "second"))]).toEqual(["orig", false]);
      expect((await other.sh("true", { FAKE_HOME: w.home })).status).toBe(0);
      process.kill(pid, "SIGKILL");
      expect((await next).status).toBe(0);
      skew = 3_600_000; await manager.runDue();
      expect(manager.find(regId!)).toMatchObject({ phase: "clean", membersLeft: 0 });
    } else await until("writer exit", () => !alive(pid));
    await until("mirror unlocked", () => lockFree(`${w.mirror}.flock`));
    const before = await size(join(w.home, "writing")); await sleep(300);
    expect(await size(join(w.home, "writing"))).toBe(before);
  } finally { if (pid && alive(pid)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
}, 90000);

// --- The Go cache of Slots on the remote machine ---
/** A package without imports, so its offline build is quick and needs nothing but the Go toolchain. */
const GO_PACKAGE = { "gopkg/go.mod": "module example.test/gopkg\n\ngo 1.21\n", "gopkg/p.go": "package gopkg\n\nfunc F() {}\n" };
const artifacts = async (cache: string) => (await readdir(cache, { recursive: true }).catch(() => [] as string[])).filter(f => /^[0-9a-f]{2}\/[0-9a-f]{64}-[ad]$/.test(f));
it("a remote run builds Go into the Slots cache, a command with its own GOCACHE uses its own, and a local run keeps its inherited one", async () => {
  const go = { GOPROXY: "off", GOTOOLCHAIN: "local", GOENV: "off", GOFLAGS: "", GO_TELEMETRY_CHILD: "2" };
  for (const own of [false, true]) {
    const w = await world(GO_PACKAGE), inherited = join(w.dir, "inherited"), mine = join(w.dir, "mine"), mod = join(w.dir, "modcache");
    const slots = join(w.home, ".bb-slots", "work", ".gocache");
    const r = await w.sh(`cd gopkg && ${own ? 'GOCACHE="$MINE" ' : ""}go build . && go env GOMODCACHE`, { ...go, GOCACHE: inherited, GOMODCACHE: mod, MINE: mine });
    expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain(`${mod}\n`);
    expect((await artifacts(own ? mine : slots)).length, `own=${own}`).toBeGreaterThan(0);
    expect(await artifacts(own ? slots : mine)).toEqual([]); expect(await exists(inherited)).toBe(false);
  }
  const local = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', 'printf %s "$GOCACHE"', "", [], { GOCACHE: "/nonexistent/inherited" });
  expect(local.result.stdout).toBe("/nonexistent/inherited");
}, 120000);
it("keeps the Slots Go cache with enough space, with no minimum, when it holds another mount, and while a background child of a run lives", async () => {
  const h = await plHelper(), home = join(h.root, "home"), work = join(home, ".bb-slots", "work"), cache = join(work, ".gocache"), stop = join(h.root, "stop");
  await mkdir(join(cache, "mnt"), { recursive: true });
  const low = { DF_MODE: "fixed", DF_KB: "1000", DF_WORK: work };
  const reclaim = (env: Record<string, string> = low, min = String(20 * GB)) => h.perlEnv(env, "reap", work, "", "1", min, "reclaim", "cache");
  expect(reclaim({ ...ROOMY, DF_WORK: work }).stdout).toBe("nothing 0 0\n"); expect(await exists(cache)).toBe(true);
  expect(reclaim(low, "0").stdout).toBe("nothing 0 0\n"); expect(await exists(cache)).toBe(true);
  expect(reclaim({ ...low, SLOTS_RUN_TEST_FOREIGN_DEV: "mnt" }).stdout).toBe("nothing 0 0\n"); expect(await exists(cache)).toBe(true);
  try {
    const exec = h.perlEnv({ HOME: home }, "exec", "sh", "-c", `[ "$GOCACHE" = "${cache}" ] || exit 9; { ${boundedWait(stop, { predicate: "-e" })}; } >/dev/null 2>&1 &`);
    expect(exec.status, exec.stderr).toBe(0); // the supervisor is gone, the child still holds the lock
    expect(reclaim().stdout).toBe("nothing 0 0\n"); expect(await exists(cache)).toBe(true);
  } finally { await writeFile(stop, ""); }
  for (let i = 0; i < 500 && await exists(cache); i++) { reclaim(); await sleep(20); }
  expect(await exists(cache)).toBe(false);
});
it("the sweep of a starting run takes no mirror for space while the Go cache exists, and --reclaim-disk never clears it", async () => {
  const h = await plHelper(), home = join(h.root, "home"), work = join(home, ".bb-slots", "work"), cache = join(work, ".gocache"), mirror = join(work, OLD);
  await mkdir(cache, { recursive: true }); await mkdir(mirror);
  const low = { DF_MODE: "fixed", DF_KB: "1000", DF_WORK: work };
  const sweep = () => expect(h.perlEnv(low, "reap", work, OWN, "1", String(20 * GB)).status).toBe(0);
  sweep(); expect(await exists(cache)).toBe(true); expect(await exists(mirror)).toBe(true);
  const manual = spawnSync("sh", [join(import.meta.dirname, "slots-run.sh"), "--reclaim-disk", String(20 * GB)], { encoding: "utf8", env: { HOME: home, PATH: `${h.shim}:/usr/bin:/bin`, ...low } });
  expect(manual.stdout).toBe("reclaim ok 1 0\n"); expect(await exists(cache)).toBe(true); expect(await exists(mirror)).toBe(false);
  // without the cache the sweep takes mirrors for space as before
  await rm(cache, { recursive: true }); await mkdir(mirror); sweep(); expect(await exists(mirror)).toBe(false);
});
