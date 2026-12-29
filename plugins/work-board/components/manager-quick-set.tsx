import { useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import Refresh04Icon from "@hugeicons/core-free-icons/Refresh04Icon";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ThreadChip } from "./thread-chip.js";
import { cn } from "@/lib/utils";
import { errorMessage } from "../shared/errors.js";
import { useOrderClock, useTasksQuery, useTasksRpc } from "../shell/data.js";
import { ThreadChooserDialog } from "../views/detail/thread-chooser-dialog.js";
import { ManagerChangeDialog } from "./manager-change-dialog.js";
import { useThreadNames } from "./thread-names.js";

const UNLINKED = "Link this project to a BB project to choose a manager thread.";

/** The project's manager in the top bar: one click to set it, with the Manager card's confirmation and write safeguards. */
export function ManagerQuickSet({ projectId }: { projectId: string }) {
  const rpc = useTasksRpc();
  const stamp = useOrderClock();
  const query = useTasksQuery((client) => { const readAt = stamp(); return client.call("getAttentionSettings", { projectId }).then((data) => ({ ...data, readAt })); }, ["projects:changed", "settings:changed"], [projectId]);
  // The manager the last write stored; it wins over every read that started before that write, including a failed one.
  const [ack, setAck] = useState<{ manager: string | null; at: number }>();
  const [choosing, setChoosing] = useState(false);
  const [confirming, setConfirming] = useState<{ id: string; title: string } | null>(null);
  const [rotating, setRotating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorAction, setErrorAction] = useState<"save" | "rotation">("save");
  const settings = query.data;
  const current = (ack && ack.at > (settings?.readAt ?? 0) ? ack.manager : settings?.manager) ?? "";
  const names = useThreadNames(current ? [current] : []);
  if (!settings) return null;
  const linked = settings.linkedBbProjectId;
  const name = current ? names.get(current) ?? current : "";

  const rotation = settings.rotation;
  const disabledReason = !linked ? UNLINKED : !current ? "No manager to rotate" : settings.managerLookup.status === "unusable" ? ({ archived: "The manager session is archived", deleted: "The manager session is deleted", none: "No manager to rotate", not_found: "The manager session was not found", stopping: "The manager session is stopping", side_chat: "The manager session is a side chat" }[settings.managerLookup.cause]) : undefined;
  const rotatingNow = rotation?.state === "active";
  const rotationHint = rotatingNow ? "Rotating the manager…" : disabledReason ?? "Rotate manager";
  const rotate = async () => {
    setBusy(true); setError(null); setErrorAction("rotation");
    try { await rpc.call("rotateManager", { projectId }); await query.refresh(); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };
  const dismiss = async () => {
    setDismissing(true); setDismissError(null);
    try { await rpc.call("dismissRotationFailure", { projectId }); await query.refresh(); }
    catch (cause) { setDismissError(errorMessage(cause)); }
    finally { setDismissing(false); }
  };

  // Locked until the refreshed settings land, so a second pick sees the manager just set.
  const save = async (id: string) => {
    setBusy(true);
    setError(null);
    setErrorAction("save");
    try {
      const result = await rpc.call("updateAttentionManager", { projectId, manager: id || null });
      setAck({ manager: result.manager, at: stamp() });
      await query.refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  // Picking is the commit gesture; picking the current manager again does nothing.
  const pick = (id: string, title: string) => {
    if (id === current) return;
    if (current) setConfirming({ id, title });
    else void save(id);
  };
  return (
    <>
      <span className={cn("flex min-w-[80px] shrink items-center gap-0.5", rotation?.state === "failed" && "min-w-[110px]")}>
        <span className="flex min-w-0 shrink" title={linked ? name || undefined : UNLINKED}>
          <Button type="button" size="sm" variant="outline" className="h-7 min-w-0 max-w-56 shrink gap-1.5 overflow-hidden rounded-md pl-2 pr-2 text-xs font-normal shadow-none @[480px]:pl-2.5"
            disabled={busy || !linked} aria-label={current ? `Manager: ${name}` : "Set manager"} onClick={() => setChoosing(true)}>
            {current ? <span className="hidden shrink-0 text-muted-foreground @[480px]:inline">Manager</span> : null}
            <span className={cn("min-w-0 truncate", current ? "font-medium text-foreground" : "text-muted-foreground")}>{current ? name : "Set manager"}</span>
            <Icon name="ChevronDown" className="size-3 shrink-0 text-muted-foreground" />
          </Button>
        </span>
        <TooltipProvider delayDuration={300}><Tooltip><TooltipTrigger asChild><span className="inline-flex shrink-0" tabIndex={disabledReason || rotatingNow ? 0 : undefined}><Button type="button" size="sm" variant="ghost" className={cn("size-7 shrink-0 p-0 text-muted-foreground", rotatingNow && "disabled:opacity-100")} aria-label="Rotate manager" disabled={busy || !!disabledReason || rotatingNow} onClick={() => setRotating(true)}>
          <HugeiconsIcon icon={Refresh04Icon} aria-hidden className={cn("size-3.5", rotatingNow && "animate-spin")} />
        </Button></span></TooltipTrigger><TooltipContent side="bottom">{rotationHint}</TooltipContent></Tooltip></TooltipProvider>
        {rotation?.state === "failed" ? (
          <Popover onOpenChange={(open) => { if (!open) setDismissError(null); }}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="size-7 shrink-0 gap-1.5 overflow-hidden p-0 text-destructive hover:text-destructive data-[state=open]:text-destructive @[1280px]:w-auto @[1280px]:max-w-[216px] @[1280px]:shrink @[1280px]:px-2"
                aria-label="Rotation failed"
              >
                <Icon name="AlertTriangle" className="size-3.5 shrink-0" />
                <span className="hidden min-w-0 truncate @[1280px]:inline">Rotation failed: {rotation.reason}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent mobileTitle="Rotation failed" className="w-80 max-w-full space-y-2 text-sm">
              <p className="font-medium">Rotation failed</p>
              <p>{rotation.reason}</p>
              <p>{name || "The current session"} stays the manager.</p>
              {rotation.successor ? <p>Still open: <ThreadChip threadId={rotation.successor} /></p> : null}
              {dismissError ? <p role="alert" className="text-xs text-destructive">{dismissError}</p> : null}
              <div className="flex justify-end pt-1">
                <Button type="button" size="sm" variant="outline" disabled={dismissing || busy} onClick={() => void dismiss()}>
                  Dismiss
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        ) : null}
      </span>
      {error ? <span role="alert" className="min-w-0 truncate text-xs text-destructive" title={error}>{errorAction === "rotation" ? "Rotation not started" : "Manager not saved"}: {error}</span> : null}
      {choosing && linked ? <ThreadChooserDialog kind="manager" bbProjectId={linked} current={current} onPick={pick} onClose={() => setChoosing(false)} /> : null}
      <ManagerChangeDialog change={rotating ? { id: "rotation", title: name, rotation: true } : null} from={name} onCancel={() => setRotating(false)} onConfirm={() => { setRotating(false); void rotate(); }} />
      <ManagerChangeDialog change={confirming} from={name} onCancel={() => setConfirming(null)} onConfirm={(id) => { setConfirming(null); void save(id); }} />
    </>
  );
}
