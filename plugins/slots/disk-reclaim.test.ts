import { describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReclaim, reclaimDisk, runReclaim, type ReclaimRun } from "./disk-reclaim.js";
import { slotsHostContract } from "./host-contract.js";
import { metrics } from "./runtime.js";

const exists = (p: string) => stat(p).then(() => true, () => false);
describe("the disk reading in the sample", () => {
  it("rides along with memory and load without making either fail", async () => {
    const reading = await metrics();
    expect(reading.memFreePct).toBeGreaterThanOrEqual(0); expect(reading.load1).toBeGreaterThanOrEqual(0);
    expect(reading.diskFreeBytes === null || Number.isSafeInteger(reading.diskFreeBytes)).toBe(true);
  });
});

describe("the reclaim method", () => {
  it("is in the host contract with a strict input that carries only the number, and a strict output", () => {
    const method = slotsHostContract.reclaimDisk;
    const input = (method.input as unknown as { safeParse: (v: unknown) => { success: boolean } }), output = (method.output as unknown as { safeParse: (v: unknown) => { success: boolean } });
    expect(input.safeParse({ minFreeBytes: 20_000_000_000 }).success).toBe(true);
    // no executable text can be handed over: a script, a command or any other field is refused
    for (const bad of [{}, { minFreeBytes: 0 }, { minFreeBytes: 1.5 }, { minFreeBytes: 5, script: "#!/bin/sh\nid\n" }, { minFreeBytes: 5, command: "id" }, { minFreeBytes: 5, extra: 1 }]) expect(input.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(output.safeParse({ result: "ok", removed: 2, freedBytes: 10 }).success).toBe(true);
    expect(output.safeParse({ result: "ok", removed: 0, freedBytes: 10, freeBefore: 1, freeAfter: 11 }).success).toBe(true);
    for (const bad of [{ result: "ok", removed: 2 }, { result: "gone", removed: 2, freedBytes: 1 }, { result: "ok", removed: -1, freedBytes: 1 }]) expect(output.safeParse(bad).success).toBe(false);
  });
  it("accepts exactly one strict line and converts kilobytes to bytes", () => {
    expect(parseReclaim("ok 3 2048\n")).toEqual({ result: "ok", removed: 3, freedBytes: 2_097_152 });
    expect(parseReclaim("failed 0 0")).toEqual({ result: "failed", removed: 0, freedBytes: 0 });
    expect(parseReclaim("skipped-df 0 0")).toEqual({ result: "skipped-df", removed: 0, freedBytes: 0 });
    expect(parseReclaim("ok 0 2048 1 2049\n")).toEqual({ result: "ok", removed: 0, freedBytes: 2_097_152, freeBefore: 1024, freeAfter: 2_098_176 });
    for (const bad of ["", "ok 3\n", "done 3 4\n", "ok -3 4\n", "ok 3 4\nok 3 4\n", " ok 3 4\n", "ok 3 4 5\n", "error\nok 3 4\n", "ok 1234567890 1\n", "reclaim ok 3 4\n"]) expect(parseReclaim(bad), JSON.stringify(bad)).toBeNull();
  });
  it("turns a bad line, a failing exit, a thrown run and a timeout into `failed`, and passes a good answer through", async () => {
    const run = (answer: Awaited<ReturnType<ReclaimRun>> | Error): ReclaimRun => async () => { if (answer instanceof Error) throw answer; return answer; };
    const failed = { result: "failed", removed: 0, freedBytes: 0 };
    expect(await reclaimDisk(5, run({ code: 0, stdout: "ok 1 10\n" }))).toEqual({ result: "ok", removed: 1, freedBytes: 10_240 });
    expect(await reclaimDisk(5, run({ code: 1, stdout: "ok 1 10\n" }))).toEqual(failed);
    expect(await reclaimDisk(5, run({ code: 0, stdout: "something else\n" }))).toEqual(failed);
    expect(await reclaimDisk(5, run({ code: null, stdout: "" }))).toEqual(failed);
    expect(await reclaimDisk(5, run(new Error("spawn failed")))).toEqual(failed);
  });
  it("runs the bundled cleanup on the work folder of this machine, and ends it at the deadline", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-reclaim-")));
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH, DF_KB: process.env.DF_KB, DF_MODE: process.env.DF_MODE };
    try {
      const work = join(dir, ".bb-slots", "work"), shim = join(dir, "shim");
      await mkdir(work, { recursive: true }); await mkdir(shim);
      await writeFile(join(shim, "df"), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/x 1000000000 1 $DF_KB 1% /"\n'); await chmod(join(shim, "df"), 0o755);
      const old = join(work, "0123456789abcdef"); await mkdir(old); const t = Date.now() / 1000 - 9 * 86400; await utimes(old, t, t);
      Object.assign(process.env, { HOME: dir, PATH: `${shim}:${process.env.PATH}`, DF_KB: "1000" });
      expect(await reclaimDisk(10_000_000_000)).toEqual({ result: "ok", removed: 1, freedBytes: 0 });
      expect(await exists(old)).toBe(false);
      expect(await runReclaim(10_000_000_000, 1)).toEqual({ code: null, stdout: "" });
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("clears the Slots Go cache before any mirror, takes only as many mirrors as it needs, and never touches the caches of the user", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-reclaim-")));
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH, DF_CACHE: process.env.DF_CACHE, DF_ALSO: process.env.DF_ALSO };
    try {
      const work = join(dir, ".bb-slots", "work"), shim = join(dir, "shim"), cache = join(work, ".gocache");
      await mkdir(shim);
      // df is short of space while the Slots cache, or the mirror named by DF_ALSO, is there
      await writeFile(join(shim, "df"), '#!/bin/sh\nif [ -d "$DF_CACHE" ]; then free=1000; elif [ -n "$DF_ALSO" ] && [ -d "$DF_ALSO" ]; then free=1000; else free=80000000; fi\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/x 1000000000 1 $free 1% /"\n'); await chmod(join(shim, "df"), 0o755);
      const users = ["Library/Caches/go-build/00/a", ".cache/go-build/00/a", "go/pkg/mod/example.test/a"].map(f => join(dir, f));
      for (const f of users) { await mkdir(join(f, ".."), { recursive: true }); await writeFile(f, "x"); }
      const mirror = async (key: string, days: number) => { const p = join(work, key); await mkdir(p, { recursive: true }); const t = Date.now() / 1000 - days * 86400; await utimes(p, t, t); return p; };
      const fill = async () => { await mkdir(join(cache, "00"), { recursive: true }); await writeFile(join(cache, "00", "a"), "x"); };
      const cleared = { result: "ok", freedBytes: (80_000_000 - 1000) * 1024, freeBefore: 1000 * 1024, freeAfter: 80_000_000 * 1024 };
      Object.assign(process.env, { HOME: dir, PATH: `${shim}:${process.env.PATH}`, DF_CACHE: cache, DF_ALSO: "" });

      await fill();
      const old = await mirror("0123456789abcdef", 9), recent = await mirror("fedcba9876543210", 1);
      expect(await reclaimDisk(10_000_000_000)).toEqual({ ...cleared, removed: 0 });
      expect(await exists(cache)).toBe(false); expect(await exists(old)).toBe(true); expect(await exists(recent)).toBe(true);
      for (const f of users) expect(await exists(f), f).toBe(true);

      await fill();
      const older = await mirror("1111aaaa2222bbbb", 10);
      process.env.DF_ALSO = older;
      expect(await reclaimDisk(10_000_000_000)).toEqual({ ...cleared, removed: 1 });
      expect(await exists(cache)).toBe(false); expect(await exists(older)).toBe(false); expect(await exists(old)).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
