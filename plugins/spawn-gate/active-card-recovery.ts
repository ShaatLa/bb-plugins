import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ActiveCardRecord, createActiveCardLedger } from "./active-card-ledger";
import { createActiveCards } from "./active-cards";
import { attachStartedThread } from "./session-roles";

const pending = {
  status: "held", reasonCode: "reconciliation_pending",
  message: "Launch outcome is not yet verified; the slot stays held.", retryable: true,
} as const;

function matchesInput(data: unknown, marker: string, digest: string) {
  const request = data as { input?: unknown; inputGroups?: unknown } | null;
  const inputs = [
    ...(Array.isArray(request?.input) ? request.input : []),
    ...(Array.isArray(request?.inputGroups) ? request.inputGroups.flat() : []),
  ];
  return inputs.some(block => {
    if (block?.type !== "text" || typeof block.text !== "string") return false;
    const lines = block.text.split("\n");
    const token = /^agent-admission v1 token=([a-f0-9]{64})$/.exec(lines[1] ?? "")?.[1];
    return !!token && lines.includes(marker) && createHash("sha256").update(token).digest("hex") === digest;
  });
}

export function createActiveCardRecovery(bb: BbPluginApi, ledger: ReturnType<typeof createActiveCardLedger>) {
  const { sdk } = bb;
  const peer = createActiveCards(sdk);
  const scopeMatches = (row: ActiveCardRecord, child: { projectId: string; parentThreadId?: string | null }) =>
    child.projectId === row.bbProjectId && child.parentThreadId === row.parentThreadId;

  async function findChild(row: ActiveCardRecord, signal: AbortSignal) {
    if (!row.marker || !row.tokenDigest || !row.dispatchAt) return;
    const matches = new Set<string>();
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        const threads = await sdk.threads.list({ parentThreadId: row.parentThreadId, projectId: row.bbProjectId,
          includeHidden: true, archived, offset, limit: 100, signal });
        for (const thread of threads) {
          if (!scopeMatches(row, thread) || thread.createdAt < Date.parse(row.dispatchAt)) continue;
          const [event] = await sdk.threads.events.list({ threadId: thread.id,
            types: ["client/turn/requested"], order: "asc", limit: "1", signal });
          if (event && matchesInput(event.data, row.marker, row.tokenDigest)) matches.add(thread.id);
        }
        if (threads.length < 100) break;
      }
    }
    if (matches.size !== 1) return;
    const threadId = [...matches][0]!;
    const child = await sdk.threads.get({ threadId, signal });
    if (child.id === threadId && scopeMatches(row, child)) return threadId;
  }

  async function recoverOff(row: ActiveCardRecord, signal: AbortSignal) {
    if (row.reservationId) return;
    if (row.phase === "no_start") {
      ledger.transition(row.localId, "no_start", "released");
      return;
    }
    const threadId = row.childId ?? await findChild(row, signal);
    if (!threadId || (!row.childId && !ledger.recordChild(row.localId, threadId))) return;
    const child = await sdk.threads.get({ threadId, signal });
    if (child.id !== threadId || !scopeMatches(row, child)) return;
    if (child.archivedAt != null || child.deletedAt != null) {
      ledger.transition(row.localId, "child_confirmed", "released");
      return;
    }
    const attachment = await attachStartedThread(bb, { taskId: row.taskId, card: row.cardKey, role: row.role }, threadId);
    if (attachment.status !== "attached") return;
    ledger.transition(row.localId, "child_confirmed", "attached");
    return threadId;
  }

  async function reconcile(attemptId: string, reservationId: string, signal: AbortSignal, ownerRequested = false) {
    let row = ledger.byReservation(attemptId, reservationId);
    if (!row) return pending;
    const localId = row.localId;
    if (row.phase === "reserved" && ownerRequested) {
      // The exact pre-dispatch state is the only one this fence can cancel.
      if (ledger.transition(localId, "reserved", "no_start")) row = ledger.get(localId)!;
    }
    if (row.phase === "no_start" || (row.phase === "released" && !row.childId)) {
      const result = await peer.settle({ attemptId, reservationId, outcome: "no_start" }, signal);
      if (result.status === "released") ledger.transition(localId, "no_start", "released");
      return result;
    }
    if (row.childId && (row.phase === "attached" || row.phase === "released")) {
      return peer.settle({ attemptId, reservationId, outcome: row.phase === "attached" ? "child_confirmed" : "child_stopped",
        threadId: row.childId }, signal);
    }
    const threadId = row.childId ?? await findChild(row, signal);
    if (!threadId) return pending;
    if (!row.childId && !ledger.recordChild(localId, threadId)) return pending;
    const child = await sdk.threads.get({ threadId, signal });
    if (child.id !== threadId || !scopeMatches(row, child)) return pending;
    const stopped = child.archivedAt != null || child.deletedAt != null;
    const outcome = (ownerRequested && stopped) || row.phase === "released" ? "child_stopped" : "child_confirmed";
    if (stopped && outcome === "child_confirmed" && row.phase !== "attached") return pending;
    const result = await peer.settle({ attemptId, reservationId, outcome, threadId }, signal);
    if (result.status === "attached" || result.status === "released") {
      ledger.transition(localId, "child_confirmed", result.status);
    }
    return result;
  }
  return { reconcile, recoverOff };
}
