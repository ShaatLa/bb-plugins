import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cleanupFixtures, dirs, exists, fakeExe, REG_ID, remoteWorld, removeTestHome, runSh, SUPERVISOR, targetArgs, waitFor, world } from "./wrapper-harness.js";

afterEach(cleanupFixtures);
afterAll(removeTestHome);

const goInstalled = spawnSync("go", ["version"]).status === 0;
// Go tests may be skipped on a developer machine without Go, never in CI.
const withGo = describe.skipIf(!goInstalled && !process.env.CI);
const LOCAL = "use use-1 lease lease-2 renew 30 local-host host_local";
const temp = async (prefix = "slots-go-") => { const dir = await mkdtemp(join(tmpdir(), prefix)); dirs.push(dir); return dir; };

/** A folder for the fake `bb` (and more tools), and a slots-run run with it: the same PATH for every run of one bin. */
async function bin(card: string | null = "EXA-12", reply = "none off") {
  const dir = await temp(), tools = join(dir, "bin");
  await mkdir(tools);
  await fakeExe(join(tools, "bb"), `#!/bin/sh\ncase $2 in acquire) echo "${LOCAL}${card === null ? "" : ` card ${card}`}" ;; run) echo "${reply}" ;; esac`);
  const env = (extra: NodeJS.ProcessEnv = {}) => ({ ...process.env, SLOTS_RUN_TEST_STEP: "0.01", ...extra, PATH: `${tools}:${extra.PATH ?? process.env.PATH}` });
  const run = (command: string[], extra: NodeJS.ProcessEnv = {}, cwd = dir) => runSh(
    [join(import.meta.dirname, "slots-run.sh"), "--est", "1m", "--job", "test", "--", ...command], { cwd, env: env(extra), timeout: 60000 });
  return { dir, tools, env, run };
}

const GO_TEST = `package persistence

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestName(t *testing.T) {
	_ = os.Getenv("PATH")
	_ = os.Getenv("_")
	_, _ = exec.LookPath("go")
	out, err := exec.Command("ps", "-o", "ucomm=", "-p", fmt.Sprint(os.Getpid())).Output()
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("NAME=%s\\nARG0=%s\\n", strings.TrimSpace(string(out)), os.Args[0])
}

// Starts itself again through os.Args[0], as many Go tests do.
func TestAgain(t *testing.T) {
	if os.Getenv("PROBE_CHILD") != "" {
		fmt.Println("CHILD=ran")
		return
	}
	if _, err := os.Stat(os.Args[0]); err != nil {
		t.Fatal(err)
	}
	child := exec.Command(os.Args[0], "-test.run=^TestAgain$")
	child.Env = append(os.Environ(), "PROBE_CHILD=1")
	out, err := child.CombinedOutput()
	if err != nil {
		t.Fatal(err, string(out))
	}
	fmt.Print(string(out))
}
`;
let goCache: string | undefined;
/** A module with one test package, and the environment that keeps Go away from the developer's settings and the network. */
async function goModule(source = GO_TEST) {
  const dir = await temp("slots-gomod-");
  await mkdir(join(dir, "persistence"));
  await writeFile(join(dir, "go.mod"), "module example/probe\n\ngo 1.22\n");
  await writeFile(join(dir, "persistence", "persistence_test.go"), source);
  goCache ??= await mkdtemp(join(tmpdir(), "slots-gocache-"));
  const env = { GOTOOLCHAIN: "local", GOPROXY: "off", GOFLAGS: "", GOENV: join(dir, "goenv"), GOCACHE: goCache, GOPATH: join(dir, "gopath") };
  return { dir, env };
}
afterAll(async () => { if (goCache) await rm(goCache, { recursive: true, force: true }); });

// The first build fills an empty Go cache with the standard library, which takes far longer than the default 5 s on a CI runner.
withGo("a Go test run through slots-run with the real go", { timeout: 60_000 }, () => {
  it.each([["plain", "none off"], ["registered", `${REG_ID} host_local`]])("runs the test binary under the card and package (%s local path)", async (_path, reply) => {
    const { run } = await bin("EXA-12", reply), m = await goModule();
    const result = await run(["sh", "-c", "go test -v -count=1 ./persistence"], m.env, m.dir);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    // ps shows 15 characters on Linux and 16 on macOS.
    expect(/NAME=(.*)/.exec(result.stdout)?.[1]?.slice(0, 15)).toBe("EXA-12_persistence.test".slice(0, 15));
    // argv[0] is the named link: a .test path without a space. TestAgain checks that it exists and starts it again.
    expect(/ARG0=(.*)/.exec(result.stdout)?.[1]).toMatch(/^\S+\/EXA-12_persistence\.test$/);
    expect(result.stdout).toContain("CHILD=ran");
  });

  it("names a go test given to slots-run directly", async () => {
    const { run } = await bin(), m = await goModule();
    const result = await run(["go", "test", "-v", "-count=1", "./persistence"], m.env, m.dir);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("NAME=EXA-12_persist");
  });

  it.each([["from the module", ["go", "test", "./persistence"], false], ["from a bash script", ["bash", "-c", "go test ./persistence"], false], ["with -C", ["go", "-C", "MODULE", "test", "./persistence"], true]])(
    "keeps the result cache across runs %s", async (_name, command, outside) => {
      const { run, dir } = await bin(), m = await goModule();
      const argv = command.map(word => word === "MODULE" ? m.dir : word);
      const first = await run(argv, m.env, outside ? dir : m.dir);
      expect(first.status, first.stdout + first.stderr).toBe(0);
      expect(first.stdout).not.toContain("(cached)");
      const second = await run(argv, m.env, outside ? dir : m.dir);
      expect(second.stdout, second.stderr).toContain("(cached)");
    });

  it.each([["before", ["-C", "MODULE", "test"]], ["after", ["test", "-C", "MODULE"]]])(
    "asks go env in the directory of -C %s the subcommand", async (_name, words) => {
      const { run, dir } = await bin(), m = await goModule();
      // Here go would have to download a toolchain that does not exist; in the module of -C it needs none.
      await writeFile(join(dir, "go.mod"), "module example/outer\n\ngo 1.999\n");
      const command = ["go", ...words.map(word => word === "MODULE" ? m.dir : word), "-v", "-count=1", "./persistence"];
      const result = await run(command, { ...m.env, GOTOOLCHAIN: "auto" }, dir);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("NAME=EXA-12_persist");
    });

  it("leaves -count=1 that is the value of -run alone, so that run is cached", async () => {
    const { run } = await bin(), m = await goModule();
    const command = ["go", "test", "./persistence", "-run", "-count=1"];
    expect((await run(command, m.env, m.dir)).status).toBe(0);
    expect((await run(command, m.env, m.dir)).stdout).toContain("(cached)");
  });

  it("keeps the -exec saved with go env -w", async () => {
    const { run, dir } = await bin(), m = await goModule();
    const recorder = join(dir, "recorder"), record = join(dir, "record");
    await fakeExe(recorder, `#!/bin/sh\necho ran >> "${record}"\nexec "$@"`);
    expect(spawnSync("go", ["env", "-w", `GOFLAGS=-exec=${recorder}`], { env: { ...process.env, ...m.env } }).status).toBe(0);
    const result = await run(["go", "test", "-count=1", "./persistence"], m.env, m.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(await readFile(record, "utf8")).toBe("ran\n");
  });

  it("gives a failing test the same exit status with and without a card", async () => {
    const m = await goModule('package persistence\n\nimport "testing"\n\nfunc TestFail(t *testing.T) { t.Fatal("no") }\n');
    const command = ["go", "test", "-count=1", "./persistence"];
    const named = await (await bin()).run(command, m.env, m.dir), plain = await (await bin(null)).run(command, m.env, m.dir);
    expect(named.status).toBe(1);
    expect(plain.status).toBe(1);
  });
});

/** The go shim and exec helper the wrapper writes, made here by the helper mode alone, with a fake go that records what reaches it. */
async function shimWorld() {
  const dir = await temp(), tools = join(dir, "tools"), tmp = join(dir, "tmp"), other = join(dir, "other");
  for (const d of [tools, tmp, other]) await mkdir(d);
  await fakeExe(join(tools, "go"), `#!/bin/sh
sub=$1
case $1 in -C|--C) sub=$3 ;; -C=*|--C=*) sub=$2 ;; esac
if [ "$sub" = env ]; then
  [ -z "$FAKE_ENV_FAIL" ] || exit 1
  printf '%s\\n' "$FAKE_GOFLAGS" "\${FAKE_GOOS:-linux}" amd64 linux amd64
  exit 0
fi
printf '%s\\n' "$PATH" > "$RECORD.path"
for a; do printf '%s\\0' "$a"; done > "$RECORD"`);
  const pl = await SUPERVISOR();
  const goshim = (folder: string, path = `${tools}:${process.env.PATH}`) => spawnSync("/usr/bin/perl", ["-e", pl, "goshim", folder, "EXA-12"], { encoding: "utf8", env: { ...process.env, PATH: path } });
  expect(goshim(tmp).status).toBe(0);
  expect(goshim(other).status).toBe(0);
  const record = join(dir, "record"), path = `${tools}:/usr/bin:/bin`;
  const call = async (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    await rm(record, { force: true });
    const result = spawnSync("go", args, { encoding: "utf8", env: { ...process.env, ...extra, RECORD: record, PATH: `${tmp}/.slots-go:${other}/.slots-go:${path}` } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect((await readFile(`${record}.path`, "utf8")).trim(), args.join(" ")).toBe(path);
    return (await readFile(record, "utf8")).split("\0").slice(0, -1);
  };
  return { dir, tmp, tools, goshim, call, helper: join(tmp, ".slots-go", "slots-go-exec") };
}

describe("the go shim", () => {
  it("adds -exec to go test -count=1 and passes every other command line byte for byte", async () => {
    const { call, helper } = await shimWorld(), exec = ["-exec", helper];
    for (const [args, at] of [
      [["test", "-count=1", "./p"], 1], [["test", "-count", "1", "./p"], 1], [["test", "-v", "-count=1"], 1],
      [["test", "-run", "X y", "-count=1"], 1], [["test", "./p", "--test.count=1"], 1], [["test", "-C", "dir", "-count=1"], 3],
      [["test", "-C=dir", "-count=1"], 2], [["-C", "dir", "test", "-count=1"], 3], [["-C=dir", "test", "-count=1"], 2],
      [["test", "-count=1", "-args", "-count=2"], 1],
    ] as const) {
      expect(await call([...args]), args.join(" ")).toEqual([...args.slice(0, at), ...exec, ...args.slice(at)]);
    }
    for (const [args, env] of [
      [["test", "./p"]], [["test", "-count=2"]], [["test", "-count=1", "-count=2"]], [["test", "-run", "-count=1"]],
      [["test", "./p", "-args", "-count=1"]], [["test", "-count=1", "-exec", "env"]], [["test", "--exec=env", "-count=1"]],
      [["test", "-count=1"], { FAKE_GOFLAGS: "-v -exec=env" }], [["test", "-count=1"], { FAKE_GOOS: "windows" }],
      [["test", "-count=1"], { FAKE_ENV_FAIL: "1" }], [["build", "-count=1", "./..."]], [["run", "."]], [["-C", "dir", "test"]], [["version"]], [[]],
    ] as [string[], NodeJS.ProcessEnv?][]) {
      expect(await call(args, env), `${args.join(" ")} ${JSON.stringify(env)}`).toEqual(args);
    }
  });

  it("is not written without a go in PATH, into a folder it cannot write, or into one with a space", async () => {
    const { dir, goshim } = await shimWorld();
    const empty = join(dir, "empty"), locked = join(dir, "locked"), spaced = join(dir, "a b");
    for (const d of [empty, locked, spaced]) await mkdir(d);
    await chmod(locked, 0o500);
    expect(goshim(join(dir, "empty"), empty).status).not.toBe(0);
    for (const folder of [locked, spaced]) expect(goshim(folder).status, folder).not.toBe(0);
    expect(await readdir(empty)).toEqual([]);
    expect(await readdir(spaced)).toEqual([]);
    await chmod(locked, 0o700);
  });

  it("runs the binary as it is when the link cannot be made", async () => {
    const { dir, helper } = await shimWorld();
    const folder = join(dir, "ro"); await mkdir(folder);
    const binary = join(folder, "pkg.test");
    await writeFile(binary, '#!/bin/sh\nprintf "%s|%s\\n" "$0" "$1"; echo oops >&2; exit 7\n', { mode: 0o755 });
    await chmod(folder, 0o500);
    const direct = spawnSync(binary, ["a b"], { encoding: "utf8" });
    const through = spawnSync(helper, [binary, "a b"], { encoding: "utf8" });
    await chmod(folder, 0o700);
    expect(through.stdout).toBe(`${binary}|a b\n`);
    expect([through.status, through.stdout, through.stderr]).toEqual([direct.status, direct.stdout, direct.stderr]);
  });

  it("is the process of the test binary: a signal to it ends the run", async () => {
    const { dir, helper } = await shimWorld();
    const binary = join(dir, "pkg.test"), ready = join(dir, "ready");
    await writeFile(binary, `#!/bin/sh\n: > "${ready}"\nexec sleep 30\n`, { mode: 0o755 });
    const child = spawn(helper, [binary], { stdio: "ignore" });
    const ended = new Promise<NodeJS.Signals | null>(resolve => child.once("exit", (_code, signal) => resolve(signal)));
    await waitFor(ready);
    expect(await exists(join(dir, "EXA-12_pkg.test"))).toBe(true);
    child.kill("SIGTERM");
    expect(await ended).toBe("SIGTERM");
  });
});

describe("the wrapper", () => {
  const PRINT = 'printf "%s\\n" "$PATH"; go test -count=1 ./x';
  /** A fake go that prints its arguments, so the test needs no Go. */
  const fakeGo = (tools: string) => fakeExe(join(tools, "go"), '#!/bin/sh\nif [ "$1" = env ]; then printf "\\nlinux\\namd64\\nlinux\\namd64\\n"; exit 0; fi\necho "go $*"');
  const shimmed = /^(\S+\/\.slots-go):[\s\S]*go test -exec \1\/slots-go-exec -count=1 \.\/x\n$/;

  it.each([["plain", "none off"], ["registered", `${REG_ID} host_local`]])("puts the shim first in PATH and removes it after the run (%s local path)", async (_path, reply) => {
    const { run, tools } = await bin("EXA-12", reply); await fakeGo(tools);
    const result = await run(["sh", "-c", PRINT]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(shimmed);
    expect(await exists(shimmed.exec(result.stdout)![1]!)).toBe(false);
  });

  it.each([["plain", "none off"], ["registered", `${REG_ID} host_local`]])("leaves PATH as it was, without extra output, when the shim cannot be written (%s local path)", async (_path, reply) => {
    const home = join(await temp(), "a home"); await mkdir(home);
    const named = await bin("EXA-12", reply); await fakeGo(named.tools);
    const result = await named.run(["sh", "-c", PRINT], { HOME: home });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${named.env().PATH}\ngo test -count=1 ./x\n`);
    expect(result.stderr).not.toContain("go");
  });

  it("does the same on the other machine and leaves no folder there", async () => {
    const w = await remoteWorld("", "use use-1 lease lease-2 renew 30 host host_example card EXA-12");
    await fakeGo(join(w.dir, "bin"));
    const result = await w.run(PRINT);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(shimmed);
    expect(await exists(shimmed.exec(result.stdout)![1]!)).toBe(false);
  });

  it("reads the card of a --target-host grant", async () => {
    const w = await world(); await fakeGo(w.bin);
    const grant = JSON.stringify({ ok: true, data: { kind: "leased", useId: "use-11", lease: { id: "lease-12", hostId: "host_example", placement: "remote" }, renewSeconds: 30, card: "EXA-12" } });
    const result = await runSh(targetArgs(w, PRINT), { cwd: w.repo, env: w.env({ TARGET_GRANT: grant }), timeout: 60000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(shimmed);
  });

  it("refuses a grant line with anything else after the host", async () => {
    for (const card of ["exa-12", "EXA-12 more"]) {
      const { run } = await bin(card);
      expect((await run(["true"])).status, card).toBe(70);
    }
  });
});
