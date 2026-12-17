import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { MirrorRecoverOutput, RecoverMarker } from "./mirror-recover-schema.js";

/** The mirror key of a worktree: the first 16 hex digits of the SHA-1 of its top-level path, exactly as the runner computes it (`printf %s "$root" | shasum | cut -c1-16`). A Git-snapshot run adds `-git`. */
export const worktreeHash = (toplevel: string) => createHash("sha1").update(toplevel).digest("hex").slice(0, 16);
export const worktreeKeys = (toplevel: string) => { const h = worktreeHash(toplevel); return [h, `${h}-git`]; };
/** `git rev-parse --show-toplevel` run in `cwd` (a subdirectory works); null when it is not in a git worktree. */
export const gitToplevel = (cwd: string): Promise<string | null> => new Promise(resolve => {
  execFile("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 10_000, maxBuffer: 1 << 16 }, (error, stdout) => {
    const top = error ? "" : stdout.replace(/\r?\n$/, "");
    resolve(top.startsWith("/") ? top : null);
  });
});
const span = (seconds: number) => {
  const d = Math.floor(seconds / 86400), h = Math.floor((seconds % 86400) / 3600), m = Math.floor((seconds % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB` : `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
const STATE_TEXT: Record<RecoverMarker["state"], string> = {
  none: "the run changed nothing", packed: "its result is packed in the result folder", missing: "no result summary", incomplete: "result parts are missing",
  skipped: "result over the limit", failed: "the result could not be prepared", unreadable: "unreadable result summary", unknown: "unknown result state", ignored: "not a regular file, ignored by the runner",
};
export function markerLine(m: RecoverMarker): string {
  const verdict = m.blocksRuns ? "BLOCKS runs from this worktree" : m.expired ? "does not block runs (expired, 8 days or more; the next run removes it)" : "does not block runs";
  return `  ${m.key}.unreturned.${m.nonce}  age ${span(m.ageSeconds)}  ${m.attempt ?? "no attempt"}  ${m.state} (${STATE_TEXT[m.state]})  ${verdict}`;
}
const REFUSAL_HINT: Record<string, string> = {
  busy: "A run holds the mirror. Wait for it to end and try again.",
  "writer-possible": "A process of the interrupted run may still write. Wait, or stop it on that machine, then try again.",
  "no-baseline": "Without the baseline of the mirror the files only in it cannot be told apart; recover by hand (README, Recovering an unreturned mirror).",
  "too-large": "Recover by hand (README, Recovering an unreturned mirror).",
  "too-many-markers": "Recover by hand (README, Recovering an unreturned mirror).",
  "timeout-risk": "The backup is complete; run the command again.",
  timeout: "Some markers may already be removed; run the dry run first to see what is left.",
};
export function recoverLines(out: MirrorRecoverOutput): string[] {
  switch (out.result) {
    case "list": {
      if (!out.total) return ["No unreturned markers on this machine."];
      const blocking = out.markers.filter(m => m.blocksRuns).length;
      return [`${out.total} unreturned marker${out.total === 1 ? "" : "s"} on this machine${out.total > out.markers.length ? ` (first ${out.markers.length} shown)` : ""}; ${blocking} block${blocking === 1 ? "s" : ""} runs:`, ...out.markers.map(markerLine)];
    }
    case "plan": {
      const lines = [`Dry run for ${out.key}: nothing was changed.`, `${out.markerCount} marker${out.markerCount === 1 ? "" : "s"}:`, ...out.markers.map(markerLine)];
      if (out.ignored.length) lines.push(`  ignored (not regular files): ${out.ignored.join(", ")}`);
      lines.push(`Files only in the mirror: ${out.changed.count} (${size(out.changed.bytes)}); deleted since the baseline: ${out.deleted.count}; result folders: ${out.resultFolders} (${size(out.resultBytes)}).`);
      for (const p of out.paths) lines.push(`  ${p.type === "l" ? "link" : "file"} ${p.path}${p.type === "f" ? ` (${size(p.size)})` : ""}`);
      if (out.pathsTruncated) lines.push(`  ... and ${out.changed.count - out.paths.length} more (all of them go into the backup)`);
      for (const p of out.deletedPaths) lines.push(`  deleted ${p}`);
      if (out.deletedTruncated) lines.push(`  ... and ${out.deleted.count - out.deletedPaths.length} more deleted`);
      lines.push(`Checks (${out.ready ? "all pass now" : "not all pass now"}):`, ...out.checks.map(c => `  ${c.ok ? "ok     " : "REFUSES"} ${c.code}: ${c.detail}`));
      lines.push(`It would save about ${size(out.plannedBytes)}${out.freeBytes === null ? "" : ` (${size(out.freeBytes)} free there)`} into ${out.backupFolder} and then remove only the marker${out.markerCount === 1 ? "" : "s"}.`);
      return lines;
    }
    case "applied":
      return [`Recovered ${out.key}. Backup: ${out.backup}`, `Saved ${out.copied.files} file${out.copied.files === 1 ? "" : "s"} (${size(out.copied.bytes)}): ${out.changed.count} only in the mirror, ${out.deleted.count} deleted since the baseline (listed in DELETED.txt).`,
        `Markers removed: ${out.markersRemoved.join(", ") || "none"}${out.markersKept.length ? `; kept because they changed meanwhile: ${out.markersKept.join(", ")}` : ""}. The mirror and the result folders are untouched.`, out.residual];
    case "refused": {
      const backup = out.backup ? [out.code === "timeout-risk" ? `The backup folder ${out.backup} is complete and verified.` : `The backup folder ${out.backup} was left in place and is not complete.`] : [];
      return [`Refused (${out.code}): ${out.detail}`, ...backup, ...(REFUSAL_HINT[out.code] ? [REFUSAL_HINT[out.code]!] : []), ...(out.code === "timeout" ? [] : ["Nothing was removed."])];
    }
  }
}
