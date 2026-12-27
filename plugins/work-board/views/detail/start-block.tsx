import { useEffect, useState, type ReactNode } from "react";
import { BLANK_START, StartLaterForm, hasLaunch, launchOf, type StartLaterValue } from "../../components/start-later-form";
import { LEAVE_QUEUE_TIP, LeaveQueueIcon } from "../../components/leave-queue-icon";
import { useOpenThread } from "../../components/open-thread";
import { isCurrent, useThreadName } from "../../components/queue-chip";
import type { RetiredLead } from "../../db/types";
import type { CardQueue, CardScheduledStart, DependencyTask } from "../../shared/contract";
import { errorMessage } from "../../shared/errors";
import { readyPlace } from "../../shared/queue-place";
import { useTasksQuery, useTasksRpc } from "../../shell/data";
import { useTaskStatuses } from "../../shell/task-statuses";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { IconButton } from "./icon-button";
import { formatRelativeTime } from "./meta";
import { useStartNow } from "./over-limit";
import { ThreadChooserDialog } from "./thread-chooser-dialog";

const REREAD_MS = 60_000;
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const GONE: Record<RetiredLead["reason"], string> = { archived: "was archived", deleted: "was deleted", missing: "went missing", released: "was released" };

export interface StartBlockProps {
  taskId: string;
  projectId: string;
  taskKey: string;
  /** The card's status is closed: nothing is started on it. */
  closed: boolean;
  /** A current (not former) lead is on the card; undefined while the sessions are read. */
  hasLead: boolean | undefined;
  queue?: CardQueue | undefined;
  start?: CardScheduledStart | undefined;
  blockedBy?: readonly DependencyTask[] | undefined;
}

/**
 * The card's one Start section: what it lacks to be worked on, and one button for it. It is gone while a lead is on the card, unless the card
 * still waits to be sent to a session. A queued card also has its place and the arrows and Take out of the queue in the title line.
 */
export function StartBlock({ taskId, projectId, taskKey, closed, hasLead, queue, start, blockedBy }: StartBlockProps) {
  const rpc = useTasksRpc();
  const statuses = useTaskStatuses(projectId);
  const shown = !closed && hasLead !== undefined && !(hasLead && queue?.kind !== "executor");
  const [menuOpen, setMenuOpen] = useState(false);
  const entries = useTasksQuery(async (client) => (await client.call("projectQueueList", { projectId })).entries, ["tasks:changed"], [projectId, queue?.threadId, queue?.kind, queue?.position], { enabled: shown && (!!queue || menuOpen) });
  const detail = useTasksQuery(async (client) => (await client.call("getScheduledStart", { taskId })).scheduledStart, ["tasks:changed"], [taskId, start?.state, start?.at], { enabled: shown, relevantTaskIds: [taskId] });
  // A queued card starts by itself only with automatic dispatch in a Spawn Gate project; until both are read nothing is promised.
  const automatic = useTasksQuery(async (client) => {
    const [dispatch, launch] = await Promise.all([client.call("config.get", { projectId, key: "queueDispatchMode" }), client.call("scheduleOptions", { projectId })]);
    return dispatch.values.queueDispatchMode === "auto" && launch.mode === "spawn_gate";
  }, ["projects:changed"], [projectId], { enabled: shown && (!!queue || menuOpen) }).data === true;
  const retired = useTasksQuery(async (client) => (await client.call("listTaskThreads", { taskId, reconcile: false })).retiredLeads, ["threads:changed"], [taskId], { enabled: shown, relevantTaskIds: [taskId] });
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<StartLaterValue | null>(null);
  const refresh = entries.refresh;
  useEffect(() => {
    if (!shown || queue?.kind !== "start") return;
    const timer = setInterval(() => { void refresh(); }, REREAD_MS);
    return () => clearInterval(timer);
  }, [shown, queue?.kind, refresh]);
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null); setRefused(null);
    try { await action(); } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  const lead = useStartNow({
    taskId, projectId, taskKey, onStarted: () => setForm(null),
    run: (call) => {
      setStarting(true); setRefused(null); setError(null);
      void call().then(() => detail.refresh()).catch((cause) => setRefused(errorMessage(cause))).finally(() => setStarting(false));
    },
  });
  const send = useStartNow({ taskId, projectId, taskKey, run: (call) => void act(call) });
  if (!shown) return null;

  const current = detail.data === undefined ? start : detail.data;
  const waiting = entries.data?.find((item) => item.taskId === taskId)?.waiting ?? queue?.waiting;
  const spot = entries.data ? readyPlace(entries.data, taskId) : undefined;
  const place = !spot ? null : spot.waiting ? `takes place ${spot.place} when free` : `${spot.place} of ${spot.total}`;
  const blockers = blockedBy?.length ? blockedBy : waiting?.blockers ?? [];
  const blocked = blockers.length ? `Waits for ${blockers.map((blocker) => `${blocker.key} (${statuses.label(blocker.status)})`).join(", ")}.` : null;
  const read = waiting?.readAt ? ` Read ${clock(waiting.readAt)}.` : "";
  // A blocked or refused card does not start by itself either, and the block says so.
  const selfStarts = automatic && !blockers.length && refused === null && current?.state !== "refused";
  const promise = selfStarts && waiting?.reason === "project_limit" && !waiting.cap ? "Starts by itself when a slot is free. " : "";
  const why = blocked ?? (waiting ? `${promise}${sentence(promise ? capital(waiting.detail) : waiting.detail)}${read}` : "");
  const gone = retired.data?.length ? [...retired.data].sort((a, b) => b.retiredAt.localeCompare(a.retiredAt))[0]! : null;
  const move = (position: number) => void act(async () => { await rpc.call("queueMove", { taskId, position, actor: "owner" }); await refresh(); });
  const startLead = () => {
    setRefused(null); setError(null); setBusy(true);
    void rpc.call("scheduleOptions", { projectId }).then((options) => {
      if (options.mode === "spawn_gate") lead.start({ kind: "lead" });
      else if (options.mode === "preset") setForm(BLANK_START);
      else setRefused(options.error ?? "Could not read how this project launches sessions");
    }).catch((cause) => setRefused(errorMessage(cause))).finally(() => setBusy(false));
  };
  const leadButton = (label: string) => <Button size="sm" className="h-7 px-2.5 text-xs" disabled={busy || lead.asking || !!blockers.length} onClick={startLead}>{label}</Button>;
  const endPlace = entries.data ? `Place ${entries.data.filter((item) => readyPlace(entries.data!, item.taskId)?.waiting === false).length + 1}` : "";
  const addToQueue = queue ? null : (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild disabled={busy}>
        <Button size="sm" variant="outline" className="h-7 gap-1 px-2.5 text-xs">Add to queue<Icon name="ChevronDown" className="size-3.5" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-80">
        <MenuChoice title="To the end" hint={selfStarts ? `${endPlace ? `${endPlace}. ` : ""}Starts by itself after the cards before it.` : endPlace ? `${endPlace}, after the cards before it.` : "After the cards before it."} onSelect={() => void act(() => rpc.call("queueAdd", { taskId, start: true, actor: "owner" }))} />
        <MenuChoice title="To the top" hint={selfStarts ? "Place 1. Starts by itself when the next slot is free." : "Place 1."} onSelect={() => void act(() => rpc.call("queueAdd", { taskId, start: true, position: 1, actor: "owner" }))} />
        <MenuChoice title="To a session…" hint={selfStarts ? "Choose an open session. It gets the card when it is free." : "Choose an open session to queue the card for."} onSelect={() => setChoosing(true)} />
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const queued = queue ? [["Queue", place].filter(Boolean).join(" · "), why].filter(Boolean).join(". ") : null;
  let title: ReactNode, body: ReactNode, actions: ReactNode = null, warn = false, spinning = false;
  if (starting || current?.state === "launching" || waiting?.reason === "auto_launching") {
    title = "Starting a lead"; spinning = true;
    body = !starting && current?.agent ? [current.agent.model, current.agent.reasoningLevel].filter(Boolean).join(" · ") : form ? [form.model, form.reasoningLevel].filter(Boolean).join(" · ") : "Spawn Gate chooses the model.";
  } else if (current?.state === "unknown") {
    const code = "reasonCode" in current && current.reasonCode ? ` (${current.reasonCode})` : "";
    title = `Start outcome unknown${code}`; warn = true;
    body = <><span role="status">{current.error}</span><span className="block">Check the project's threads, then run <code>bb work-board start {taskKey} --launched thr_… | --not-launched</code>.</span></>;
  } else if (waiting?.reason === "auto_reconcile") {
    title = "Start outcome unknown"; warn = true;
    body = <span role="status">{waiting.detail}</span>;
  } else if (queue?.kind === "executor") {
    title = "Waits for its lead";
    body = <>{["Queue", place].filter(Boolean).join(" · ")}{queue.threadId ? <> · <SessionName threadId={queue.threadId} /></> : null}. {blocked ?? (waiting ? sentence(waiting.detail) : selfStarts ? "Goes there when the lead is free." : null)}</>;
    if (isCurrent(queue) && waiting && waiting.reason !== "blocked" && waiting.reason !== "start_unresolved")
      actions = <Button size="sm" className="h-7 px-2.5 text-xs" disabled={busy || send.asking} onClick={() => send.start({ kind: "thread" })}>Send now</Button>;
  } else if (refused !== null || current?.state === "refused") {
    title = "Start refused"; warn = true;
    body = <><span role="status">{refused ?? current?.error}</span>{queued || blocked ? <span className="block">{queued ?? blocked}</span> : null}</>;
    actions = <>{leadButton("Try again")}{gone ? null : addToQueue}</>;
  } else {
    title = gone ? "Needs a new lead" : "Needs a lead";
    body = gone
      ? <>The last one {GONE[gone.reason]} {formatRelativeTime(gone.retiredAt)}. The branch, the plan and the comments stay.{queued || blocked ? <span className="block">{queued ?? blocked}</span> : null}</>
      : queued ?? ["Not in the queue, so it does not start by itself.", blocked].filter(Boolean).join(" ");
    actions = <>{leadButton("Start lead")}{gone ? null : addToQueue}</>;
  }
  return (
    <section aria-label="Start" className="mb-2 rounded-md border border-border px-3 py-2 text-xs">
      <div className="flex min-h-6 items-center gap-2">
        <span className="text-muted-foreground">Start</span>
        {queue ? (
          <span className="ml-auto flex items-center gap-2">
            <IconButton label="Move up" icon="ArrowUp" disabled={busy || !spot?.earlier} onClick={() => move(spot!.earlier!.position)} />
            <IconButton label="Move down" icon="ArrowDown" disabled={busy || !spot?.later} onClick={() => move(spot!.later!.position)} />
            <Button asChild size="icon" variant="ghost" className="size-6 shrink-0 text-muted-foreground">
              <button type="button" aria-label="Take out of the queue" title={LEAVE_QUEUE_TIP} disabled={busy} onClick={() => void act(() => rpc.call("queueRemove", { taskId, actor: "owner" }))}><LeaveQueueIcon /></button>
            </Button>
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 gap-1.5 py-1">
        {spinning ? <Icon name="Spinner" className="mt-0.5 size-3 shrink-0 animate-spin" /> : null}
        <div className="min-w-0 flex-1">
          <div className={warn ? "font-medium text-warning" : "font-medium"}>{title}</div>
          <div className="text-muted-foreground [overflow-wrap:anywhere]">{body}</div>
          {error ? <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
        </div>
      </div>
      {form && !starting ? (
        <div className="grid gap-2 pb-1 pt-1">
          <StartLaterForm value={form} onChange={setForm} disabled={busy} />
          <div className="flex gap-2">
            <Button size="sm" className="h-7 px-2.5 text-xs" disabled={busy || lead.asking || !hasLaunch(form) || !!blockers.length} onClick={() => lead.start(launchOf(form))}>Start</Button>
            <Button size="sm" variant="ghost" className="h-7 px-2.5 text-xs" onClick={() => { setForm(null); setRefused(null); }}>Cancel</Button>
          </div>
        </div>
      ) : actions ? <div className="flex flex-wrap gap-2 pb-1 pt-1">{actions}</div> : null}
      {lead.dialog}
      {send.dialog}
      {choosing ? <ThreadChooserDialog kind="queue" taskId={taskId} projectId={projectId} onClose={() => setChoosing(false)} /> : null}
    </section>
  );
}

function MenuChoice({ title, hint, onSelect }: { title: string; hint: string; onSelect: () => void }) {
  return (
    <DropdownMenuItem onSelect={onSelect} className="grid gap-0.5">
      <span className="font-medium">{title}</span>
      <span className="text-xs text-muted-foreground">{hint}</span>
    </DropdownMenuItem>
  );
}

function SessionName({ threadId }: { threadId: string }) {
  const name = useThreadName(threadId);
  const open = useOpenThread();
  return <button type="button" title={name} className="max-w-full truncate align-bottom text-foreground hover:underline" onClick={() => open(threadId)}>{name}</button>;
}
