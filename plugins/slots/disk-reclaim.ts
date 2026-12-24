import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { REAP_PERL } from "./reap-script.js";
import { homedir } from "node:os";
import { DISK_RECLAIM_RESULTS, type DiskReclaimResult } from "./contract.js";

/** `freeBefore` and `freeAfter` (free bytes of the work volume) come only when the Go cache of Slots was cleared. */
export interface ReclaimOutcome { result: DiskReclaimResult; removed: number; freedBytes: number; freeBefore?: number; freeAfter?: number }
/** The reclaim handler's own deadline; the server waits a little longer than this. */
export const RECLAIM_TIMEOUT_MS = 60_000;
const FAILED: ReclaimOutcome = { result: "failed", removed: 0, freedBytes: 0 };
/** The one line the cleanup prints, `<result> <removed> <freed-kb> [<free-kb before> <free-kb after>]`: nothing else is accepted, and anything else is a failed reclaim. */
export function parseReclaim(stdout: string): ReclaimOutcome | null {
  const match = /^(ok|nothing|skipped-df|failed) (\d{1,9}) (\d{1,12})(?: (\d{1,12}) (\d{1,12}))?\n?$/.exec(stdout);
  if (!match || !(DISK_RECLAIM_RESULTS as readonly string[]).includes(match[1])) return null;
  return { result: match[1] as DiskReclaimResult, removed: Number(match[2]), freedBytes: Number(match[3]) * 1024, ...(match[4] === undefined ? {} : { freeBefore: Number(match[4]) * 1024, freeAfter: Number(match[5]) * 1024 }) };
}
/**
 * Runs the fixed cleanup of this plugin (the `reap` mode of the bundled Perl helper, see reap-script.ts) on the work folder of this machine with the given minimum.
 * Nothing but the number comes from a caller. The run has its own process group so a timeout ends the removal too; its stdout is capped.
 */
export type ReclaimRun = (minFreeBytes: number, timeoutMs: number) => Promise<{ code: number | null; stdout: string }>;
export const runReclaim: ReclaimRun = (minFreeBytes, timeoutMs) => new Promise(resolve => {
  const home = process.env.HOME || homedir();
  const perl = existsSync("/usr/bin/perl") ? "/usr/bin/perl" : "perl";
  const child = spawn(perl, ["-e", REAP_PERL, "reap", join(home, ".bb-slots", "work"), "", "1", String(minFreeBytes), "reclaim", "cache"], { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, HOME: home } });
  let stdout = "", done = false;
  const finish = (code: number | null) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, stdout }); };
  const kill = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } };
  const timer = setTimeout(() => { kill(); finish(null); }, timeoutMs);
  child.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; if (stdout.length > 4096) { kill(); finish(null); } });
  child.on("error", () => finish(null));
  child.on("close", code => finish(code));
});
/** Frees space on this machine without a run: removes old work mirrors under the same rules as a runner. Never throws; a bad answer is `failed`. */
export async function reclaimDisk(minFreeBytes: number, run: ReclaimRun = runReclaim, timeoutMs = RECLAIM_TIMEOUT_MS): Promise<ReclaimOutcome> {
  try {
    const { code, stdout } = await run(minFreeBytes, timeoutMs);
    return (code === 0 ? parseReclaim(stdout) : null) ?? FAILED;
  } catch { return FAILED; }
}
