import { vi, afterEach, afterAll, it, expect } from "vitest";
import { writeFile, readdir, readFile, rm, mkdir, chmod, symlink, truncate, mkdtemp } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { randomBytes, createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { dirs, cleanupFixtures, removeTestHome, NONCE_ARG, runSh, run, REG_ID, registering, SUPERVISOR, remoteWorld, FAKE_BB, world, exists, targetGrant, targetArgs, clockCommand, doneLines, shim, inputWorld, lines, fakeExe } from "./wrapper-harness.js";

// A remote-run test starts hundreds of processes: on a loaded Mac one takes 20 s and more, several times that under a busy suite. This limit only catches a hang.
vi.setConfig({ testTimeout: 90000 });
// The folders a test hid are opened again before the fixtures are removed.
const hidden: string[] = [];
afterEach(async () => { for (const folder of hidden.splice(0)) await chmod(folder, 0o700); await cleanupFixtures(); });
afterAll(removeTestHome);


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
  expect(await w.log()).toContain("--setup-step git-verify --setup-error git-main");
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
  expect(doneLines(await w.log())[0]).toBe("slots done use-11 --outcome setup-failed --setup-step git-verify --setup-error git-status");
}, 30000);

it("distinguishes a HEAD mismatch", async () => {
  const w = await world();
  await shim(w, "git", 'case " $* " in *" rev-list --parents -n 1 HEAD "*) echo mismatch; exit 0 ;; esac');
  const result = await runSh(targetArgs(w, "echo never", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant() }), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(result.stdout).toContain("Git HEAD or parents differ from the local snapshot");
  expect(doneLines(await w.log())[0]).toContain("--setup-step git-verify --setup-error git-head");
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
  await fakeExe(join(w.home, "..", "bin", "bb"), `#!/bin/sh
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
  await fakeExe(join(w.bin, "bb"), FAKE_BB.replace('case "$1 $2" in', 'case "$1 $2" in\n  "slots run") echo "none registry-full" ;;'));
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

// A read rule of an agent sandbox makes lstat of a file fail with EPERM; a folder without search permission fails it with EACCES, which git
// and the wrapper treat alike. The names in such a folder can be listed, its files cannot be looked at.
async function hide(folder: string) {
  await chmod(folder, 0o600);
  hidden.push(folder);
}
async function hiddenWorld() {
  const long = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
  const w = await world({ "vault/secret.dat": "first secret", "vault/shared.dat": "tracked", "moved.txt": long, "prior.dat": "older prior secret", "draft.dat": "older draft secret", "copy.txt": "tracked secret" });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.test", "-c", "user.name=Example", ...args], { cwd: w.repo, encoding: "utf8" });
  git("add", "vault/secret.dat", "vault/shared.dat", "moved.txt", "prior.dat", "draft.dat", "copy.txt");
  git("commit", "-qm", "Add vault");
  // Files under other names before an exact rename into the hidden folder: one committed, one only staged.
  const older = git("rev-parse", "HEAD:prior.dat", "HEAD:draft.dat").trim().split("\n");
  await writeFile(join(w.repo, "prior.dat"), "prior secret");
  await writeFile(join(w.repo, "draft.dat"), "draft secret");
  git("commit", "-qam", "Change drafts");
  git("mv", "prior.dat", "vault/current.dat");
  git("commit", "-qm", "Move prior");
  // The old name is used again for something else: what it held before the rename stays hidden.
  await writeFile(join(w.repo, "prior.dat"), "unrelated");
  git("add", "prior.dat");
  git("commit", "-qm", "Reuse prior");
  const branch = git("branch", "--show-current").trim();
  // A version of the hidden file from a side branch, and one that only a merge wrote.
  git("checkout", "-qb", "side");
  await writeFile(join(w.repo, "vault", "secret.dat"), "secret of the side branch");
  git("commit", "-qam", "Change on a side branch");
  git("checkout", "-q", branch);
  git("merge", "-q", "--no-ff", "--no-commit", "side");
  await writeFile(join(w.repo, "vault", "secret.dat"), "secret of the merge");
  git("commit", "-qam", "Merge");
  await writeFile(join(w.repo, "vault", "secret.dat"), "tracked secret");
  git("commit", "-qam", "Change secret");
  // And one that only origin/main holds, outside the history of HEAD.
  git("checkout", "-qb", "remote");
  await writeFile(join(w.repo, "vault", "secret.dat"), "secret of origin/main");
  git("commit", "-qam", "Change on main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", branch);
  git("mv", "draft.dat", "vault/draft.dat");
  // A staged hidden file similar to a staged deletion: git would report a rename, and finding one reads both contents.
  await writeFile(join(w.repo, "vault", "staged.dat"), long + "staged secret\n");
  git("add", "vault/staged.dat");
  git("rm", "-q", "moved.txt");
  await writeFile(join(w.repo, "vault", "new.dat"), "untracked secret");
  await mkdir(join(w.repo, "only"));
  await writeFile(join(w.repo, "only", "new.dat"), "untracked secret");
  // A readable file that held the hidden content and was changed since, which git status is told not to see.
  git("update-index", "--assume-unchanged", "copy.txt");
  await writeFile(join(w.repo, "copy.txt"), "changed here");
  const ids = (...names: string[]) => names.map(name => git("rev-parse", name).trim());
  const secrets = ids("HEAD:vault/secret.dat", "HEAD~1:vault/secret.dat", "HEAD~2:vault/secret.dat", "origin/main:vault/secret.dat", ":vault/staged.dat", "HEAD:vault/current.dat", ":vault/draft.dat").concat(older);
  return { ...w, git, secrets, shared: ids("HEAD:vault/shared.dat")[0]!, head: ids("HEAD")[0]! };
}
/** A command that prints the ID of every object the Git mirror it runs in holds. */
const listObjects = "git cat-file --batch-check='%(objectname)' --batch-all-objects";
// The last name holds what `echo` would take for a line break and for the end of its output.
const hiddenFiles = ["vault/secret.dat", "vault/current.dat", "vault/draft.dat", "vault/staged.dat", "vault/new.dat", "only/new.dat", "vault/a\\n\\c.dat"];

it.each(["a fresh mirror", "a mirror that held them"])("runs on %s when files cannot be read here, leaves them and their Git objects out and names them", async state => {
  const w = await hiddenWorld();
  const run = (command: string) => runSh(w.args(command, ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  if (state !== "a fresh mirror") {
    // A run that can read the files copies them and their objects.
    const readable = await run(`cat vault/secret.dat only/new.dat; echo; ${listObjects}`);
    expect(readable.status, readable.stderr + readable.stdout).toBe(0);
    const [printed, ...copied] = readable.stdout.trim().split("\n");
    expect(printed).toBe("tracked secretuntracked secret");
    expect(readable.stderr).not.toContain("cannot read");
    expect(copied).toEqual(expect.arrayContaining(w.secrets));
    // The mirror's Git metadata goes with the run that brought it, so no object stays there for a later one.
    expect(await exists(join(w.mirror + "-git", ".git"))).toBe(false);
    // Another file left at a hidden path would pass git status there: the cleanup before the check removes it.
    await writeFile(join(w.mirror + "-git", "vault", "secret.dat"), "left behind");
  }
  // Written only now: a readable file with a backslash in its name fails the mirror check, hidden files or not.
  await writeFile(join(w.repo, "vault", "a\\n\\c.dat"), "untracked secret");
  await hide(join(w.repo, "vault"));
  await hide(join(w.repo, "only"));
  // A source status that looks for renames would read staged hidden content: here, any status without that switched off fails.
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  await fakeExe(join(w.bin, "git"), `#!/bin/sh\nif [ "$HOME" != "$FAKE_HOME" ]; then case " $* " in *status.renames=false*) ;; *" status --porcelain "*) exit 1 ;; esac; fi\nexec "${git}" "$@"\n`);
  const result = await run(`test "$(cat copy.txt)" = "changed here" && test "$(cat pkg/a.txt)" = tracked || exit 4; for f in ${hiddenFiles.map(f => `'${f}'`).join(" ")}; do test ! -e "$f" || exit 3; done; git status --porcelain; git rev-parse HEAD; ${listObjects}; mkdir -p vault; echo remote > vault/secret.dat`);
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).not.toContain("retrying locally");
  // git status there is what it is here without renames: the staged files, no line for the untracked ones. The commit IDs are the same.
  const lines = result.stdout.trim().split("\n");
  const objects = lines.slice(5);
  expect(lines.slice(0, 5)).toEqual(["D  draft.dat", "D  moved.txt", "A  vault/draft.dat", "A  vault/staged.dat", w.head]);
  // No object of a hidden file reached it, committed or only staged, also not one a readable file has: that file is copied from disk.
  for (const secret of [...w.secrets, w.shared]) expect(objects).not.toContain(secret);
  expect(objects).toContain(w.head);
  const named = result.stderr.split("\n").filter(line => line.startsWith("slots-run: not copied to "));
  expect(named).toHaveLength(1);
  for (const path of [...hiddenFiles, "vault/shared.dat"]) expect(named[0]).toContain(path);
  expect(named[0]).not.toContain("pkg/a.txt");
  // What the command wrote at a hidden path does not replace the file here.
  await chmod(join(w.repo, "vault"), 0o700);
  expect(await w.read("vault/secret.dat")).toBe("tracked secret");
}, 60000);

it("leaves out the objects of a removed file that is still unreadable, with no other file hidden", async () => {
  const w = await world({ "vault/removed.dat": "removed secret" });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.test", "-c", "user.name=Example", ...args], { cwd: w.repo, encoding: "utf8" });
  git("add", "vault/removed.dat");
  git("commit", "-qm", "Add vault");
  const removed = git("rev-parse", "HEAD:vault/removed.dat").trim();
  git("rm", "-q", "vault/removed.dat");
  await mkdir(join(w.repo, "vault"), { recursive: true });
  await hide(join(w.repo, "vault"));
  const result = await runSh(w.args(`git status --porcelain; ${listObjects}`, ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).toMatch(/slots-run: not copied to [^\n]*: vault\/removed\.dat\n/);
  const [status, ...objects] = result.stdout.trim().split("\n");
  expect(status).toBe("D  vault/removed.dat");
  expect(objects).not.toContain(removed);
}, 30000);

it("refuses a denied path of the history that holds a newline, instead of splitting it", async () => {
  const w = await world({ "vault/two\nlines.dat": "removed secret" });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.test", "-c", "user.name=Example", ...args], { cwd: w.repo, encoding: "utf8" });
  git("add", "vault");
  git("commit", "-qm", "Add vault");
  git("rm", "-rq", "vault");
  await mkdir(join(w.repo, "vault"), { recursive: true });
  await hide(join(w.repo, "vault"));
  const result = await runSh(targetArgs(w, "echo never", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant() }), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(69);
  expect(result.stderr).toContain("slots-run: paths with newlines are unsupported");
  expect(result.stdout).not.toContain("never");
}, 30000);

it("keeps the conflict of an unreadable file with an unresolved merge", async () => {
  const w = await world({ "vault/secret.dat": "base secret" });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.test", "-c", "user.name=Example", ...args], { cwd: w.repo, encoding: "utf8" });
  const commit = async (text: string) => { await writeFile(join(w.repo, "vault", "secret.dat"), text); git("add", "vault/secret.dat"); git("commit", "-qm", "Change secret"); };
  git("add", "vault/secret.dat");
  git("commit", "-qm", "Add secret");
  const branch = git("branch", "--show-current").trim();
  git("checkout", "-qb", "side");
  await commit("their secret");
  git("checkout", "-q", branch);
  await commit("our secret");
  expect(() => git("merge", "-q", "side")).toThrow();
  const stages = git("ls-files", "--stage", "vault/secret.dat").trim().split("\n").map(line => line.split(" ")[1]!);
  expect(stages).toHaveLength(3);
  await hide(join(w.repo, "vault"));
  const result = await runSh(w.args(`git status --porcelain; ${listObjects}`, ["--git"]), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).not.toContain("retrying locally");
  const [conflict, ...objects] = result.stdout.trim().split("\n");
  expect(conflict).toBe("UU vault/secret.dat");
  for (const stage of stages) expect(objects).not.toContain(stage);
}, 30000);

it("names unreadable files of a run without --git too", async () => {
  const w = await hiddenWorld();
  await hide(join(w.repo, "vault"));
  const result = await runSh(w.args("test ! -e vault/secret.dat && cat pkg/a.txt"), { cwd: w.repo, env: w.env(), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toBe("tracked\n");
  expect(result.stderr).toContain("running on host_example");
  expect(result.stderr).toMatch(/slots-run: not copied to [^\n]*: [^\n]*vault\/secret\.dat/);
}, 30000);

it("still stops a mirror that differs beyond the unreadable files, with a code and no path in the journal", async () => {
  const w = await hiddenWorld();
  await writeFile(join(w.repo, "visible.txt"), "untracked");
  await hide(join(w.repo, "vault"));
  const result = await runSh(targetArgs(w, "echo never", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant(), FAKE_HIDE_UNTRACKED: "1" }), encoding: "utf8" });
  expect(result.status).toBe(69);
  expect(result.stderr).toContain("slots-run: differs: ?? visible.txt");
  expect(doneLines(await w.log())[0]).toBe("slots done use-11 --outcome setup-failed --setup-step git-verify --setup-error git-status");
}, 30000);

it("still stops a mirror that misses another object than those of the unreadable files", async () => {
  const w = await hiddenWorld();
  await hide(join(w.repo, "vault"));
  await shim(w, "git", 'case " $* " in *" --missing=print "*) echo "?0000000000000000000000000000000000000001" ;; esac');
  const result = await runSh(targetArgs(w, "echo never", "host_example", ["--git"]), { cwd: w.repo, env: w.env({ TARGET_GRANT: targetGrant() }), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(69);
  expect(result.stdout).toContain("Git snapshot history is incomplete");
  expect(doneLines(await w.log())[0]).toBe("slots done use-11 --outcome setup-failed --setup-step git-verify --setup-error git-history");
}, 30000);
