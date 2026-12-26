import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { z } from "zod";
import type { tasksRpcContract } from "../../shared/contract";
import { ACTIVE_CARD_LIMIT_CODE } from "../../shared/active-limit";
import { errorMessage } from "../../shared/errors";
import { useTasksRpc } from "../../shell/data";

/** The refusal of a full limit: its code when the client keeps it, otherwise its exact message prefix. */
export const isLimitRefusal = (error: unknown) => (typeof error === "object" && error !== null && "code" in error && error.code === ACTIVE_CARD_LIMIT_CODE) || errorMessage(error).startsWith(`${ACTIVE_CARD_LIMIT_CODE}:`);

/** The owner's question about an exception to a full limit: how many places are taken, what would go above it, and Cancel or the confirmation. */
export function OverLimitDialog({ count, limit, question, confirmLabel, onConfirm, onCancel }: { count: number; limit: number; question: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>The active-card limit is full</DialogTitle>
          <DialogDescription>{count} of {limit} active cards. {question}</DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">This is an exception to the limit, recorded on the card and in the active-card log. Nothing is stopped; new starts wait while no slot is free.</p>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
          <Button type="button" onClick={onConfirm}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type StartLaunch = z.input<(typeof tasksRpcContract)["startNow"]["input"]>["launch"];

/**
 * The owner's Start now of a card. A start the full limit refused opens the window instead of failing; its confirmation repeats the same start for the tracker whose count was shown.
 * `run` is the block's own way to run one call (busy, error); `onStarted` follows a start that was accepted.
 */
export function useStartNow({ taskId, projectId, taskKey, run, onStarted }: { taskId: string; projectId: string; taskKey: string; run: (call: () => Promise<void>) => void; onStarted?: () => void }) {
  const rpc = useTasksRpc();
  const [ask, setAsk] = useState<{ launch: StartLaunch; projectId: string; count: number; limit: number } | null>(null);
  const start = (launch: StartLaunch) => run(async () => {
    try { await rpc.call("startNow", { taskId, launch, actor: "owner" }); }
    catch (error) {
      if (!isLimitRefusal(error)) throw error;
      // Without a full count there is nothing to confirm (unattributed sessions, a gate that holds starts): the refusal is shown as it came.
      const current = await rpc.call("getActiveCardLimit", { projectId }).catch(() => null);
      if (!current || current.limit === null || current.count < current.limit) throw error;
      setAsk({ launch, projectId, count: current.count, limit: current.limit });
      return;
    }
    onStarted?.();
  });
  const confirm = () => {
    if (!ask) return;
    setAsk(null);
    run(async () => {
      await rpc.call("startNow", { taskId, launch: ask.launch, actor: "owner", overLimitConfirmation: { allowOverLimit: true, projectId: ask.projectId } });
      onStarted?.();
    });
  };
  // A question asked in another tracker is not carried to this one.
  const dialog = ask && ask.projectId === projectId
    ? <OverLimitDialog count={ask.count} limit={ask.limit} question={`Start ${taskKey} above the limit?`} confirmLabel="Start above the limit" onConfirm={confirm} onCancel={() => setAsk(null)} />
    : null;
  return { start, dialog, asking: dialog !== null };
}
