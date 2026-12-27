import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProcTable, realDeps, snapshot, type HostDeps } from "./orphans-host.js";
import { parseStart, type Proof } from "./orphans.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
const NOW = Date.parse("2026-12-08T10:05:00Z");
const L = (s: number) => `Tue Dec 8 10:0${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} 2026`;
type R = [pid: number, ppid: number, pgid: number, start: string];
const REG = "reg-" + "a".repeat(24), OTHER = "reg-" + "b".repeat(24);

const ask = (over: Partial<{ regIds: string[]; peerRegIds: string[]; pgids: number[]; launcherPids: number[] }> = {}) => ({ regIds: [REG], peerRegIds: [], pgids: [], launcherPids: [], ...over });

async function host(rows: R[], proofs: Partial<Proof>[] = [], platform: NodeJS.Platform = "other" as NodeJS.Platform, lsof = "") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "slots-host-"))); dirs.push(root);
  const proofDir = join(root, "runs"); await mkdir(proofDir);
  const state = { rows, clock: NOW };
  const deps: HostDeps = {
    exec: async file => file === "lsof" ? lsof : state.rows.map(r => `${r[0]} ${r[1]} ${r[2]} s1 ${r[3]}`).join("\n"),
    now: () => state.clock, uid: 501, selfPid: 9002, platform, proofDir, fs: { readFile },
  };
  for (const p of proofs) {
    const full = { regId: REG, uid: 501, leaderPid: 100, leaderStart: L(10), pgid: 100, launcherPid: 50, launcherStart: L(5), createdAt: NOW - 60_000, ...p };
    await writeFile(join(proofDir, `${full.regId}.json`), JSON.stringify(full));
  }
  return { deps, state, root, proofDir };
}
const GROUP: R[] = [[100, 50, 100, L(10)], [101, 100, 100, L(11)]];
const base: R[] = [[1, 0, 1, L(0)], [9000, 1, 9000, L(1)], [9001, 9000, 9001, L(2)], [9002, 9001, 9001, L(3)], [50, 1, 50, L(5)], ...GROUP, [300, 1, 300, L(20)]];

describe("process table", () => {
  it("parses pid, ppid, pgid, session and start; rejects anything else", () => {
    expect(parseProcTable(`  100  50 100 s1 ${L(10)}\n`)).toEqual([{ pid: 100, ppid: 50, pgid: 100, sess: "s1", start: L(10).replace(/\s+/g, " "), startedAt: Date.UTC(2026, 11, 8, 10, 0, 10) }]);
    expect(() => parseProcTable("garbage")).toThrow();
  });
  it("returns only the registered run's groups, its descendants, the launcher and the host chain, never the rest", async () => {
    const h = await host([...base, [400, 100, 400, L(30)], [401, 400, 400, L(31)]], [{}]);
    const snap = await snapshot(h.deps, ask());
    expect(snap.complete).toBe(true);
    expect(snap.rows.map(r => r.pid).sort((a, b) => a - b)).toEqual([50, 100, 101, 400, 401, 9000, 9001, 9002]);
    expect(snap.selfChain).toEqual([9002, 9001, 9000]);
    expect(snap.proofs.map(p => p.regId)).toEqual([REG]);
  });
  it("keeps the survivors a canceled run's supervisor listed, by identity and with their groups, though their parent is gone", async () => {
    const survivors = [{ pgid: 500, members: [{ pid: 500, start: L(30) }] }, { pgid: 600, members: [{ pid: 600, start: L(40) }] }];
    const h = await host([...base, [500, 1, 500, L(30)], [501, 500, 500, L(31)], [600, 1, 600, L(32)]], [{ survivors }]);
    const snap = await snapshot(h.deps, ask());
    expect(snap.rows.map(r => r.pid).sort((a, b) => a - b)).toEqual([50, 100, 101, 500, 501, 9000, 9001, 9002]);
    expect(snap.proofs[0]!.survivors).toEqual(survivors);
  });
  it("is incomplete when ps fails", async () => {
    const h = await host(base, [{}]); h.deps.exec = async () => { throw new Error("ps failed"); };
    expect(await snapshot(h.deps, ask())).toMatchObject({ complete: false, rows: [] });
  });
  it("drops a proof that is malformed or named for another registration", async () => {
    const h = await host(base, [{}]);
    await writeFile(join(h.proofDir, `${OTHER}.json`), JSON.stringify({ regId: REG, uid: 501 }));
    await writeFile(join(h.proofDir, `reg-${"c".repeat(24)}.json`), "{not json");
    expect((await snapshot(h.deps, ask())).proofs.map(p => p.regId)).toEqual([REG]);
  });
  it("tells an absent proof file from an unreadable, malformed or stale one", async () => {
    const h = await host(base, [{}]);
    const C = "reg-" + "c".repeat(24), D = "reg-" + "d".repeat(24), E = "reg-" + "e".repeat(24), F = "reg-" + "f".repeat(24);
    await writeFile(join(h.proofDir, `${C}.json`), "{not json");
    await writeFile(join(h.proofDir, `${D}.json`), JSON.stringify({ regId: D, uid: 501, leaderPid: 100, leaderStart: L(10), pgid: 100, launcherPid: 50, launcherStart: L(5), createdAt: NOW - 9 * 86_400_000 }));
    const real = h.deps.fs.readFile;
    h.deps.fs = { readFile: (async (path: string, ...rest: unknown[]) => { if (String(path).endsWith(`${E}.json`)) throw Object.assign(new Error("denied"), { code: "EACCES" }); return (real as any)(path, ...rest); }) as typeof readFile };
    const snap = await snapshot(h.deps, ask({ regIds: [REG, OTHER, C, D, E, F] }));
    expect(Object.fromEntries(snap.proofStates!.map(p => [p.regId, p.state]))).toEqual({ [REG]: "ok", [OTHER]: "missing", [C]: "invalid", [D]: "invalid", [E]: "unreadable", [F]: "missing" });
    expect(snap.proofs.map(p => p.regId)).toEqual([REG]);
  });
  it("stays complete however many historical proof files exist, and probes only the ids asked for", async () => {
    const h = await host(base, [{}]);
    for (let i = 0; i < 600; i++) await writeFile(join(h.proofDir, `reg-${String(i).padStart(24, "0")}.json`), JSON.stringify({ regId: `reg-${String(i).padStart(24, "0")}`, uid: 501, leaderPid: 100, leaderStart: L(10), pgid: 100, launcherPid: 50, launcherStart: L(5), createdAt: NOW - 60_000 }));
    const snap = await snapshot(h.deps, ask());
    expect(snap.complete).toBe(true);
    expect(snap.proofs.map(p => p.regId)).toEqual([REG]);
  });
  it("lets a malformed proof invalidate only its own run: strict schema applied per file", async () => {
    const h = await host(base, [{}]);
    const bad = (extra: object) => JSON.stringify({ regId: OTHER, uid: 501, leaderPid: 100, leaderStart: L(10), pgid: 100, launcherPid: 50, launcherStart: L(5), createdAt: NOW - 60_000, ...extra });
    for (const extra of [{ extra: 1 }, { pgid: -4 }, { leaderStart: "x".repeat(41) }, { leaderStart: "not a date" }]) {
      await writeFile(join(h.proofDir, `${OTHER}.json`), bad(extra));
      const snap = await snapshot(h.deps, ask({ peerRegIds: [OTHER] }));
      expect(snap).toMatchObject({ complete: true });
      expect(snap.proofs.map(p => p.regId)).toEqual([REG]);
    }
    await writeFile(join(h.proofDir, `${OTHER}.json`), bad({}));
    expect((await snapshot(h.deps, ask({ peerRegIds: [OTHER] }))).proofs.map(p => p.regId)).toEqual([REG, OTHER]);
  });
  it("never reads outside the proof directory for a malformed id", async () => {
    const h = await host(base, [{}]);
    expect((await snapshot(h.deps, ask({ peerRegIds: ["../" + REG, "reg-x"] }))).proofs.map(p => p.regId)).toEqual([REG]);
  });
  it("looks up the launcher on its own, after the closure, without its group or its other members", async () => {
    const rows: R[] = [...base, [40, 1, 40, L(4)], [41, 40, 40, L(6)]];
    rows[rows.findIndex(r => r[0] === 50)] = [50, 40, 40, L(5)];
    const h = await host(rows, [{}]);
    const withProof = await snapshot(h.deps, ask({ launcherPids: [50] }));
    expect(withProof.rows.map(r => r.pid).sort((a, b) => a - b)).toEqual([50, 100, 101, 9000, 9001, 9002]);
    // The proof file is gone: the bound run still names its launcher, and the group is asked for by pgid.
    await rm(join(h.proofDir, `${REG}.json`));
    const without = await snapshot(h.deps, ask({ regIds: [], pgids: [100], launcherPids: [50] }));
    expect(without.rows.map(r => r.pid).sort((a, b) => a - b)).toEqual([50, 100, 101, 9000, 9001, 9002]);
  });
  it("reads start times as UTC in any zone and asks ps in UTC", async () => {
    const zone = process.env.TZ;
    try {
      for (const tz of ["Asia/Kolkata", "America/Los_Angeles", "UTC"]) {
        process.env.TZ = tz;
        expect(parseStart("Tue Dec  8 10:00:10 2026")).toBe(Date.UTC(2026, 11, 8, 10, 0, 10));
        expect(parseProcTable(`100 50 100 s1 ${L(10)}`)[0]!.startedAt).toBe(Date.UTC(2026, 11, 8, 10, 0, 10));
      }
    } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
    expect((await realDeps().exec("sh", ["-c", "printf %s \"$TZ\""])).trim()).toBe("UTC");
  });
  it("reads the working directory of requested groups too, and drops one over the size cap", async () => {
    const rows: R[] = [...base, [400, 1, 400, L(30)], [401, 400, 400, L(31)]];
    const lsof = `p100\nn/work/a\np101\nn/${"x".repeat(1100)}\np400\nn/work/observed\np401\nn/work/observed/sub\n`;
    const h = await host(rows, [{}], "darwin", lsof);
    const snap = await snapshot(h.deps, ask({ pgids: [400] }));
    expect(snap.cwdKnown).toBe(true);
    const cwd = new Map(snap.rows.map(r => [r.pid, r.cwd]));
    expect([cwd.get(100), cwd.get(101), cwd.get(400), cwd.get(401)]).toEqual(["/work/a", undefined, "/work/observed", "/work/observed/sub"]);
  });
});

describe("several runs in one request", () => {
  it("caps the working directories per group, so an earlier large group leaves a later one its share", async () => {
    const large: R[] = Array.from({ length: 130 }, (_, i): R => [100 + i, i ? 100 : 50, 100, L(10)]);
    const small: R[] = [[400, 50, 400, L(20)], [401, 400, 400, L(21)]];
    const rows = [...base.filter(r => r[2] !== 100 && r[0] !== 300), ...large, ...small];
    const h = await host(rows, [{}, { regId: OTHER, leaderPid: 400, pgid: 400, leaderStart: L(20) }], "darwin", rows.map(r => `p${r[0]}\nfcwd\nn/work`).join("\n"));
    const known = async (regIds: string[]) => { const snap = await snapshot(h.deps, ask({ regIds })); return [100, 400].map(pgid => snap.rows.filter(r => r.pgid === pgid && r.cwd).length); };
    expect(await known([REG])).toEqual([64, 0]);
    expect(await known([OTHER])).toEqual([0, 2]);
    expect(await known([REG, OTHER])).toEqual([64, 2]);
  });
});

describe("read only", () => {
  it("leaves every file of the proof directory in place, even an old one, and ignores it", async () => {
    const h = await host(base, [{}, { regId: OTHER, createdAt: NOW - 9 * 86_400_000 }]);
    const snap = await snapshot(h.deps, ask({ regIds: [REG, OTHER] }));
    expect(snap.proofs.map(p => p.regId)).toEqual([REG]);
    expect((await readdir(h.proofDir)).sort()).toEqual([`${REG}.json`, `${OTHER}.json`].sort());
  });
  it("exposes no signal or cleanup surface", async () => {
    const mod = await import("./orphans-host.js");
    expect(Object.keys(mod).sort()).toEqual(["CWD_CAP", "CWD_MAX", "PROOF_CAP", "PROOF_KEEP_MS", "ROW_CAP", "parseProcTable", "readProofs", "realDeps", "selfChain", "snapshot"]);
    expect(Object.keys((await import("./host-contract.js")).slotsHostContract)).not.toContain("procSignal");
  });
});
