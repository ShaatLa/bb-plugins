import { vi, afterEach, afterAll, it, expect } from "vitest";
import { stat, mkdtemp, writeFile, chmod, readFile, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { parseStart } from "./orphans.js";
import { dirs, cleanupFixtures, removeTestHome, TRACK_COMMAND, NONCE_ARG, launch, registered, reap, esrch, within, runSh, waitLog, run, REG_ID, registering, dashPath, vanished, SUPERVISOR, remoteWorld, waitFor, exited, fakeExe } from "./wrapper-harness.js";

// A remote-run test starts hundreds of processes: on a loaded Mac one takes 20 s and more, several times that under a busy suite. This limit only catches a hang.
vi.setConfig({ testTimeout: 90000 });
afterEach(cleanupFixtures);
afterAll(removeTestHome);

it("passes stdin and command status and cleans up once", async () => {
  const { result, log } = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; esac', 'cat; exit 7', 'hello\n');
  expect(result.status).toBe(7); expect(result.stdout).toBe('hello\n');
  expect(result.stderr).toBe('slots-run: grant use use-1 lease lease-2 host host_local\n'); expect(log.match(/slots done use-1/g)).toHaveLength(1);
});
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
it.each([0, 7, 127])("preserves a running command's exit %i after SIGTERM and host binding", async (status) => {
  const dir = await mkdtemp(join(tmpdir(), "slots-signal-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log"), ready = join(dir, "ready");
  await writeFile(join(dir, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(dir, "ps"), 0o755);
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) exit 0 ;; esac ;; esac\n`); await chmod(bb, 0o755);
  const child = launch(["./slots-run.sh", "--est", "1m", "--job", "test", "--", "sh", "-c", `trap "exit ${status}" TERM; : > "$READY"; while :; do sleep 0.1; done`], { cwd: import.meta.dirname, stdio: "ignore", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir, LOG: log, READY: ready, SLOTS_RUN_TEST_STEP: "0.01" } });
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  try { await waitFor(ready); process.kill(child.pid!, "SIGTERM"); expect(await within(exited, 10000)).toBe(status); }
  finally { await reap([child]); }
});
it("keeps the exit status of a command when a signal comes right after the wait for it returned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-signal-")); dirs.push(dir);
  const bb = join(dir, "bb"), copy = join(dir, "slots-run.sh"), signalled = join(dir, "signalled");
  await writeFile(bb, `#!/bin/sh\n${registering(`${REG_ID} host_local`)}\n`); await chmod(bb, 0o755);
  const source = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
  const waited = /signalled=; wait "\$gpid"; \w+=\$\?/;
  expect(source).toMatch(waited);
  await writeFile(copy, source.replace(waited, found => `${found}; [ -e "$SIGNALLED" ] || { : > "$SIGNALLED"; kill -TERM $$; }`));
  const result = await runSh([copy, "--est", "1m", "--job", "test", "--", "sh", "-c", "exit 7"], {
    cwd: import.meta.dirname, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir, SIGNALLED: signalled, SLOTS_RUN_TEST_STEP: "0.01" }, timeout: 30000,
  });
  expect(await readFile(signalled, "utf8")).toBe(""); // the signal was sent
  expect(result.status, result.stderr).toBe(7);
});
// pkill returns late: the helper is past its killed bind call before the wrapper goes on, and the command still must not start.
// In the second case the supervisor has ended by then too, so the shell has reaped it before the wrapper asks for its status again.
it.each([
  ["", ""],
  [", with the supervisor gone before the wrapper asks again", `kill -TERM $(sed -n 's/.* --pid \\([0-9]*\\) .*/\\1/p' "$LOG")\n`],
])("stops the helper and bind call when interrupted during the handshake%s", async (_case, endSupervisor) => {
  const dir = await mkdtemp(join(tmpdir(), "slots-signal-")); dirs.push(dir);
  const bb = join(dir, "bb"), log = join(dir, "log"), pidfile = join(dir, "bindpid");
  await writeFile(join(dir, "ps"), "#!/bin/sh\nexit 1\n"); await chmod(join(dir, "ps"), 0o755);
  await writeFile(bb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$LOG"\ncase "$2" in acquire) echo "use use-1 lease lease-2 renew 30 local-host host_local" ;; run) case "$3" in register) echo "${REG_ID} host_local" ;; bind) echo $$ > "$BINDPID"; exec sleep 30 ;; esac ;; esac\n`); await chmod(bb, 0o755);
  await writeFile(join(dir, "pkill"), `#!/bin/sh\nPATH=\${PATH#*:} pkill "$@"\n${endSupervisor}sleep 0.5\n`); await chmod(join(dir, "pkill"), 0o755);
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
it("registers a remote run for its lease's machine and starts the command under a supervisor that leads its own group, with a proof on that machine", async () => {
  const w = await remoteWorld(`echo "${REG_ID} host_example"`);
  const result = await w.run('echo $$ $PPID; ps -o pgid= -p $$; exit 7');
  const [pid, supervisor, pgid] = result.stdout.trim().split(/\s+/);
  expect(result.status).toBe(7); expect(pgid).toBe(supervisor); expect(pgid).not.toBe(pid);
  const log = await w.log();
  expect(log).toContain("slots run register --use use-1 --host host_example"); expect(log).not.toContain("slots run bind"); expect(log).toMatch(/slots acquire .*--place auto/);
  expect(result.stderr).toContain("running on");
  const proof = JSON.parse(await readFile(join(w.home, ".bb-slots", "runs", `${REG_ID}.json`), "utf8"));
  expect(proof).toMatchObject({ regId: REG_ID, uid: process.getuid!(), leaderPid: Number(supervisor), pgid: Number(supervisor) });
  expect(proof.launcherPid).toBeGreaterThan(1); expect(proof.launcherPid).not.toBe(Number(supervisor));
  expect(JSON.stringify(proof)).not.toMatch(/argv|cwd|env/);
});
it.each([
  ["an unsupported Slots (no such command)", "exit 64"], ["a refused registration", 'echo "none host-mismatch"'], ["an unavailable Slots", "exit 1"], ["garbage output", 'echo "reg-short x"'], ["an empty answer", ":"],
])("remote registration failing with %s falls through to the normal remote run without a proof", async (_name, register) => {
  const w = await remoteWorld(register);
  const result = await w.run("echo $PPID; ps -o pgid= -p $$; exit 7");
  const [supervisor, pgid] = result.stdout.trim().split(/\s+/);
  expect(result.status).toBe(7); expect(pgid).toBe(supervisor); // the supervisor's own group, registered or not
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
  await fakeExe(join(w.home, "..", "bin", "bb"), `#!/bin/sh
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
it.each([143, 1])("retries the identity check after ps is interrupted by a signal (exit %i)", async status => {
  const dir = await mkdtemp(join(tmpdir(), "slots-ps-interrupted-")); dirs.push(dir);
  const seen = join(dir, "seen"), interrupted = join(dir, "interrupted");
  await fakeExe(join(dir, "ps"), `#!/bin/sh\ncase "$*" in "-o lstart= -p "*) if [ -e "$SEEN" ] && [ ! -e "$INTERRUPTED" ]; then : > "$INTERRUPTED"; exit ${status}; fi; : > "$SEEN" ;; esac\nexec /bin/ps "$@"\n`);
  const r = await run('case $2 in acquire) echo "use use-1 lease lease-2 renew 1 local-host host_local" ;; esac', waitLog(1), "", [], { PATH: `${dir}:${process.env.PATH}`, SEEN: seen, INTERRUPTED: interrupted });
  expect(r.result.status).toBe(0); expect(await readFile(interrupted, "utf8")).toBe("");
  expect(r.log).toContain("slots heartbeat"); expect(r.log.match(/slots done/g)).toHaveLength(1);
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
  expect(result.status, result.stderr).toBe(expected);
  expect(result.stdout + result.stderr).toContain(output);
  expect(result.stdout).not.toContain('Terminal term_');
  expect(log.match(/terminal run [^\n]*--timeout 12h/g)).toHaveLength(1);
  expect(log).not.toContain('--place local');
});
