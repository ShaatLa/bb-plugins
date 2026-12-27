import { vi, afterEach, afterAll, it, expect } from "vitest";
import { readFile, realpath, mkdtemp, mkdir, writeFile, chmod, utimes, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { dirs, cleanupFixtures, removeTestHome, launch, runSh, run, world, waitFor, exited, targetGrant, targetArgs, clockConfig, clockResult, clockCommand, MID, TOKEN, exitWith, resyncConfig, doneLines, shim, lines } from "./wrapper-harness.js";

// A remote-run test starts hundreds of processes: on a loaded Mac one takes 20 s and more, several times that under a busy suite. This limit only catches a hang.
vi.setConfig({ testTimeout: 90000 });
afterEach(cleanupFixtures);
afterAll(removeTestHome);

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
  const error = ({ "a lock that never frees": "mirror-locked", "unpacking": "unpack-failed", "installing dependencies": "dependency-install", "verifying Git": "git-head" } as Record<string, string>)[_label];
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
