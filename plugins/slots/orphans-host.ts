// Orphan sweep, host side: runs on the machine that owns the processes. Read only: the process table of this user and the
// launcher's proof files. It signals nothing and deletes nothing.
import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseLsofCwd } from "./watch-collector.js";
import { proofSchema } from "./host-contract.js";
import { CWD_CAP, REG_ID, parseStart, type ProcRow, type ProcSnapshot, type Proof, type ProofState } from "./orphans.js";

export { CWD_CAP };
export const ROW_CAP = 3000, PROOF_CAP = 64, PROOF_KEEP_MS = 8 * 86_400_000, CWD_MAX = 1024;
export interface HostDeps {
  exec: (file: string, args: string[]) => Promise<string>;
  now: () => number; uid: number; selfPid: number; platform: NodeJS.Platform;
  proofDir: string;
  fs: { readFile: typeof readFile };
}
export function realDeps(): HostDeps {
  const run = promisify(execFile);
  return {
    exec: async (file, args) => (await run(file, args, { timeout: 3000, maxBuffer: 8 << 20, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } })).stdout,
    now: Date.now, uid: process.getuid!(), selfPid: process.pid, platform: process.platform,
    proofDir: join(homedir(), ".bb-slots", "runs"),
    fs: { readFile },
  };
}

export function parseProcTable(text: string): ProcRow[] {
  return text.split("\n").filter(l => l.trim()).map(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})$/);
    if (!m) throw new Error("Invalid ps output");
    const startedAt = parseStart(m[5]);
    if (!Number.isFinite(startedAt)) throw new Error("Invalid process start time");
    return { pid: +m[1], ppid: +m[2], pgid: +m[3], start: m[5].replace(/\s+/g, " "), startedAt, sess: m[4] };
  });
}
const readTable = async (d: HostDeps) => parseProcTable(await d.exec("ps", ["-U", String(d.uid), "-o", "pid=,ppid=,pgid=,sess=,lstart="]));
/** The host process and its ancestors: the probe itself and whatever runs it (BB, a daemon) are never a target. */
export function selfChain(rows: ProcRow[], selfPid: number): number[] {
  const byPid = new Map(rows.map(r => [r.pid, r])), chain: number[] = [];
  for (let pid = selfPid; pid > 1 && !chain.includes(pid) && chain.length < 32;) { chain.push(pid); const r = byPid.get(pid); if (!r) break; pid = r.ppid; }
  return chain;
}
/** Reads only the proofs asked for, each against the shared strict schema: one malformed or old file costs only its own run, and the number of files on disk never matters. A failed read is told apart from an absent file. */
export async function readProofs(d: HostDeps, regIds: string[]): Promise<{ proofs: Proof[]; states: { regId: string; state: ProofState }[] }> {
  const proofs: Proof[] = [], states: { regId: string; state: ProofState }[] = [];
  for (const regId of regIds.filter(id => REG_ID.test(id)).slice(0, PROOF_CAP)) {
    let text: string;
    try { text = await d.fs.readFile(join(d.proofDir, `${regId}.json`), "utf8"); }
    catch (error) { const code = (error as NodeJS.ErrnoException).code; states.push({ regId, state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable" }); continue; }
    let parsed: ReturnType<typeof proofSchema.safeParse>;
    try { parsed = proofSchema.safeParse(JSON.parse(text)); } catch { states.push({ regId, state: "invalid" }); continue; }
    // Old evidence is ignored; nothing is deleted.
    if (!parsed.success || parsed.data.regId !== regId || d.now() - parsed.data.createdAt > PROOF_KEEP_MS || !Number.isFinite(parseStart(parsed.data.leaderStart))) { states.push({ regId, state: "invalid" }); continue; }
    proofs.push(parsed.data); states.push({ regId, state: "ok" });
  }
  return { proofs, states };
}

export async function snapshot(d: HostDeps, input: { regIds: string[]; peerRegIds: string[]; pgids: number[]; launcherPids: number[] }): Promise<ProcSnapshot & { cwdKnown: boolean }> {
  const at = d.now();
  const empty = { at, uid: d.uid, complete: false, selfChain: [], rows: [], proofs: [], cwdKnown: false };
  let all: ProcRow[];
  try { all = await readTable(d); } catch { return empty; }
  const { proofs: wanted, states } = await readProofs(d, input.regIds);
  const peers = (await readProofs(d, input.peerRegIds.filter(id => !input.regIds.includes(id)))).proofs;
  const chain = selfChain(all, d.selfPid);
  const chainPgids = new Set(all.filter(r => chain.includes(r.pid)).map(r => r.pgid));
  const keepPgids = new Set<number>([...wanted.map(p => p.pgid), ...input.pgids]);
  const seedPids = new Set<number>(wanted.map(p => p.leaderPid));
  const kept = new Set<number>();
  // Processes a canceled run's supervisor listed: found by identity, for their parent may be gone.
  const survivors = wanted.flatMap(p => p.survivors ?? []);
  const listed = new Set(survivors.flatMap(s => s.members.map(m => `${m.pid} ${m.start}`)));
  for (const r of all) if (listed.has(`${r.pid} ${r.start}`)) kept.add(r.pid);
  // The run's groups, everything descending from them and the whole group of each descendant (not the host's own).
  for (let again = true, round = 0; again && round < 8; round++) {
    again = false;
    for (const r of all) if (!kept.has(r.pid) && (keepPgids.has(r.pgid) || seedPids.has(r.pid) || kept.has(r.ppid))) { kept.add(r.pid); again = true; }
    for (const r of all) if (kept.has(r.pid) && r.pgid > 1 && !keepPgids.has(r.pgid) && !chainPgids.has(r.pgid)) { keepPgids.add(r.pgid); again = true; }
  }
  // The launchers are looked up on their own, after the closure: their own group and descendants are not the run's.
  const launchers = new Set<number>([...input.launcherPids, ...wanted.map(p => p.launcherPid)]);
  for (const r of all) if (launchers.has(r.pid)) kept.add(r.pid);
  for (const pid of chain) kept.add(pid);
  const rows = all.filter(r => kept.has(r.pid));
  const ok = rows.length <= ROW_CAP;
  let cwdKnown = false;
  if (ok) {
    const groups = new Set<number>([...wanted.map(p => p.pgid), ...input.pgids, ...survivors.map(s => s.pgid)]);
    // One run: the first CWD_CAP processes of its groups. Several: that many of every group, so no group takes another's share; the server cuts each run's own selection from them.
    const taken = new Map<number, number>();
    const target = input.regIds.length > 1
      ? rows.filter(r => { if (!groups.has(r.pgid)) return false; const n = (taken.get(r.pgid) ?? 0) + 1; taken.set(r.pgid, n); return n <= CWD_CAP; })
      : rows.filter(r => groups.has(r.pgid)).slice(0, CWD_CAP);
    try {
      if (target.length && d.platform === "darwin") {
        const map = parseLsofCwd(await d.exec("lsof", ["-n", "-P", "-b", "-w", "-a", "-d", "cwd", "-Fpn", "-p", target.map(r => r.pid).join(",")]));
        for (const r of target) { const c = map.get(r.pid); if (c && c.length <= CWD_MAX) r.cwd = c; }
        cwdKnown = true;
      } else if (target.length && d.platform === "linux") {
        await Promise.all(target.map(async r => { try { const c = await readLink(r.pid); if (c.length <= CWD_MAX) r.cwd = c; } catch { /* optional */ } })); cwdKnown = true;
      }
    } catch { /* the cwd only refines the report */ }
  }
  return { at, uid: d.uid, complete: ok, selfChain: chain, rows: ok ? rows : [], proofs: [...wanted, ...peers], proofStates: states, cwdKnown };
}
const readLink = (pid: number) => readlink(`/proc/${pid}/cwd`);
