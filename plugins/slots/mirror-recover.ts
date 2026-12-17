import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { REAP_PERL } from "./reap-script.js";
import { RECOVER_TIMEOUT_TEXT, mirrorRecoverInputSchema, mirrorRecoverOutputSchema, recoverHelperMs, type MirrorRecoverInput, type MirrorRecoverOutput } from "./mirror-recover-schema.js";

/** The most the helper may print; a longer answer is a failed one. */
export const RECOVER_STDOUT_MAX = 64 * 1024;
export type RecoverRun = (args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string; timedOut: boolean }>;
/**
 * Runs the fixed `recover` mode of the bundled Perl helper (reap-script.ts) on this machine. Nothing but the mode and a validated key reaches it, and the helper
 * gets HOME and PATH alone: no shell, no other variable. It has its own process group, so a timeout ends the copy and anything it started too.
 */
export const runRecover: RecoverRun = (args, timeoutMs) => new Promise(resolve => {
  const home = process.env.HOME || homedir();
  const perl = existsSync("/usr/bin/perl") ? "/usr/bin/perl" : "perl";
  const child = spawn(perl, ["-e", REAP_PERL, "recover", ...args], { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin" } });
  let stdout = "", done = false, timedOut = false;
  const finish = (code: number | null) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, stdout, timedOut }); };
  const kill = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } };
  const timer = setTimeout(() => { timedOut = true; kill(); finish(null); }, timeoutMs);
  child.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; if (stdout.length > RECOVER_STDOUT_MAX) { kill(); finish(null); } });
  child.on("error", () => finish(null));
  child.on("close", code => finish(code));
});
const refused = (code: "timeout" | "helper-failed", detail: string): MirrorRecoverOutput => ({ result: "refused", code, detail, backup: null });
/** One machine's recovery step. Never throws; an answer that is not the strict shape is `helper-failed`. */
export async function mirrorRecover(input: MirrorRecoverInput, run: RecoverRun = runRecover): Promise<MirrorRecoverOutput> {
  const parsed = mirrorRecoverInputSchema.safeParse(input);
  if (!parsed.success) return refused("helper-failed", "invalid request");
  const { mode, key } = parsed.data;
  try {
    const { code, stdout, timedOut } = await run(key ? [mode, key] : [mode], recoverHelperMs(mode));
    if (timedOut) return refused("timeout", mode === "apply" ? RECOVER_TIMEOUT_TEXT : "timed out; nothing was changed; run again");
    if (code !== 0) return refused("helper-failed", "the recovery helper on this machine failed; is perl installed?");
    let json: unknown;
    try { json = JSON.parse(stdout); } catch { return refused("helper-failed", "the recovery helper gave an unreadable answer"); }
    const out = mirrorRecoverOutputSchema.safeParse(json);
    return out.success ? out.data : refused("helper-failed", "the recovery helper gave an answer of an unknown shape");
  } catch { return refused("helper-failed", "the recovery helper could not be run"); }
}
