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

/** The project's manager next to its name: one click to set it, with the Manager card's confirmation and write safeguards. */
/** Sits right after the project name; `className` sets its gap from the name (four times the header's own gap). */
export function ManagerQuickSet({ projectId, className }: { projectId: string; className?: string }) {
  const rpc = useTasksRpc();
  const stamp = useOrderClock();
  const query = useTasksQuery((client) => { const readAt = stamp(); return client.call("getAttentionSettings", { projectId }).then((data) => ({ ...data, readAt })); }, ["projects:changed", "settings:changed"], [projectId]);
  // The manager the last write stored; it wins over every read that started before that write, including a failed one.
  const [ack, setAck] = useState<{ manager: string | null; at: number }>();
  const [choosing, setChoosing] = useState(false);
  const [confirming, setConfirming] = useState<{ id: string; title: string } | null>(null);
  const [rotating, setRotating] = useState(false);
  const [busy, setBusy] = useState(false);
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
      <span className={cn("flex min-w-[100px] grow basis-0 max-w-max items-center @[0px]:min-w-[72px] @[480px]:min-w-[100px]", rotation?.state === "failed" && "min-w-[118px] @[0px]:min-w-[90px] @[480px]:min-w-[118px]", className)}>
        {/* A label with no room for all of it wraps below the button and is clipped, so it is never cut to a few letters. Hence the button comes first. */}
        <span className="-my-0.5 flex h-7 min-w-0 grow basis-0 flex-row-reverse flex-wrap items-center justify-end gap-1.5 overflow-y-clip py-0.5" title={linked ? name || undefined : UNLINKED}>
          <span className="flex min-w-11 max-w-max grow basis-11 @[480px]:min-w-[72px] @[480px]:basis-[72px]">
            <Button type="button" size="sm" variant="outline" className="h-6 min-w-0 max-w-56 grow gap-1.5 overflow-hidden rounded-md px-2 text-xs font-normal shadow-none"
              disabled={busy || !linked} aria-label={current ? `Manager: ${name}` : "Set manager"} onClick={() => setChoosing(true)}>
              <span className={cn("min-w-0 truncate", current ? "text-foreground" : "text-muted-foreground")}>{current ? name : "Set manager"}</span>
              <Icon name="ChevronDown" className="size-3 shrink-0 text-muted-foreground" />
            </Button>
          </span>
          <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground @[0px]:hidden @[480px]:inline">Manager</span>
        </span>
        <TooltipProvider delayDuration={300}><Tooltip><TooltipTrigger asChild><span className="ml-1 inline-flex shrink-0" tabIndex={disabledReason || rotatingNow ? 0 : undefined}><Button type="button" size="sm" variant="ghost" className={cn("h-6 w-6 shrink-0 p-0 text-muted-foreground", rotatingNow && "disabled:opacity-100")} aria-label="Rotate manager" disabled={busy || !!disabledReason || rotatingNow} onClick={() => setRotating(true)}>
          <HugeiconsIcon icon={Refresh04Icon} aria-hidden className={cn("size-3.5", rotatingNow && "animate-spin")} />
        </Button></span></TooltipTrigger><TooltipContent side="bottom">{rotationHint}</TooltipContent></Tooltip></TooltipProvider>
        {rotation?.state === "failed" ? <Popover><PopoverTrigger asChild><Button type="button" variant="ghost" size="sm" className="ml-1 h-6 min-w-3.5 max-w-[200px] shrink overflow-hidden gap-1 px-0 text-destructive" aria-label="Rotation failed"><Icon name="AlertTriangle" className="size-3.5 shrink-0" /><span className="hidden min-w-0 truncate @[1280px]:inline">Rotation failed: {rotation.reason}</span></Button></PopoverTrigger><PopoverContent className="w-80 space-y-2 text-sm"><p className="font-medium">Rotation failed</p><p>{rotation.reason}</p><p>{name || "The current session"} stays the manager.</p>{rotation.successor ? <p>Still open: <ThreadChip threadId={rotation.successor} /></p> : null}</PopoverContent></Popover> : null}
      </span>
      {error ? <span role="alert" className="truncate text-xs text-destructive" title={error}>{errorAction === "rotation" ? "Rotation not started" : "Manager not saved"}: {error}</span> : null}
      {choosing && linked ? <ThreadChooserDialog kind="manager" bbProjectId={linked} current={current} onPick={pick} onClose={() => setChoosing(false)} /> : null}
      <ManagerChangeDialog change={rotating ? { id: "rotation", title: name, rotation: true } : null} from={name} onCancel={() => setRotating(false)} onConfirm={() => { setRotating(false); void rotate(); }} />
      <ManagerChangeDialog change={confirming} from={name} onCancel={() => setConfirming(null)} onConfirm={(id) => { setConfirming(null); void save(id); }} />
    </>
  );
}
