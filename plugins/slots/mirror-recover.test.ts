import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 90_000 });
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REAP_PERL } from "./reap-script.js";
import { RECOVER_LIST_MAX, mirrorRecoverOutputSchema, type MirrorRecoverOutput } from "./mirror-recover-schema.js";

const KEY = "0123456789abcdef", GIT_KEY = `${KEY}-git`, TERM = "term_abcdefghij", TERM2 = "term_klmnpqrstu";
const SK = "status=skipped\nended=1\n";
const dirs: string[] = [], children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { await chmod(join(d, "home", ".bb-slots", "recovery"), 0o700).catch(() => {}); await rm(d, { recursive: true, force: true }); }
});
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const exists = (p: string) => lstat(p).then(() => true, () => false);

/** A fake machine: its own HOME with the work and result folders, and the real helper run on it. `QUIET` and `GAP` shorten the quiet period of the writer check. */
async function world(extraEnv: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "slots-recover-"))); dirs.push(root);
  const home = join(root, "home"), work = join(home, ".bb-slots", "work"), returns = join(home, ".bb-slots", "returns"), recovery = join(home, ".bb-slots", "recovery");
  await mkdir(work, { recursive: true }); await mkdir(returns, { recursive: true });
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ HOME: home, PATH: process.env.PATH, SLOTS_RUN_TEST_RECOVER_QUIET: "0", SLOTS_RUN_TEST_RECOVER_GAP: "0", ...extraEnv, ...extra });
  const perl = (args: string[], extra: Record<string, string> = {}) => spawnSync("/usr/bin/perl", ["-e", REAP_PERL, ...args], { env: env(extra), encoding: "utf8" });
  const recover = (args: string[], extra: Record<string, string> = {}) => {
    const r = perl(["recover", ...args], extra);
    return { status: r.status, raw: r.stdout, stderr: r.stderr, out: (r.stdout ? JSON.parse(r.stdout) : null) as any };
  };
  const mirror = (key = KEY) => join(work, key);
  /** A mirror with a baseline taken by the real `snap` mode, then the given changes made. */
  async function seed(key: string, base: Record<string, string>, after: (m: string) => Promise<void> = async () => {}) {
    const m = mirror(key);
    await mkdir(m, { recursive: true });
    for (const [f, t] of Object.entries(base)) { await mkdir(join(m, f, ".."), { recursive: true }); await writeFile(join(m, f), t); }
    const r = perl(["snap", m, `${m}.snap`]); expect(r.status, r.stderr).toBe(0);
    await after(m);
  }
  /** A marker and, when `meta` is given, the result folder it names (with `parts` as extra files). */
  async function marker(key: string, nonce: string, attempt: string | null, meta?: string, parts: Record<string, string> = {}) {
    const p = join(work, `${key}.unreturned.${nonce}`);
    await writeFile(p, attempt === null ? "returns=x\n" : `attempt=${attempt}\nreturns=x\n`);
    if (attempt !== null && meta !== undefined) {
      const dir = join(returns, attempt); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "ret.meta"), meta);
      for (const [f, t] of Object.entries(parts)) await writeFile(join(dir, f), t);
    }
    return p;
  }
  /** Every entry under `.bb-slots` with its type, size, mode, times (ns) and, for files, content: equal before and after means nothing changed. `skip` leaves names out. */
  async function tree(skip: (rel: string) => boolean = () => false) {
    const rows: string[] = [];
    const walk = async (dir: string, rel: string) => {
      for (const n of (await readdir(dir)).sort()) {
        const r = rel ? `${rel}/${n}` : n, p = join(dir, n);
        if (skip(r)) continue;
        const s = await lstat(p, { bigint: true });
        const kind = s.isSymbolicLink() ? `l:${await readlink(p)}` : s.isDirectory() ? "d" : `f:${sha(await readFile(p).catch(() => "unreadable"))}`;
        rows.push(`${r}|${kind}|${s.size}|${s.mode}|${s.mtimeNs}|${s.ctimeNs}`);
        if (s.isDirectory()) await walk(p, r);
      }
    };
    await walk(join(home, ".bb-slots"), "");
    return rows.join("\n");
  }
  const backups = async (key = KEY) => (await readdir(recovery).catch(() => [] as string[])).filter(n => n.startsWith(`${key}-`)).sort().map(n => join(recovery, n));
  const markers = async () => (await readdir(work)).filter(n => n.includes(".unreturned.")).sort();
  return { root, home, work, returns, recovery, env, perl, recover, mirror, seed, marker, tree, backups, markers };
}
type World = Awaited<ReturnType<typeof world>>;
const schemaOk = (v: unknown) => expect(mirrorRecoverOutputSchema.safeParse(v).success, JSON.stringify(v).slice(0, 300)).toBe(true);
/** A process that prints `ready` once it holds what the test needs, then waits. */
async function holder(script: string, args: string[] = [], cwd?: string) {
  const child = spawn("sh", ["-c", script, "sh", ...args], { cwd, stdio: ["ignore", "pipe", "ignore"] }); children.push(child);
  await new Promise<void>((resolve, reject) => { child.stdout!.setEncoding("utf8").on("data", d => { if (String(d).includes("ready")) resolve(); }); child.on("error", reject); child.on("exit", () => reject(new Error("holder ended"))); });
  return child;
}
/** Hooks run inside the helper between its steps (a test seam of the helper: the host entry never passes them). */
const hook = (name: string, command: string) => ({ [`SLOTS_RUN_TEST_RECOVER_${name}`]: command });

describe("dry run and list change nothing", () => {
  it("leaves every name, size, mode, mtime, ctime and content under .bb-slots as it was, and creates no folder or lock", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "base", "sub/b.txt": "base" }, async m => { await writeFile(join(m, "new.txt"), "n"); await rm(join(m, "a.txt")); await symlink("sub", join(m, "lnk")); });
    await w.marker(KEY, "abc", TERM, "status=skipped\nended=1\n", { "ret.1": "x" });
    await writeFile(join(w.work, `${KEY}.flock`), "");
    const before = await w.tree();
    const list = w.recover(["list"]), plan = w.recover(["plan", KEY]);
    expect(await w.tree()).toBe(before);
    expect(await exists(w.recovery)).toBe(false);
    expect(await exists(join(w.work, `${KEY}.lock`))).toBe(false);
    expect(list.out).toMatchObject({ result: "list", total: 1 });
    expect(plan.out).toMatchObject({ result: "plan", key: KEY, changed: { count: 2 }, deleted: { count: 1 }, deletedPaths: ["a.txt"], markerCount: 1, ready: true });
    expect(plan.out.paths.map((p: { path: string }) => p.path)).toEqual(["lnk", "new.txt"]);
    schemaOk(list.out); schemaOk(plan.out);
  });
  it("creates no lock file when the mirror has none", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }); await w.marker(KEY, "abc", TERM, "status=failed\n");
    w.recover(["plan", KEY]); w.recover(["list"]);
    expect(await readdir(w.work)).not.toContain(`${KEY}.flock`);
  });
});

describe("what exists only in the mirror", () => {
  it("is exactly what the diff mode finds on the same trees (links, .git and node_modules included)", async () => {
    const w = await world();
    await w.seed(KEY, { "keep.txt": "k", "chg.txt": "1", "del.txt": "d", "swap": "file", "dir/in.txt": "i", ".git/HEAD": "ref", "node_modules/p/i.js": "j" }, async m => {
      await writeFile(join(m, "chg.txt"), "2"); await rm(join(m, "del.txt")); await rm(join(m, "swap")); await symlink("keep.txt", join(m, "swap"));
      await writeFile(join(m, "added.txt"), "a"); await writeFile(join(m, ".git", "HEAD"), "changed"); await writeFile(join(m, "node_modules", "p", "new.js"), "n"); await mkdir(join(m, "empty"));
    });
    await w.marker(KEY, "abc", TERM, SK);
    const ret = join(w.root, "ret"), d = w.perl(["diff", w.mirror(), `${w.mirror()}.snap`, ret, "1000000"]); expect(d.status, d.stderr).toBe(0);
    const list = (await readFile(`${ret}.list`, "utf8")).split("\0").filter(Boolean).sort(), delraw = (await readFile(`${ret}.delraw`, "utf8")).split("\0").filter(Boolean).sort();
    const plan = w.recover(["plan", KEY]).out;
    expect(plan.paths.map((p: { path: string }) => p.path).sort()).toEqual(list);
    expect(plan.deletedPaths.sort()).toEqual(delraw);
    expect(list).toEqual(["added.txt", "chg.txt", "swap"]); expect(delraw).toEqual(["del.txt"]);
    const apply = w.recover(["apply", KEY]).out; expect(apply.result).toBe("applied");
    const [bk] = await w.backups(); expect((await readFile(join(bk!, "DELETED.txt"), "utf8"))).toBe("del.txt\n");
  });
  it.each([
    ["missing", async () => {}],
    ["a link", async (w: World) => { await writeFile(join(w.root, "real.snap"), ""); await symlink(join(w.root, "real.snap"), `${w.mirror()}.snap`); }],
    ["a directory", async (w: World) => { await mkdir(`${w.mirror()}.snap`); }],
    ["unreadable", async (w: World) => { await writeFile(`${w.mirror()}.snap`, ""); await chmod(`${w.mirror()}.snap`, 0o000); }],
    ["cut short", async (w: World) => { await writeFile(`${w.mirror()}.snap`, "f\0abc\0partial"); }],
  ])("refuses no-baseline when the baseline is %s, for plan and apply, and changes nothing", async (_n, spoil) => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "new.txt"), "n"); });
    await w.marker(KEY, "abc", TERM, SK);
    await rm(`${w.mirror()}.snap`, { force: true }); await spoil(w);
    const skip = (r: string) => r === "work" || r.endsWith(".flock");
    const before = await w.tree(skip);
    for (const mode of ["plan", "apply"]) { const r = w.recover([mode, KEY]); expect(r.out, mode).toMatchObject({ result: "refused", code: "no-baseline" }); schemaOk(r.out); }
    expect(await w.tree(skip)).toBe(before);
    expect(await exists(w.recovery)).toBe(false); expect(await w.markers()).toHaveLength(1);
  });
});

describe("apply", () => {
  it("saves the files, links, modes, result folder and marker into one verified folder, then removes only the marker", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "base", "gone.txt": "g" }, async m => {
      await mkdir(join(m, "sub")); await writeFile(join(m, "sub", "tool.sh"), "#!/bin/sh\n"); await chmod(join(m, "sub", "tool.sh"), 0o755);
      await writeFile(join(m, "a.txt"), "changed"); await rm(join(m, "gone.txt")); await symlink("sub/tool.sh", join(m, "lnk")); await symlink("/nonexistent/target", join(m, "dangling"));
    });
    const markerPath = await w.marker(KEY, "abc", TERM, "status=skipped\nended=1\n", { "ret.1": "part" });
    const before = await w.tree(r => r === "work" || r.includes(".unreturned.") || r.endsWith(".flock") || r.endsWith(".lock") || r.startsWith("recovery"));
    const r = w.recover(["apply", KEY]); schemaOk(r.out);
    expect(r.out).toMatchObject({ result: "applied", key: KEY, changed: { count: 4 }, deleted: { count: 1 }, markersRemoved: ["abc"], markersKept: [] });
    const [bk] = await w.backups(); expect(bk).toBe(r.out.backup); expect((await lstat(bk!)).mode & 0o777).toBe(0o700);
    expect(await readFile(join(bk!, "mirror", "a.txt"), "utf8")).toBe("changed");
    expect((await lstat(join(bk!, "mirror", "sub", "tool.sh"))).mode & 0o777).toBe(0o755);
    expect((await lstat(join(bk!, "mirror", "lnk"))).isSymbolicLink()).toBe(true); expect(await readlink(join(bk!, "mirror", "lnk"))).toBe("sub/tool.sh");
    expect(await readlink(join(bk!, "mirror", "dangling"))).toBe("/nonexistent/target");
    expect(await readFile(join(bk!, "returns", TERM, "ret.1"), "utf8")).toBe("part"); expect(await readFile(join(bk!, "returns", TERM, "ret.meta"), "utf8")).toBe("status=skipped\nended=1\n");
    expect(await readFile(join(bk!, "markers", `${KEY}.unreturned.abc`), "utf8")).toBe("attempt=term_abcdefghij\nreturns=x\n");
    expect(await readFile(join(bk!, "DELETED.txt"), "utf8")).toBe("gone.txt\n");
    expect(await readFile(join(bk!, "FILES.txt"), "utf8")).toContain("\ta.txt\n");
    expect(await readFile(join(bk!, "RECOVERY.txt"), "utf8")).toContain(`key: ${KEY}`);
    expect(await exists(join(bk!, "PARTIAL"))).toBe(false);
    expect(await exists(markerPath)).toBe(false);
    expect(await w.tree(r => r === "work" || r.includes(".unreturned.") || r.endsWith(".flock") || r.endsWith(".lock") || r.startsWith("recovery"))).toBe(before);
    expect(await exists(join(w.work, `${KEY}.lock`))).toBe(false);
  });
  it("recomputes under the lock: a change made after a dry run is in the backup", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "first.txt"), "1"); });
    await w.marker(KEY, "abc", TERM, SK);
    expect(w.recover(["plan", KEY]).out.changed.count).toBe(1);
    await writeFile(join(w.mirror(), "second.txt"), "2");
    const r = w.recover(["apply", KEY]).out; expect(r.changed.count).toBe(2);
    const [bk] = await w.backups(); expect(await readFile(join(bk!, "mirror", "second.txt"), "utf8")).toBe("2");
  });
  it("keeps the lists lossless and the output single-line, escaped and bounded for a path with a newline and a control byte", async () => {
    const w = await world();
    const odd = "we\nird\u0001name.txt";
    await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, odd), "odd"); await writeFile(join(m, "back\\slash"), "b"); });
    await w.marker(KEY, "abc", TERM, SK);
    const plan = w.recover(["plan", KEY]);
    expect(plan.raw.trim().split("\n")).toHaveLength(1); expect(plan.raw).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
    expect(plan.out.paths.map((p: { path: string }) => p.path)).toEqual(["back\\slash", "we?ird?name.txt"]); schemaOk(plan.out);
    const r = w.recover(["apply", KEY]); expect(r.out.result).toBe("applied"); expect(r.raw.trim().split("\n")).toHaveLength(1);
    const [bk] = await w.backups();
    expect(await readFile(join(bk!, "mirror", odd), "utf8")).toBe("odd");
    expect(await readFile(join(bk!, "FILES.txt"), "utf8")).toContain("\twe\\x0aird\\x01name.txt\n");
    expect(await readFile(join(bk!, "FILES.txt"), "utf8")).toContain("\tback\\\\slash\n");
  });
});

describe("several markers of one key", () => {
  it("keeps one backup folder with every result folder, every marker copy and one diff, and removes the markers only after it is verified", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "only.txt"), "o"); });
    await w.marker(KEY, "aaa", TERM, "status=packed\nparts=1\ndel=0\nended=1\n", { "ret.1": "p" });
    await w.marker(KEY, "bbb", TERM2, "status=skipped\nended=1\n", { "ret.9": "q" });
    const old = new Date(Date.now() - 3 * 3600_000);
    await utimes(await w.marker(KEY, "ccc", "garbage-attempt"), old, old);   // an unparsable attempt still contributes its marker
    await utimes(await w.marker(KEY, "ddd", "term_zzzzzzzzzz"), old, old);   // a missing result folder too
    await mkdir(join(w.work, `${KEY}.unreturned.eee`));          // not a regular file: ignored, never removed
    const plan = w.recover(["plan", KEY]); expect(plan.out).toMatchObject({ markerCount: 4, ignored: ["eee"], resultFolders: 2 }); schemaOk(plan.out);
    const r = w.recover(["apply", KEY]).out; expect(r.markersRemoved.sort()).toEqual(["aaa", "bbb", "ccc", "ddd"]);
    expect(await w.backups()).toHaveLength(1);
    const [bk] = await w.backups();
    for (const n of ["aaa", "bbb", "ccc", "ddd"]) expect(await exists(join(bk!, "markers", `${KEY}.unreturned.${n}`)), n).toBe(true);
    expect(await readFile(join(bk!, "returns", TERM, "ret.1"), "utf8")).toBe("p"); expect(await readFile(join(bk!, "returns", TERM2, "ret.9"), "utf8")).toBe("q");
    expect(await readFile(join(bk!, "mirror", "only.txt"), "utf8")).toBe("o");
    expect(await w.markers()).toEqual([`${KEY}.unreturned.eee`]);
  });
  it("removes none of them when the backup does not verify", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "only.txt"), "o"); });
    await w.marker(KEY, "aaa", TERM, SK); await w.marker(KEY, "bbb", TERM2, SK);
    const r = w.recover(["apply", KEY], hook("AFTER_COPY", 'for f in "$HOME"/.bb-slots/recovery/*/mirror/*; do echo X >> "$f"; done')).out;
    expect(r).toMatchObject({ result: "refused", code: "backup-failed" }); expect(await w.markers()).toHaveLength(2);
  });
  it("refuses a marker that is a link, and a key without a marker or mirror", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }); await writeFile(join(w.root, "target"), "attempt=term_abcdefghij\n");
    await symlink(join(w.root, "target"), join(w.work, `${KEY}.unreturned.lnk`));
    expect(w.recover(["apply", KEY]).out).toMatchObject({ result: "refused", code: "marker-link" });
    expect(w.recover(["apply", GIT_KEY]).out).toMatchObject({ result: "refused", code: "no-marker" });
    await w.marker(GIT_KEY, "abc", TERM, SK);
    expect(w.recover(["apply", GIT_KEY]).out).toMatchObject({ result: "refused", code: "no-mirror" });
  });
});

describe("busy", () => {
  it("refuses while another process holds the kernel lock of the mirror, and recovers after it lets go", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "n.txt"), "n"); }); await w.marker(KEY, "abc", TERM, SK);
    const lock = await holder('exec perl -e \'use Fcntl ":flock"; $|=1; open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; print "ready\\n"; sleep 60\' "$1"', [join(w.work, `${KEY}.flock`)]);
    const before = await w.tree();
    const r = w.recover(["apply", KEY]);
    expect(r.out).toMatchObject({ result: "refused", code: "busy" });
    expect(w.recover(["plan", KEY]).out.checks.find((c: { code: string }) => c.code === "busy")).toMatchObject({ ok: false });
    expect(await w.tree()).toBe(before); expect(await w.markers()).toHaveLength(1);
    lock.kill("SIGKILL"); await new Promise(r => lock.on("exit", r));
    expect(w.recover(["apply", KEY]).out.result).toBe("applied");
  });
  it("keeps out a runner of an older version (a legacy lock directory) and takes over the plain leftover of a dead one", async () => {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "n.txt"), "n"); }); await w.marker(KEY, "abc", TERM, SK);
    const lk = join(w.work, `${KEY}.lock`);
    await mkdir(lk);                                                   // an older runner: a bare directory
    expect(w.recover(["apply", KEY]).out).toMatchObject({ result: "refused", code: "busy" });
    await writeFile(join(lk, "flock-owner"), ""); await writeFile(join(lk, "other"), "");   // more than the marker in it
    expect(w.recover(["apply", KEY]).out).toMatchObject({ result: "refused", code: "busy" });
    await rm(join(lk, "other"));                                       // the plain leftover of a dead runner of this version
    const seen = join(w.root, "held");
    const r = w.recover(["apply", KEY], hook("AFTER_PLAN", `test -d '${lk}' && test -e '${lk}/flock-owner' && echo held > '${seen}'`));
    expect(r.out.result).toBe("applied"); expect(await readFile(seen, "utf8")).toBe("held\n");   // held during the copy
    expect(await exists(lk)).toBe(false);                                                         // and released at the end
  });
});

describe("a writer cannot be ruled out", () => {
  const wrong = (w: World, r: ReturnType<World["recover"]>) => expect(r.out, JSON.stringify(r.out)).toMatchObject({ result: "refused", code: "writer-possible" });
  async function ready(extra: Record<string, string> = {}) {
    const w = await world(extra);
    await w.seed(KEY, { "a.txt": "x", "sub/b.txt": "b" }, async m => { await writeFile(join(m, "n.txt"), "n"); });
    await w.marker(KEY, "abc", TERM, "status=skipped\nended=1\n", { "ret.1": "p" });
    return w;
  }
  const skipLocks = (r: string) => r === "work" || r.endsWith(".flock");
  const untouched = async (w: World, before: string) => { expect(await w.tree(skipLocks)).toBe(before); expect(await w.markers()).toHaveLength(1); expect(await exists(w.recovery)).toBe(false); };
  it("refuses while a process has its working directory in the mirror", async () => {
    const w = await ready(); const before = await w.tree(skipLocks);
    await holder("echo ready; exec sleep 60", [], join(w.mirror(), "sub"));
    wrong(w, w.recover(["apply", KEY])); await untouched(w, before);
    expect(w.recover(["plan", KEY]).out).toMatchObject({ ready: false });
  });
  it("allows read-only holders and refuses write holders in the mirror and result folder using real lsof", async () => {
    for (const file of [(w: World) => join(w.mirror(), "a.txt"), (w: World) => join(w.returns, TERM, "ret.1")]) {
      const w = await ready();
      const reader = await holder('exec 3<"$1"; echo ready; exec sleep 60', [file(w)]);
      expect(w.recover(["plan", KEY]).out).toMatchObject({ ready: true });
      reader.kill("SIGKILL");
      await holder('exec 3<>"$1"; echo ready; exec sleep 60', [file(w)]);
      const before = await w.tree(skipLocks);
      wrong(w, w.recover(["apply", KEY])); await untouched(w, before);
    }
  });
  it("applies recovery while a real process holds a changed file read-only", async () => {
    const w = await ready();
    await holder('exec 3<"$1"; echo ready; exec sleep 60', [join(w.mirror(), "n.txt")]);
    const result = w.recover(["apply", KEY]).out;
    expect(result.result).toBe("applied");
    expect(await readFile(join(result.backup, "mirror", "n.txt"), "utf8")).toBe("n");
    expect(await w.markers()).toHaveLength(0);
  });
  it("handles each lsof descriptor independently and refuses cwd and unknown access", async () => {
    const w = await ready(); const shim = join(w.root, "shim"); await mkdir(shim);
    const path = `${shim}:${process.env.PATH}`;
    for (const [fields, clear] of [
      [`f3\nar\nn${w.mirror()}/a.txt\n`, true],
      [`f3\naw\nn${w.mirror()}/a.txt\n`, false],
      [`f3\nau\nn${w.mirror()}/a.txt\n`, false],
      [`f3\na?\nn${w.mirror()}/a.txt\n`, false],
      [`f3\nn${w.mirror()}/a.txt\n`, false],
      [`fcwd\nar\nn${w.mirror()}\n`, false],
      [`f3\nar\nn/tmp/other\nf4\nn${w.mirror()}/a.txt\n`, false],
      [`f3\nar\nn${w.mirror()}/a.txt\nf4\naw\nn${w.mirror()}/sub/b.txt\n`, false],
    ] as const) {
      await writeFile(join(shim, "lsof"), `#!/bin/sh\nprintf '%s' 'p4242\n${fields}'\n`, { mode: 0o755 });
      const result = w.recover(["plan", KEY], { PATH: path }).out;
      expect(result.checks.find((c: { code: string }) => c.code === "writer-possible").ok, fields).toBe(clear);
    }
  });
  it("accepts an answer of lsof with exit status 1 and a listing that names nothing of ours, and refuses every answer it cannot read", async () => {
    const w = await ready(); const shim = join(w.root, "shim"); await mkdir(shim);
    const lsof = async (script: string) => { await writeFile(join(shim, "lsof"), `#!/bin/sh\n${script}\n`, { mode: 0o755 }); };
    const run = () => w.recover(["plan", KEY], { PATH: `${shim}:${process.env.PATH}` }).out;
    await lsof('printf "p1\\nfcwd\\nn/\\n"; exit 1');
    expect(run()).toMatchObject({ ready: true });
    for (const [name, script] of [["no output, exit 0", "exit 0"], ["no output, exit 1", "exit 1"], ["no output, exit 2", "exit 2"], ["not installed", "exit 127"], ["killed", "kill -9 $$"], ["status 2 with a listing", 'printf "p1\\nn/\\n"; exit 2'], ["a process header only", 'printf "p1\\n"; exit 0'], ["a header only, exit 1", 'printf "p1\\np2\\n"; exit 1'], ["unparsed text", 'echo "lsof: WARNING: no such thing"; exit 0'],
      ["a name without a file record", 'printf "p1\\nn/\\n"; exit 1'], ["a file record without a name", 'printf "p1\\nfcwd\\n"; exit 1'], ["a stray line in the listing", 'printf "p1\\nfcwd\\nn/\\nzzz\\n"; exit 0'], ["a record before any process", 'printf "fcwd\\nn/\\np1\\n"; exit 0']] as const) {
      await lsof(script);
      const out = run();
      expect(out.checks.find((c: { code: string }) => c.code === "writer-possible"), name).toMatchObject({ ok: false });
      expect(out.ready, name).toBe(false);
    }
    await lsof('printf "p1\\nn/\\n"; exit 1'); wrong(w, w.recover(["apply", KEY], { PATH: `${shim}:${process.env.PATH}`, SLOTS_RUN_TEST_RECOVER_QUIET: "999" }));
    await lsof("exit 127"); wrong(w, w.recover(["apply", KEY], { PATH: `${shim}:${process.env.PATH}` }));
  });
  it("reads a very large lsof listing as a stream: tens of MB that name nothing of ours are an answer, and a hit at the end of it is found", async () => {
    const w = await ready(); const shim = join(w.root, "shim"); await mkdir(shim);
    const path = `${shim}:${process.env.PATH}`;
    const big = `perl -e 'print "p1\\n"; print "f3\\nn/usr/lib/x\\n" for 1..2000000'`;   // about 40 MB
    await writeFile(join(shim, "lsof"), `#!/bin/sh\n${big}\nexit 1\n`, { mode: 0o755 });
    expect(w.recover(["plan", KEY], { PATH: path }).out).toMatchObject({ ready: true });
    await writeFile(join(shim, "lsof"), `#!/bin/sh\n${big}\nprintf "p4242\\nf3\\nn${w.mirror()}/a.txt\\n"\nexit 1\n`, { mode: 0o755 });
    const r = w.recover(["apply", KEY], { PATH: path }); wrong(w, r); expect(r.out.detail).toContain("process 4242");
  });
  it("refuses a recent change of any kind, even when its modification time was set back, and accepts the same tree when it stayed quiet", async () => {
    const make = () => ready({ SLOTS_RUN_TEST_RECOVER_QUIET: "3" });
    const cases: [string, (w: World) => Promise<void>][] = [
      ["a file written", async w => { await writeFile(join(w.mirror(), "fresh.txt"), "f"); }],
      ["a file rewritten with its mtime set back (touch -t)", async w => { await writeFile(join(w.mirror(), "a.txt"), "changed"); await utimes(join(w.mirror(), "a.txt"), 946684800, 946684800); }],
      ["a directory entry created", async w => { await mkdir(join(w.mirror(), "sub", "newdir")); }],
      ["a file deleted", async w => { await rm(join(w.mirror(), "sub", "b.txt")); }],
      ["a result folder written", async w => { await writeFile(join(w.returns, TERM, "ret.2"), "q"); }],
      ["a marker stamped", async w => { await utimes(join(w.work, `${KEY}.unreturned.abc`), new Date(), new Date()); }],
    ];
    const worlds = await Promise.all([make(), ...cases.map(() => make())]);
    await sleep(4500);
    expect(worlds[0]!.recover(["plan", KEY]).out, "quiet control").toMatchObject({ ready: true });
    for (const [i, [name, change]] of cases.entries()) {
      const w = worlds[i + 1]!; await change(w); const before = await w.tree(skipLocks);
      const r = w.recover(["apply", KEY]); expect(r.out, name).toMatchObject({ result: "refused", code: "writer-possible" });
      expect(await w.tree(skipLocks), name).toBe(before); expect(await w.markers(), name).toHaveLength(1); expect(await exists(w.recovery), name).toBe(false);
    }
  }, 60_000);
  it("refuses more than 50 markers of one key before any copy, and says to recover by hand", async () => {
    const w = await world(); await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "n.txt"), "n"); });
    for (let i = 0; i < 51; i++) await w.marker(KEY, `m${String(i).padStart(2, "0")}`, TERM, SK);
    const before = await w.tree(r => r === "work" || r.endsWith(".flock"));
    for (const mode of ["plan", "apply"]) expect(w.recover([mode, KEY]).out, mode).toMatchObject({ result: "refused", code: "too-many-markers" });
    expect(w.recover(["apply", KEY]).out.detail).toContain("by hand"); expect(await w.tree(r => r === "work" || r.endsWith(".flock"))).toBe(before); expect(await exists(w.recovery)).toBe(false);
    await rm(join(w.work, `${KEY}.unreturned.m50`));
    expect(w.recover(["apply", KEY]).out).toMatchObject({ result: "applied", markersRemoved: expect.any(Array) });   // exactly 50 are handled
  });
  it("refuses when an already scanned baseline file is written during a slow scan, even if the write has aged past the quiet period by the first sample", async () => {
    const w = await ready({ SLOTS_RUN_TEST_RECOVER_QUIET: "3" });
    const a = join(w.mirror(), "a.txt"), before = await w.tree(skipLocks);
    // the file is unchanged against the baseline when the scan reads it; a descendant writes to it right after, then exits; the write is 4 s old at the first sample
    const r = w.recover(["apply", KEY], hook("AFTER_SCAN", `echo more >> '${a}'; sleep 4`));
    expect(r.out, JSON.stringify(r.out)).toMatchObject({ result: "refused", code: "writer-possible" }); expect(r.out.detail).toContain("changed");
    expect(await readFile(a, "utf8")).toBe("xmore\n");
    expect(await w.markers()).toHaveLength(1); expect(await exists(w.recovery)).toBe(false);
    void before;
  });
  it("needs a marker older than 2 hours when its run never stamped an end", async () => {
    const w = await world(); await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "n.txt"), "n"); });
    const p = await w.marker(KEY, "abc", TERM, "status=skipped\n");
    wrong(w, w.recover(["apply", KEY]));
    const old = new Date(Date.now() - 3 * 3600_000); await utimes(p, old, old);
    expect(w.recover(["apply", KEY]).out.result).toBe("applied");
  });
});

describe("no file leaves without a verified backup", () => {
  async function ready() {
    const w = await world();
    await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "n.txt"), "new"); });
    await w.marker(KEY, "abc", TERM, "status=skipped\nended=1\n", { "ret.1": "p" });
    return w;
  }
  const keptAll = async (w: World) => { expect(await w.markers()).toEqual([`${KEY}.unreturned.abc`]); expect(await readFile(join(w.mirror(), "n.txt"), "utf8")).toBe("new"); expect(await readFile(join(w.returns, TERM, "ret.1"), "utf8")).toBe("p"); };
  it("keeps marker and files when the recovery folder is a link or a file in the way", async () => {
    const w = await ready(); await mkdir(join(w.root, "elsewhere")); await symlink(join(w.root, "elsewhere"), w.recovery);
    expect(w.recover(["apply", KEY]).out).toMatchObject({ result: "refused", code: "backup-failed" }); await keptAll(w);
    expect(await readdir(join(w.root, "elsewhere"))).toEqual([]);
    await rm(w.recovery); await writeFile(w.recovery, "a file in the way");
    expect(w.recover(["apply", KEY]).out).toMatchObject({ result: "refused", code: "backup-failed" }); await keptAll(w);
  });
  it("keeps marker and files, names the folder and leaves its PARTIAL file when a copy is corrupted", async () => {
    const w = await ready();
    const r = w.recover(["apply", KEY], hook("AFTER_COPY", 'for f in "$HOME"/.bb-slots/recovery/*/mirror/*; do echo X >> "$f"; done')).out;
    expect(r).toMatchObject({ result: "refused", code: "backup-failed" }); schemaOk(r);
    const [bk] = await w.backups(); expect(r.backup).toBe(bk); expect(await exists(join(bk!, "PARTIAL"))).toBe(true); await keptAll(w);
  });
  it("treats a source that changed between plan and apply, or between copy and verification, as a writer, not as a copy error", async () => {
    const w = await ready();
    const first = w.recover(["apply", KEY], hook("AFTER_PLAN", `echo more >> '${join(w.mirror(), "n.txt")}'`)).out;
    expect(first).toMatchObject({ result: "refused", code: "writer-possible" }); await rm(w.recovery, { recursive: true, force: true });
    await writeFile(join(w.mirror(), "n.txt"), "new");
    const second = w.recover(["apply", KEY], hook("AFTER_COPY", `echo more >> '${join(w.mirror(), "n.txt")}'`)).out;
    expect(second).toMatchObject({ result: "refused", code: "writer-possible" });
    const [bk] = await w.backups(); expect(await exists(join(bk!, "PARTIAL"))).toBe(true);
    expect(await readFile(join(w.mirror(), "n.txt"), "utf8")).toBe("newmore\n"); expect(await w.markers()).toHaveLength(1);
  });
  it("starts the removal only with 30 s of its bound left: otherwise it refuses timeout-risk with a complete backup and every marker in place", async () => {
    const w = await ready();
    const r = w.recover(["apply", KEY], { SLOTS_RUN_TEST_RECOVER_BOUND: "31", ...hook("AFTER_COPY", "sleep 2") }).out;
    expect(r).toMatchObject({ result: "refused", code: "timeout-risk" }); schemaOk(r); expect(r.detail).toContain("nothing was removed");
    const [bk] = await w.backups(); expect(r.backup).toBe(bk); expect(await exists(join(bk!, "PARTIAL"))).toBe(false); await keptAll(w);
    expect(w.recover(["apply", KEY]).out.result).toBe("applied");   // the default bound leaves plenty
  });
  it("keeps a marker that was replaced between the backup and its removal", async () => {
    const w = await ready(); const p = join(w.work, `${KEY}.unreturned.abc`);
    const r = w.recover(["apply", KEY], hook("BEFORE_UNLINK", `rm -f '${p}'; printf 'attempt=term_abcdefghij\\nreturns=new\\n' > '${p}'`)).out;
    expect(r).toMatchObject({ result: "applied", markersRemoved: [], markersKept: ["abc"] });
    expect(await readFile(p, "utf8")).toBe("attempt=term_abcdefghij\nreturns=new\n");
    const [bk] = await w.backups(); expect(await exists(join(bk!, "PARTIAL"))).toBe(false);
  });
});

describe("space and size", () => {
  it("refuses no-space when the volume has less than the planned bytes plus 1 GiB, before any copy", async () => {
    const w = await world(); await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "n.txt"), "n"); }); await w.marker(KEY, "abc", TERM, "status=skipped\nended=1\n");
    const shim = join(w.root, "shim"); await mkdir(shim);
    await writeFile(join(shim, "df"), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/disk9s1 1000000000 1 $DF_KB 1% /"\n', { mode: 0o755 });
    const path = `${shim}:${process.env.PATH}`;
    const plan = w.recover(["plan", KEY], { PATH: path, DF_KB: "1048576" }).out;   // exactly 1 GiB free: less than planned + 1 GiB
    expect(plan.checks.find((c: { code: string }) => c.code === "no-space")).toMatchObject({ ok: false });
    expect(w.recover(["apply", KEY], { PATH: path, DF_KB: "1048576" }).out).toMatchObject({ result: "refused", code: "no-space" });
    expect(w.recover(["apply", KEY], { PATH: path, DF_KB: "1048700" }).out.result).toBe("applied");   // planned is far below 124 KiB more
  });
  it("refuses too-large before any copy when more than the limit would be saved", async () => {
    const w = await world(); await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "big.bin"), Buffer.alloc(5000, 1)); }); await w.marker(KEY, "abc", TERM, "status=skipped\nended=1\n");
    const r = w.recover(["apply", KEY], { SLOTS_RUN_TEST_RECOVER_MAX: "1000" }).out;
    expect(r).toMatchObject({ result: "refused", code: "too-large" }); expect(r.detail).toContain("by hand"); expect(r.detail).not.toContain("parts"); expect(await exists(w.recovery)).toBe(false); expect(await w.markers()).toHaveLength(1);
  });
});

describe("the list of old markers", () => {
  const AGE = 24 * 3600;
  const cases: [string, string | null, string | undefined, Record<string, string>, number, string, boolean][] = [
    ["none", TERM, "status=none\n", {}, 0, "none", false],
    ["packed with every part", TERM, "status=packed\nparts=2\ndel=1\n", { "ret.1": "a", "ret.2": "b", "ret.del": "d" }, 0, "packed", false],
    ["packed with a part missing", TERM, "status=packed\nparts=2\n", { "ret.1": "a" }, 0, "incomplete", true],
    ["packed with the deletion list missing", TERM, "status=packed\nparts=1\ndel=1\n", { "ret.1": "a" }, 0, "incomplete", true],
    ["packed with a bad part count", TERM, "status=packed\nparts=x\n", {}, 0, "unreadable", true],
    ["no result folder", TERM, undefined, {}, 0, "missing", true],
    ["no attempt", null, undefined, {}, 0, "missing", true],
    ["skipped", TERM, SK, {}, 0, "skipped", true],
    ["failed", TERM, "status=failed\n", {}, 0, "failed", true],
    ["a state nobody writes", TERM, "status=bad\n", {}, 0, "unknown", true],
    ["skipped but 7 d 23 h old", TERM, SK, {}, 7 * AGE + 23 * 3600, "skipped", true],
    ["skipped and 8 d 0 h 1 min old", TERM, SK, {}, 8 * AGE + 60, "skipped", false],
  ];
  it.each(cases)("%s", async (_n, attempt, meta, parts, ageSeconds, state, blocks) => {
    const w = await world(); await w.seed(KEY, { "a.txt": "x" });
    const p = await w.marker(KEY, "abc", attempt, meta, parts);
    if (ageSeconds) { const t = new Date(Date.now() - ageSeconds * 1000); await utimes(p, t, t); }
    const [m] = w.recover(["list"]).out.markers;
    expect(m).toMatchObject({ key: KEY, nonce: "abc", state, blocksRuns: blocks, expired: ageSeconds >= 8 * AGE });
    expect(Math.abs(m.ageSeconds - ageSeconds)).toBeLessThan(30);
  });
  it("shows a marker that is not a regular file as ignored and not blocking", async () => {
    const w = await world(); await mkdir(join(w.work, `${KEY}.unreturned.dir`));
    expect(w.recover(["list"]).out.markers).toMatchObject([{ nonce: "dir", state: "ignored", blocksRuns: false }]);
  });
  it("stays under the cap with a thousand markers: the first 200 are listed and the total is exact", async () => {
    const w = await world();
    await Promise.all(Array.from({ length: 1000 }, (_, i) => writeFile(join(w.work, `${i % 2 ? KEY : GIT_KEY}.unreturned.n${String(i).padStart(4, "0")}`), `attempt=${TERM}\n`)));
    const r = w.recover(["list"]);
    expect(r.out.total).toBe(1000); expect(r.out.markers).toHaveLength(RECOVER_LIST_MAX); expect(r.raw.length).toBeLessThan(64 * 1024); schemaOk(r.out);
    expect(mirrorRecoverOutputSchema.safeParse({ ...r.out, markers: [...r.out.markers, r.out.markers[0]] }).success).toBe(false);
  });
  it("keeps a plan under the cap in the worst case: 300 new and 40 deleted files with long names made of characters that JSON doubles, and 30 markers", async () => {
    const w = await world(); const nm = (i: number) => `${"\\".repeat(200)}${String(i).padStart(4, "0")}`;
    await w.seed(KEY, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [nm(1000 + i), "d"])), async m => {
      for (let i = 0; i < 40; i++) await rm(join(m, nm(1000 + i)));
      for (let i = 0; i < 300; i++) await writeFile(join(m, nm(i)), "n");
    });
    for (let i = 0; i < 30; i++) await w.marker(KEY, `n${i}`, TERM, SK);
    const r = w.recover(["plan", KEY]);
    expect(r.raw.length).toBeLessThan(64 * 1024); schemaOk(r.out);
    expect(r.out).toMatchObject({ pathsTruncated: true, deletedTruncated: true, markerCount: 30, changed: { count: 300 }, deleted: { count: 40 } }); expect(r.out.paths).toHaveLength(200);
  });
  it("lists nothing on a machine with no work folder", async () => {
    const w = await world(); await rm(w.work, { recursive: true });
    expect(w.recover(["list"]).out).toMatchObject({ result: "list", total: 0, markers: [] });
  });
});

describe("what no cleanup may touch", () => {
  it("leaves the recovery folder alone when the sweep and the reap of the runner run over a machine whose folders are old", async () => {
    const w = await world(); await w.seed(KEY, { "a.txt": "x" }, async m => { await writeFile(join(m, "n.txt"), "n"); }); await w.marker(KEY, "abc", TERM, "status=skipped\nended=1\n");
    expect(w.recover(["apply", KEY]).out.result).toBe("applied");
    const [bk] = await w.backups(); const old = new Date(Date.now() - 30 * 86400_000);
    for (const f of [bk!, join(bk!, "mirror", "n.txt")]) await utimes(f, old, old);
    const stray = join(w.recovery, "0000000000000000-20200101-000000-abcdef"); await mkdir(stray); await utimes(stray, old, old);
    expect(w.perl(["reap", w.work, "ffffffffffffffff", "1"]).status).toBe(0);
    expect(w.perl(["sweep", join(w.home, ".bb-slots", "tmp"), w.returns, "term_zzzzzzzzzz"]).status).toBe(0);
    expect(await exists(join(bk!, "mirror", "n.txt"))).toBe(true); expect(await exists(stray)).toBe(true);
    // a backup folder name is not a mirror key, a marker name or a result-folder name
    expect(/^[0-9a-f]{16}(?:-git)?$/.test(bk!.split("/").pop()!)).toBe(false); expect(/^term_[2-9a-kmnp-z]{10}$/.test(bk!.split("/").pop()!)).toBe(false);
  });
});

it("hands over only a strict, bounded output: an unknown field or an oversize string is refused", () => {
  const refused: MirrorRecoverOutput = { result: "refused", code: "busy", detail: "x", backup: null };
  expect(mirrorRecoverOutputSchema.safeParse(refused).success).toBe(true);
  expect(mirrorRecoverOutputSchema.safeParse({ ...refused, extra: 1 }).success).toBe(false);
  expect(mirrorRecoverOutputSchema.safeParse({ ...refused, detail: "x".repeat(401) }).success).toBe(false);
  expect(mirrorRecoverOutputSchema.safeParse({ ...refused, code: "other" }).success).toBe(false);
  expect(mirrorRecoverOutputSchema.safeParse({ result: "list", total: 1, markers: [{ key: "../x", nonce: "a", ageSeconds: 1, attempt: null, state: "none", expired: false, blocksRuns: false }] }).success).toBe(false);
});
