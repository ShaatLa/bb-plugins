import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { dispatchMarker } from "../activity/dispatch";

type Host = ReturnType<typeof createFakePluginHost>["harness"];

/**
 * What a fake host says about one thread's accepted turn. `card` is the card the accepted request carries a dispatch marker for (`null`: a turn with no card identity). `history` replaces the
 * early request history a Spawn Gate child's original request is read from.
 */
export interface FixtureTurn {
  turnId?: string;
  requestId?: string;
  card?: string | null;
  /** The thread's early `client/turn/requested`, `client/turn/rejected` and `turn/input/accepted` events, oldest first. */
  history?: unknown[];
  /** Older accepted turns, newest first, for a background row's origin turn. */
  accepted?: { turnId: string; requestId: string; card?: string | null }[];
  fail?: "events" | "dispatch";
  /** The accepted request is not among the request events the host returns. */
  noRequest?: true;
  /** Source items the host reports as terminal (`item/backgroundTask/completed`). */
  terminal?: string[];
  terminalFail?: boolean;
}

export const activeThread = (id: string, extra: Record<string, unknown> = {}) => makeThreadResponse({ id, status: "active", runtime: { displayStatus: "active" }, ...extra } as never);
export const idleThread = (id: string, extra: Record<string, unknown> = {}) => makeThreadResponse({ id, status: "idle", ...extra } as never);

const requested = (requestId: string, card: string | null | undefined, seq: number) => ({
  type: "client/turn/requested", seq, data: { requestId, input: [{ type: "text", text: (card ? `${dispatchMarker(card)}\n` : "") + "Work" }] },
});

/** Serves `threads.events.list` for a set of threads from plain descriptions of their turns. */
export function stubTurns(harness: Host, turns: Record<string, FixtureTurn>): void {
  harness.sdk.stub("threads.events.list", (async ({ threadId, types, order, beforeSeq }: { threadId: string; types?: readonly string[]; order?: string; beforeSeq?: string }) => {
    const turn = turns[threadId];
    if (!turn) return [];
    const wants = new Set(types ?? []);
    // The spawn input window: the request, rejection and accepted events from the start of the history.
    if (wants.size === 1 && wants.has("item/backgroundTask/completed")) { if (turn.terminalFail) throw new Error("terminal history unavailable"); return (turn.terminal ?? []).map((id, index) => ({ type: "item/backgroundTask/completed", seq: 100 + index, data: { item: { id, taskStatus: "completed" } } })); }
    if (wants.has("client/turn/rejected")) { if (turn.fail === "events") throw new Error("events unavailable"); return turn.history ?? []; }
    if (wants.size === 1 && wants.has("client/turn/requested")) {
      if (turn.fail === "dispatch") throw new Error("request history unavailable");
      if (turn.noRequest) return [];
      const before = beforeSeq === undefined ? Infinity : Number(beforeSeq);
      const rows = [{ requestId: turn.requestId ?? "req", card: turn.card, seq: 9 }, ...(turn.accepted ?? []).map((row, index) => ({ requestId: row.requestId, card: row.card, seq: 8 - index * 2 }))];
      // Each request sits one event before the accepted event that took it.
      return rows.filter((row) => row.seq < before).map((row) => requested(row.requestId, row.card, row.seq));
    }
    if (wants.has("turn/input/accepted") && !wants.has("turn/completed")) {
      if (turn.fail === "events") throw new Error("events unavailable");
      const rows = [{ turnId: turn.turnId ?? "turn", requestId: turn.requestId ?? "req", seq: 10 }, ...(turn.accepted ?? []).map((row, index) => ({ turnId: row.turnId, requestId: row.requestId, seq: 9 - index * 2 }))];
      return rows.map((row) => ({ type: "turn/input/accepted", seq: row.seq, scope: { kind: "turn", turnId: row.turnId }, data: { clientRequestId: row.requestId } }));
    }
    if (turn.fail === "events") throw new Error("events unavailable");
    void order;
    return [{ type: "turn/input/accepted", seq: 10, scope: { kind: "turn", turnId: turn.turnId ?? "turn" }, data: { clientRequestId: turn.requestId ?? "req" } }];
  }) as never);
}
