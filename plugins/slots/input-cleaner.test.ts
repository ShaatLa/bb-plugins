import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink, readdir, readFile, stat } from "node:fs/promises";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cleanInput } from "./input-cleaner.js";

const dirs: string[] = [], holders: ChildProcess[] = [];
afterEach(async () => { for (const holder of holders.splice(0)) holder.kill("SIGKILL"); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function home() {
  const dir = await mkdtemp(join(tmpdir(), "slots-clean-")); dirs.push(dir);
  const root = join(dir, ".bb-slots", "input-staging");
  await mkdir(root, { recursive: true });
  const copy = async (use: string, owner: string | null = `use=${use}\nlease=lease-1\n`, files: Record<string, string> = { "in/0/a.txt": "a" }) => {
    await mkdir(join(root, use), { recursive: true });
    await writeFile(join(root, `${use}.lock`), "");
    if (owner !== null) await writeFile(join(root, use, "owner"), owner);
    for (const [name, text] of Object.entries(files)) { await mkdir(join(root, use, name, ".."), { recursive: true }); await writeFile(join(root, use, name), text); }
  };
  return { dir, root, copy };
}
const exists = (p: string) => stat(p).then(() => true, () => false);
/** Holds the use's flock the way the runner and its command do, until killed. */
async function hold(root: string, use: string) {
  const child = spawn("perl", ["-e", 'use Fcntl ":flock"; $| = 1; open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; print "held\\n"; sleep 60', join(root, `${use}.lock`)], { stdio: ["ignore", "pipe", "inherit"] });
  holders.push(child);
  await new Promise<void>(resolve => child.stdout!.once("data", () => resolve()));
  return child;
}

it("removes a copy, leaves a fence in its lock, then reports an absent one as done", async () => {
  const h = await home(); await h.copy("use-1");
  expect(await cleanInput("use-1", h.dir)).toBe("removed");
  expect(await readdir(h.root)).toEqual(["use-1.lock"]);
  expect(await readFile(join(h.root, "use-1.lock"), "utf8")).toBe("done\n");
  expect(await cleanInput("use-1", h.dir)).toBe("absent");
});

// A cleaner that runs before the runner started finds nothing; the fence it leaves is what stops the runner from staging afterwards.
it("fences a use even when nothing was staged yet, with a missing staging root too", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slots-clean-")); dirs.push(dir);
  expect(await cleanInput("use-1", dir)).toBe("absent");
  const lock = join(dir, ".bb-slots", "input-staging", "use-1.lock");
  expect(await readFile(lock, "utf8")).toBe("done\n");
  expect(await readdir(join(dir, ".bb-slots", "input-staging"))).toEqual(["use-1.lock"]);
  expect((await stat(lock)).mode & 0o777).toBe(0o600);
});

/** The runner's lock step (`PL lock 8 <path>`), taken from the wrapper: exit 0 free, 3 fenced, 1 replaced or unusable. */
async function runnerLock(prepare: string) {
  const script = (await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8")).match(/\nPL=\x27\n([\s\S]*?)\n\x27\n/)![1];
  const { status } = spawnSync("sh", ["-c", `${prepare}\nperl -e "$PL" lock 8 "$LOCK"; exit $?`], { env: { ...process.env, PL: script }, encoding: "utf8" });
  return status;
}
it("the runner's lock step stops on a fence, a replaced lock file and a link, and passes a fresh one", async () => {
  const h = await home(); const lock = join(h.root, "use-1.lock");
  const env = (body: string) => `LOCK=${lock}; export LOCK\n${body}`;
  expect(await runnerLock(env(`: >>"$LOCK"; exec 8>>"$LOCK"`))).toBe(0);
  await rm(lock);
  expect(await runnerLock(env(`echo done >"$LOCK"; exec 8>>"$LOCK"`))).toBe(3);
  await rm(lock);
  expect(await runnerLock(env(`: >>"$LOCK"; exec 8>>"$LOCK"; rm "$LOCK"; : >"$LOCK"`))).toBe(1); // replaced after it was opened
  await rm(lock);
  expect(await runnerLock(env(`: >>"$LOCK"; exec 8>>"$LOCK"; rm "$LOCK"; ln -s /etc/hosts "$LOCK"`))).toBe(1);
  await rm(lock);
  expect(await runnerLock(env(`: >>"$LOCK"; exec 8>>"$LOCK"; rm "$LOCK"`))).toBe(1); // unlinked
});

it("never removes a copy while something holds its lock, and keeps the neighbour", async () => {
  const h = await home(); await h.copy("use-1"); await h.copy("use-2");
  await hold(h.root, "use-1");
  expect(await cleanInput("use-1", h.dir)).toBe("locked");
  expect(await exists(join(h.root, "use-1", "in/0/a.txt"))).toBe(true);
  expect(await cleanInput("use-3", h.dir)).toBe("absent");
  expect(await readdir(h.root)).toEqual(["use-1", "use-1.lock", "use-2", "use-2.lock", "use-3.lock"]);
  holders.pop()!.kill("SIGKILL"); await new Promise(resolve => setTimeout(resolve, 200));
  expect(await cleanInput("use-1", h.dir)).toBe("removed");
  expect(await exists(join(h.root, "use-2", "in/0/a.txt"))).toBe(true);
});

it("removes a copy that crashed before its owner file or manifest, and one that crashed after", async () => {
  const h = await home();
  await h.copy("use-1", null, {});                       // killed after mkdir, before the owner file
  await h.copy("use-2", "use=use-2\nlease=lease-1\n", {}); // owner written, nothing unpacked
  await h.copy("use-3", "use=use-3\nlease=lease-1\n", { "in/0/a.txt": "a", "manifest": "x" }); // fully staged
  await h.copy("use-4", null, { "owner.tmp": "half" });
  for (const use of ["use-1", "use-2", "use-3", "use-4"]) expect(await cleanInput(use, h.dir), use).toBe("removed");
  expect(await readdir(h.root)).toEqual(["use-1.lock", "use-2.lock", "use-3.lock", "use-4.lock"]);
});

it("keeps a directory whose owner is not proven", async () => {
  const h = await home();
  await h.copy("use-1", "use=use-9\nlease=lease-1\n");  // names another use
  await h.copy("use-2", null, { "in/0/a.txt": "a" });   // data without an owner file
  expect(await cleanInput("use-1", h.dir)).toBe("owner-unconfirmed");
  expect(await cleanInput("use-2", h.dir)).toBe("owner-unconfirmed");
  expect(await exists(join(h.root, "use-1", "in/0/a.txt"))).toBe(true);
  expect(await exists(join(h.root, "use-2", "in/0/a.txt"))).toBe(true);
});

it("does not follow a link: not at the use folder, the lock, the root or the base", async () => {
  const h = await home();
  const outside = join(h.dir, "outside"); await mkdir(outside); await writeFile(join(outside, "keep.txt"), "k");
  await symlink(outside, join(h.root, "use-1")); await writeFile(join(h.root, "use-1.lock"), "");
  expect(await cleanInput("use-1", h.dir)).toBe("unsafe-path");
  await rm(join(h.root, "use-1"));
  await mkdir(join(h.root, "use-2")); await symlink(join(outside, "keep.txt"), join(h.root, "use-2", "owner"));
  await writeFile(join(h.root, "use-2.lock"), "");
  expect(await cleanInput("use-2", h.dir)).toBe("unsafe-path");
  await rm(join(h.root, "use-2.lock")); await mkdir(join(h.root, "use-3")); await symlink(join(outside, "keep.txt"), join(h.root, "use-3.lock"));
  expect(await cleanInput("use-3", h.dir)).toBe("unsafe-path");
  const linked = await mkdtemp(join(tmpdir(), "slots-clean-")); dirs.push(linked);
  await mkdir(join(linked, "real", "input-staging", "use-1"), { recursive: true }); await symlink(join(linked, "real"), join(linked, ".bb-slots"));
  expect(await cleanInput("use-1", linked)).toBe("unsafe-path");
  expect(await exists(join(outside, "keep.txt"))).toBe(true);
  expect(await exists(join(linked, "real", "input-staging", "use-1"))).toBe(true);
});

it("rejects an id that is not a use id", async () => {
  const h = await home(); await h.copy("use-1");
  for (const bad of ["../use-1", "use-1/..", "use-", "x", "use-1;rm"]) expect(await cleanInput(bad, h.dir), bad).toBe("error");
  expect(await exists(join(h.root, "use-1"))).toBe(true);
});
