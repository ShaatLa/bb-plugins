import type { RefreshResult } from "./orphan-manager.js";
import type { LastRefresh } from "./orphans.js";

export type WindowRow = { regId: string; useId: string; leaseId: string; thread: string; reason: string };
export type WindowBlocker = { kind: "lease"; leaseId: string; thread: string; pool: string; uses: string[] } | (WindowRow & { kind: "processes-present"; verdict: string; groups: number; members: number; unconfirmed: number });
export interface WindowResult {
  clean: boolean; hostId: string; at: number; ageMs: number | null; lastRefresh?: LastRefresh;
  blockers: WindowBlocker[]; unchecked: WindowRow[]; notes: WindowRow[];
  refusal?: { code: string; detail?: string };
}

export function decideWindow({ hostId, result, leaseId, caller, validationRev }: { hostId: string; result: RefreshResult; leaseId?: string; caller?: string; validationRev?: number }): WindowResult {
  const ageMs = result.preparedReport?.ageMs ?? null;
  const answer: WindowResult = { clean: false, hostId, at: result.at, ageMs, lastRefresh: result.lastRefresh, blockers: [], unchecked: [], notes: [] };
  const exempt = result.accounting?.leases.find(l => leaseId && caller && l.id === leaseId && l.holderThreadId === caller);
  const uses = new Set(exempt?.uses.map(u => u.id) ?? []);
  for (const lease of result.accounting?.leases ?? []) if (lease !== exempt) answer.blockers.push({ kind: "lease", leaseId: lease.id, thread: lease.holderThreadId, pool: lease.pool, uses: lease.uses.map(u => u.id) });
  for (const row of result.lastRefresh.uncheckedRows ?? []) if (!uses.has(row.useId)) answer.unchecked.push({ ...row });
  for (const regId of result.lastRefresh.unchecked) if (!result.lastRefresh.uncheckedRows?.some(row => row.regId === regId)) {
    const entry = result.entries.find(e => e.regId === regId);
    if (!entry || !uses.has(entry.useId)) answer.unchecked.push({ regId, useId: entry?.useId ?? "", leaseId: entry?.leaseId ?? "", thread: entry?.threadId ?? "", reason: result.uncheckedReasons[regId] ?? "unchecked" });
  }
  for (const obs of result.observations.values()) {
    if (uses.has(obs.useId) || answer.unchecked.some(row => row.regId === obs.regId)) continue;
    const row = { regId: obs.regId, useId: obs.useId, leaseId: obs.leaseId, thread: obs.threadId, reason: obs.proofRejected ?? obs.reason ?? obs.verdictReason };
    if (obs.state === "present") answer.blockers.push({ ...row, reason: obs.verdictReason, kind: "processes-present", verdict: obs.verdict, groups: obs.groupViews?.length ?? obs.groups, members: obs.groupViews?.reduce((sum, group) => sum + group.members.length, 0) ?? obs.members, unconfirmed: obs.unconfirmed ?? 0 });
    else if (obs.state === "gone" && obs.proofRejected) answer.unchecked.push(row);
    else if (obs.state === "unknown") {
      if (obs.reason === "no-proof" && obs.proofState === "missing" && !obs.proofRejected) answer.notes.push(row);
      else answer.unchecked.push(row);
    }
  }
  if (result.reason === "sweep-busy") answer.refusal = { code: "sweep-busy" };
  else if (!result.good) answer.refusal = { code: !result.at || (ageMs !== null && ageMs > 300000) ? "report-stale" : "probe-failed", ...(result.reason ? { detail: result.reason } : {}) };
  else if (answer.unchecked.length) answer.refusal = { code: "partial" };
  else if (!result.accounting) answer.refusal = { code: "probe-failed", detail: "internal" };
  else if (result.accounting.revFinal !== result.accounting.revStart || (leaseId && (!exempt || (result.accounting.revEntry !== undefined && result.accounting.revEntry !== result.accounting.revStart)))) answer.refusal = { code: "changed-during-check" };
  answer.clean = !answer.refusal && !answer.blockers.length && !answer.unchecked.length;
  return answer;
}
