import { vi, afterEach, afterAll, it, expect, describe } from "vitest";
import { readdir, readFile, symlink, writeFile, mkdir, rm, chmod, mkdtemp, stat, realpath } from "node:fs/promises";
import { realpathSync, closeSync, openSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { dirs, cleanupFixtures, removeTestHome, launch, runSh, boundedWait, run, world, exists, waitFor, exited, targetGrant, targetArgs, clockConfig, clockResult, tarOf, doneLines, INPUT_ON, inputWorld, tree, embeddedScript, lines } from "./wrapper-harness.js";

// A remote-run test starts hundreds of processes: on a loaded Mac one takes 20 s and more, several times that under a busy suite. This limit only catches a hang.
vi.setConfig({ testTimeout: 90000 });
afterEach(cleanupFixtures);
afterAll(removeTestHome);

/** A temporary folder outside any hidden one. A Slots run puts TMPDIR under ~/.bb-slots, and the operator folder rule refuses everything below a hidden name. */
const visibleTmp = () => realpathSync(tmpdir()).split("/").some(part => part.startsWith(".")) ? "/tmp" : tmpdir();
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
  const w = await inputWorld(INPUT_ON, visibleTmp());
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
  const w = await inputWorld(INPUT_ON, visibleTmp());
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
const terminalShapes = async (w: Awaited<ReturnType<typeof world>>) => (await readFile(join(w.dir, "log.shape"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => { const [count, longest] = line.split(" ").map(Number); return { count, longest }; });
const terminalArgs = (w: Awaited<ReturnType<typeof world>>, script: string, ...rest: string[]) =>
  [join(import.meta.dirname, "slots-run.sh"), "--anywhere", "--est", "1m", "--job", "t", "--", "sh", "-c", script, "sh", ...rest];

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
