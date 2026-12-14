import { useRef, useState } from "react";
import { useTasksRpc } from "../../shell/data";
import type { TasksDomainError } from "../../shared/contract";
import { errorMessage } from "../../shared/errors";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";

export function useDodRefusal(refresh: () => void, onError: (message: string) => void, mode: "owner" | "readonly" | "session") {
  const rpc = useTasksRpc();
  const [prompt, setPrompt] = useState<{ taskId: string; status: string; error: TasksDomainError } | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const cancel = () => { generation.current++; setPrompt(null); setReason(""); };
  const start = () => { cancel(); return generation.current; };
  const refuse = (taskId: string, status: string, error: TasksDomainError, expectedGeneration?: number) => {
    if (expectedGeneration !== undefined && expectedGeneration !== generation.current) return;
    if (error.code !== "dod_incomplete" || !error.expectedDodContext) { onError(error.message); return; }
    setReason(""); setPrompt({ taskId, status, error });
  };
  const confirm = async () => {
    if (!prompt || !reason.trim() || mode !== "owner") return;
    setBusy(true);
    try {
      const result = await rpc.call("updateTask", { taskId: prompt.taskId, status: prompt.status, dodOverrideReason: reason.trim(), expectedDodContext: prompt.error.expectedDodContext });
      if (!result.ok) onError(result.error.message);
      cancel(); refresh();
    } catch (error) { onError(errorMessage(error)); refresh(); }
    finally { setBusy(false); }
  };
  const view = prompt && <Dialog open onOpenChange={open => { if (!open) cancel(); }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto"><DialogTitle>Incomplete Definition of done</DialogTitle><DialogDescription>Complete these items before moving the task.</DialogDescription>
      <ul className="min-w-0 space-y-1">{prompt.error.unchecked?.map(item => <li className="break-all" key={item.id}>{item.text}</li>)}</ul>
      <DialogFooter>
      {mode === "owner" ? <><label>Reason for override<input value={reason} onChange={event => setReason(event.target.value)} /></label><button disabled={busy || !reason.trim()} onClick={() => void confirm()}>Confirm override</button></> : mode === "session" ? <p>Use work_board_authorize_dod with kind override, then bb work-board update with --status {prompt.status}, --dod-override-reason and --dod-authorization.</p> : null}
      <button onClick={cancel}>Cancel</button></DialogFooter></DialogContent>
  </Dialog>;
  return { refuse, start, cancel, view };
}
