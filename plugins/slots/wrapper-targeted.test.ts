import { vi, afterEach, afterAll, it, expect } from "vitest";
import { writeFile, readFile, rm, mkdir, mkdtemp, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { dirs, cleanupFixtures, removeTestHome, fixtures, psQuery, launch, groupAlive, registered, reapFixtures, esrch, runSh, boundedWait, receiptWait, world, exists, waitFor, exited, targetGrant, targetArgs, clockConfig, clockResult, clockCommand } from "./wrapper-harness.js";

// A remote-run test starts hundreds of processes: on a loaded Mac one takes 20 s and more, several times that under a busy suite. This limit only catches a hang.
vi.setConfig({ testTimeout: 90000 });
afterEach(cleanupFixtures);
afterAll(removeTestHome);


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
  const code = { compression: "archive-failed", archive: "archive-failed", "setup marker": "git-status" }[failure as string];
  const error = code ? ` --setup-error ${code}` : "";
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
  const saved = { ...psQuery };
  if (mode === "no ps") psQuery.bin = join(w.dir, "missing-ps");
  if (mode === "hung ps") { await writeFile(fake, "#!/bin/sh\nexec sleep 120\n"); await chmod(fake, 0o755); psQuery.bin = fake; psQuery.timeoutMs = 300; }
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
  } finally { Object.assign(psQuery, saved); }
});
