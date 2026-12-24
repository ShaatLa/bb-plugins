import { vi, afterEach, afterAll, it, expect } from "vitest";
import { rm, stat, readFile, readdir, writeFile, mkdir, symlink, utimes, mkdtemp, chmod, realpath } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { dirs, cleanupFixtures, removeTestHome, launch, runSh, run, world, exists, returnFiles, waitFor, exited, clockConfig, clockResult, clockCommand, tarOf } from "./wrapper-harness.js";

// A remote-run test starts hundreds of processes: on a loaded Mac one takes 20 s and more, several times that under a busy suite. This limit only catches a hang.
vi.setConfig({ testTimeout: 90000 });
afterEach(cleanupFixtures);
afterAll(removeTestHome);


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
  // A runner killed with SIGKILL takes its command and the daemon it left along, and the lock is free.
  const c = w.start(`ps -o ppid= -p $PPID > "${w.dir}/runner"; echo $$ > "${w.dir}/cmd"; (sleep 30 & echo $! > "${w.dir}/daemon"); sleep 30`);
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
  const a = w.start(`pwd > "${w.dir}/ran"`, { LIVE_OUTPUT: "1" });
  let waiting = false;
  for (let i = 0; i < 2000 && !waiting && a.exitCode === null; i++) {
    const logs = (await readdir(w.dir)).filter(f => f.startsWith("log.live."));
    waiting = (await Promise.all(logs.map(f => readFile(join(w.dir, f), "utf8")))).some(s => s.includes("slots-run mirror-wait "));
    if (!waiting) await sleep(10);
  }
  expect(waiting, "remote runner must reach the legacy lock").toBe(true);
  expect(await exists(join(w.dir, "ran"))).toBe(false); expect(await exists(`${w.mirror}.lock`)).toBe(true);
  await rm(`${w.mirror}.lock`, { recursive: true }); expect(await exited(a)).toBe(0);
  expect((await readFile(join(w.dir, "ran"), "utf8")).trim()).toBe(w.mirror); expect(await exists(`${w.mirror}.lock`)).toBe(false);
  expect(await exists(`${w.mirror}.flock`)).toBe(true); expect(await exists(join(base, "0123456789abcdef"))).toBe(false);
}, 30000);

it("forwards an interrupt to the command's process group and returns nothing", async () => {
  const w = await world(); const ready = join(w.dir, "ready"), got = join(w.dir, "got");
  const c = w.start(`trap 'echo term > "${got}"; exit 0' TERM; echo x > partial.txt; : > "${ready}"; i=0; while [ $i -lt 600 ]; do i=$((i + 1)); sleep 0.05; done`);
  await waitFor(ready); process.kill(-c.pid!, "SIGTERM");
  expect(await exited(c)).toBe(130);
  await waitFor(got);
  const next = await w.sh("echo free"); expect(next.stdout).toMatch(/free\n$/); // the lock is released
  expect((await returnFiles(w)).some(f => f.endsWith("/ret.meta"))).toBe(false);
  expect((await readdir(join(w.home, ".bb-slots", "work"))).some(f => f.startsWith(`${w.key}.unreturned.`))).toBe(true);
  expect(await exists(join(w.repo, "partial.txt"))).toBe(false);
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
