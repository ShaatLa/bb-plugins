import type { z } from "zod";
import { useEffect, useId, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { IconButton } from "./icon-button.js";
import { cn } from "@/lib/utils";
import { THREAD_STATUS_META, formatRelativeTime } from "./meta.js";
import { ThreadPullRequestPill } from "./threads.js";
import { ThreadChooserDialog } from "./thread-chooser-dialog.js";
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { entryId, entryThreads, needsAttention, planSessions, shortTitle, type HeldEntry, type SessionEntry } from "./session-list.js";
import { useSessionModel, useSessionModelStore, type SessionModelStore } from "./session-model.js";
import type { OracleSession, Task, TaskPullRequest, TaskThread } from "../../shared/contract.js";
import { useOpenThread } from "../../components/open-thread";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { DelegationRpcContract } from "../../delegate/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { ACTIVE_CARD_LIMIT_CODE } from "../../shared/active-limit.js";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

import { rolelessLabel, rolelessSummary, type RoleAvailability } from "../../session-roles/guidance";
import { isOracleRole, UI_ORACLE_ROLE } from "../../shared/session-roles.js";
import { ORACLE_NAMES } from "../../shared/oracle.js";

const REACTIVATE = "__reactivate-lead";
const roleLabel = (thread: TaskThread, label: string) => (thread.role === "lead" ? (thread.historicalLead ? "Former lead" : "Active lead") : label);
/** The role's box on the first line: as wide as its name needs, never more than the line's larger part, so the status stays beside it at narrow widths. */
const ROLE_BOX = "min-w-0 max-w-[65%] shrink";
const noRoleLabel = (availability?: RoleAvailability) => availability ? rolelessLabel(availability) : "No role";

type RoleRequest = z.infer<DelegationRpcContract["updateTaskThreadRole"]["input"]>;
/** The refusal of a role that needs a slot at a full limit: its code when the client keeps it, otherwise its exact message prefix. */
const isLimitRefusal = (error: unknown) => (typeof error === "object" && error !== null && "code" in error && error.code === ACTIVE_CARD_LIMIT_CODE) || errorMessage(error).startsWith(`${ACTIVE_CARD_LIMIT_CODE}:`);
/** The exception the owner is asked to confirm: the request the full limit refused, and the count the question showed for the tracker it was read in. */
interface OverLimitAsk { request: RoleRequest; projectId: string; count: number; limit: number; roleName: string }

/** The role of one attached session, set from the project's roles; a role removed from them stays visible, marked, until corrected. */
function RolePicker({ task, thread, roles, onError }: { task: Task; thread: TaskThread & { roleAvailability?: RoleAvailability }; roles: { key: string; label: string }[]; onError: (message: string | null) => void }) {
  const rpc = useRpc<DelegationRpcContract>();
  const tasksRpc = useTasksRpc();
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<OverLimitAsk | null>(null);
  const retired = thread.role !== null && !roles.some((role) => role.key === thread.role);
  const readOnly = Boolean(task.archivedAt);
  const selected = thread.role === null ? noRoleLabel(thread.roleAvailability) : retired ? `${roleLabel(thread, thread.role)} (removed)` : roleLabel(thread, roles.find((role) => role.key === thread.role)!.label);
  // A confirmation belongs to the card, tracker, session and role state it was asked for: when any of them changes it is dropped, never carried to another.
  useEffect(() => {
    if (ask && (ask.request.taskId !== task.id || ask.projectId !== task.projectId || ask.request.threadId !== thread.threadId || ask.request.expected.role !== thread.role || ask.request.expected.historicalLead !== thread.historicalLead)) setAsk(null);
  }, [ask, task.id, task.projectId, thread.threadId, thread.role, thread.historicalLead]);
  const change = async (value: string) => {
    const role = value === "" ? null : value === REACTIVATE ? "lead" : value;
    const request = { taskId: task.id, threadId: thread.threadId, role, expected: { role: thread.role, historicalLead: thread.historicalLead } };
    const projectId = task.projectId;
    setBusy(true);
    onError(null);
    try { await rpc.call("updateTaskThreadRole", request); }
    catch (error) {
      if (!isLimitRefusal(error)) onError(errorMessage(error));
      else {
        // The full limit refused the role: the owner is told the count and asked once. Without a readable count there is nothing to confirm, and the choice starts again.
        try {
          const limit = await tasksRpc.call("getActiveCardLimit", { projectId });
          if (limit.limit === null || limit.count < limit.limit) onError("The active-card limit has room again. Choose the role again");
          else setAsk({ request, projectId, count: limit.count, limit: limit.limit, roleName: value === REACTIVATE ? "Active lead" : roles.find((entry) => entry.key === role)?.label ?? String(role) });
        } catch (readError) { onError(`The active-card limit is full, but its count could not be read (${errorMessage(readError)}). Choose the role again`); }
      }
    }
    finally { setBusy(false); }
  };
  /** The same request, repeated once with the owner's confirmation for the tracker whose count was shown. */
  const confirm = async () => {
    if (!ask) return;
    const { request, projectId } = ask;
    setAsk(null);
    setBusy(true);
    onError(null);
    try { await rpc.call("updateTaskThreadRole", { ...request, overLimitConfirmation: { allowOverLimit: true, projectId } }); }
    catch (error) { onError(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const picker = (
    <select aria-label={`Role of ${thread.title || thread.threadId}`} value={thread.role ?? ""} disabled={busy || readOnly || ask !== null} onChange={(event) => void change(event.target.value)}
      className={cn("block h-6 truncate rounded bg-transparent pr-1 text-xs text-muted-foreground enabled:cursor-pointer enabled:hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring", readOnly ? "pointer-events-none w-full" : cn(ROLE_BOX, "w-auto"))}>
      <option value="">{noRoleLabel(thread.roleAvailability)}</option>
      {retired ? <option value={thread.role!}>{roleLabel(thread, thread.role!)} (removed)</option> : null}
      {/* The slot's holder reads Active lead and a replaced lead Former lead, from the stored fact: there is no second, plain Lead badge. */}
      {/* A catalog may still list Work Board's own `oracle`: it is not a choice. */}
      {roles.filter((role) => !isOracleRole(role.key) || role.key === thread.role).map((role) => <option key={role.key} value={role.key}>{role.key === thread.role ? roleLabel(thread, role.label) : role.label}</option>)}
      {thread.role === "lead" && thread.historicalLead ? <option value={REACTIVATE}>Make active lead</option> : null}
    </select>
  );
  const dialog = ask ? (
    <Dialog open onOpenChange={(open) => { if (!open) setAsk(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>The active-card limit is full</DialogTitle>
          <DialogDescription>{ask.count} of {ask.limit} active cards. Assign {ask.roleName} to {thread.title || thread.threadId} above the limit?</DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">This is an exception to the limit, recorded on the card and in the active-card log. Nothing is stopped; new starts wait while no slot is free.</p>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setAsk(null)}>Cancel</Button>
          <Button type="button" onClick={() => void confirm()}>Assign above the limit</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ) : null;
  // An open list shows the full name when opened; a list that cannot change has no such way, so its name is in a tooltip.
  return <>{readOnly ? <FullRoleName text={selected}>{picker}</FullRoleName> : picker}{dialog}</>;
}

/** The role of a session that cannot be changed: its text is clipped to the row, so the whole name shows on hover and on keyboard focus. */
function FullRoleName({ text, children }: { text: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className={cn(ROLE_BOX, "block rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring")}>{children}</span>
      </TooltipTrigger>
      <TooltipContent>{text}</TooltipContent>
    </Tooltip>
  );
}

type LinkedThread = TaskThread & { roleAvailability?: RoleAvailability };
interface RowContext {
  task: Task;
  roles: { key: string; label: string }[] | undefined;
  store: SessionModelStore;
  pullRequests?: TaskPullRequest[];
  unavailableThreadIds: string[];
  setRoleError: (message: string | null) => void;
  /** Tracks which entry has focus, so it stays where it is; absent for the lead, a group's members and the rows inside the opened disclosure. */
  hold: ((id: string, open: boolean) => void) | null;
  release: (id: string) => void;
}

/** Focus tracking of one list entry. When focus moves straight into another entry nothing is released: that entry's own focus event takes the hold over, so no render falls between the two and removes the control focus is on its way to. */
function holdProps(ctx: RowContext, id: string, open = false) {
  if (!ctx.hold) return {};
  return {
    "data-entry-id": id,
    onFocus: () => ctx.hold!(id, open),
    onBlur: (event: FocusEvent<HTMLElement>) => {
      const next = event.relatedTarget as Element | null;
      if (event.currentTarget.contains(next) || next?.closest("[data-entry-id]")) return;
      ctx.release(id);
    },
  };
}

const disclosureButton = "flex w-full items-center gap-1.5 rounded py-1 text-left text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";
const Chevron = ({ open }: { open: boolean }) => <Icon name="ChevronRight" aria-hidden className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />;

/**
 * One session on two lines. First: role and status. Second: model, title and time. The long values truncate; the full title is in the tooltip.
 * The pull request pill is last in the row's order, so the tab order stays role, title, pull request, and sits at the right of the first line.
 */
function SessionRow({ thread, ctx, current, nested }: { thread: LinkedThread; ctx: RowContext; current?: boolean; nested?: boolean }) {
  const openThread = useOpenThread();
  const meta = THREAD_STATUS_META[thread.liveStatus];
  const title = thread.title || thread.threadId;
  const roleLabelText = ctx.roles?.find((role) => role.key === thread.role)?.label;
  const shown = thread.title && thread.role ? shortTitle(thread.title, ctx.task.key, [roleLabelText ?? "", thread.role]) : title;
  const model = useSessionModel(ctx.store, thread.threadId, thread.liveStatus);
  const failed = thread.liveStatus === "failed";
  const time = formatRelativeTime(failed ? thread.updatedAt : thread.attachedAt);
  const pullRequest = ctx.pullRequests?.find((pr) => pr.threadIds.includes(thread.threadId));
  const unavailable = ctx.unavailableThreadIds.includes(thread.threadId);
  const hasPill = pullRequest !== undefined || unavailable;
  return (
    <div
      role={current ? "group" : undefined}
      aria-label={current ? "Current lead" : undefined}
      data-thread-status={thread.liveStatus}
      {...holdProps(ctx, thread.threadId)}
      className={cn(
        "relative flex min-w-0 flex-col gap-0.5 py-1.5",
        current && "border-b border-border",
        // px-2 is the inner space of the other highlighted rows; -mx-2 lets the box bleed into the section padding so the text stays on the sibling rows' and heading's edge.
        failed && "-mx-2 rounded border border-destructive/60 bg-destructive/5 px-2 text-destructive",
      )}
    >
      <div data-session-line="state" className={cn("flex min-h-6 min-w-0 items-center gap-1.5", hasPill && "pr-16")}>
        {ctx.roles
          ? <RolePicker task={ctx.task} thread={thread} roles={ctx.roles} onError={ctx.setRoleError} />
          : <FullRoleName text={thread.role ? roleLabel(thread, thread.role) : noRoleLabel(thread.roleAvailability)}><span className="block truncate text-muted-foreground">{thread.role ? roleLabel(thread, thread.role) : noRoleLabel(thread.roleAvailability)}</span></FullRoleName>}
        <span className={cn("inline-flex shrink-0 items-center gap-1 whitespace-nowrap", meta.textClassName)}>
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", meta.dotClassName)} />{meta.label}
        </span>
      </div>
      <div data-session-line="detail" className="flex min-w-0 items-center gap-1.5">
        {/* While the model is unread or unreadable, the preset's name stands in; it claims nothing about the current model. */}
        <span className="min-w-0 max-w-[60%] shrink-0 truncate text-muted-foreground" title={model ? model : "Preset"}>{model ?? thread.presetName}</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" aria-label={`Open thread ${title}`} className="min-w-0 flex-auto truncate text-left font-medium hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onClick={() => openThread(thread.threadId)}>{shown}</button>
          </TooltipTrigger>
          <TooltipContent>{title}</TooltipContent>
        </Tooltip>
        <span className={cn("shrink-0 whitespace-nowrap", !failed && "text-muted-foreground")} title={`${failed ? "Failed" : "Attached"} ${time}`}>{time}</span>
      </div>
      {hasPill ? (
        // Centred on the first line (min-h-6 below the row's top padding); a failed row's box is padded by px-2, so the pill keeps inside it.
        <span data-session-pill className={cn("absolute top-[1.125rem] flex -translate-y-1/2 items-center", failed ? "right-2" : "right-0")}>
          <ThreadPullRequestPill pullRequest={pullRequest} unavailable={unavailable} />
        </span>
      ) : null}
    </div>
  );
}

/** The card's own Oracle: not a worker, so it has no role picker and no live status, only its chat and when it began or ended. */
function OracleRow({ session, taskKey }: { session: OracleSession; taskKey: string }) {
  const openThread = useOpenThread();
  const name = ORACLE_NAMES[session.role === UI_ORACLE_ROLE ? "ui" : "decision"];
  const title = `${name} · ${taskKey}`;
  return (
    <div data-oracle-session={session.threadId} className="flex min-w-0 items-center gap-1.5 py-1.5">
      <span className="shrink-0 text-muted-foreground">{name}</span>
      <button type="button" aria-label={`Open thread ${title}`} className="min-w-0 flex-auto truncate text-left font-medium hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onClick={() => openThread(session.threadId)}>{title}</button>
      <span className="shrink-0 whitespace-nowrap text-muted-foreground">{session.endedAt === null ? "started" : "ended"} {formatRelativeTime(session.endedAt ?? session.startedAt)}</span>
    </div>
  );
}

/** Sessions with the same role and the same original title, one expandable row; the members use the single-session row. */
function GroupRow({ group, ctx, open, onToggle }: { group: Extract<SessionEntry<LinkedThread>, { type: "group" }>; ctx: RowContext; open: boolean; onToggle: () => void }) {
  const panel = useId();
  const label = ctx.roles?.find((role) => role.key === group.role)?.label ?? group.role;
  const counts = (["working", "starting", "failed"] as const).map((status) => [status, group.members.filter((member) => member.liveStatus === status).length] as const).filter(([, count]) => count > 0);
  return (
    <div {...holdProps(ctx, group.id, open)}>
      <button type="button" aria-expanded={open} aria-controls={panel} onClick={onToggle} className={disclosureButton}>
        <Chevron open={open} />
        <span className="min-w-0 truncate font-medium text-foreground">{label} ×{group.members.length}</span>
        {counts.map(([status, count]) => <span key={status} className={cn("shrink-0 whitespace-nowrap", THREAD_STATUS_META[status].textClassName)}>{count} {status}</span>)}
      </button>
      <div id={panel} hidden={!open} className="ml-2 border-l border-border pl-2">
        {open ? group.members.map((member) => <SessionRow key={member.threadId} thread={member} ctx={{ ...ctx, hold: null }} nested />) : null}
      </div>
    </div>
  );
}

/** The task's linked sessions in their own card, between the status card and the pause. */
export function TaskSessions({ task, threads, pullRequests, unavailableThreadIds }: { task: Task; threads: LinkedThread[]; pullRequests?: TaskPullRequest[]; unavailableThreadIds: string[] }) {
  const [choosing, setChoosing] = useState(false);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [groupOpen, setGroupOpen] = useState<Record<string, boolean>>({});
  const [held, setHeld] = useState<(HeldEntry & { open: boolean }) | null>(null);
  // Focus is on the counted button or in the opened part: the disclosure keeps its shape, whatever the count becomes, until focus leaves it.
  const [disclosureFocus, setDisclosureFocus] = useState(false);
  const disclosure = useRef<HTMLDivElement>(null);
  // A control that left the page takes no blur event with it: forget focus the disclosure no longer holds.
  useEffect(() => { if (disclosureFocus && !disclosure.current?.contains(document.activeElement)) setDisclosureFocus(false); });
  const morePanel = useId();
  const store = useSessionModelStore();
  const catalog = useTasksQuery((client) => client.call("getSessionRoles", { projectId: task.projectId }), ["projects:changed"], [task.projectId]);
  // History of leads whose link cleanup removed (archived, deleted, missing, released): a stored read, since the thread list above already reconciled.
  const stored = useTasksQuery(async (client) => {
    const { retiredLeads, oracleSessions } = await client.call("listTaskThreads", { taskId: task.id, reconcile: false });
    return { retired: retiredLeads ?? [], oracle: oracleSessions ?? [] };
  }, ["threads:changed"], [task.id], { relevantTaskIds: [task.id] });
  const needsRole = threads.filter((thread) => thread.role === null && thread.roleAvailability === "live").length;
  const plan = planSessions(threads, held);
  const history = stored.data?.retired ?? [];
  const oracle = stored.data?.oracle ?? [];
  const hiddenCount = plan.hidden.reduce((sum, entry) => sum + entryThreads(entry).length, 0) + history.length;
  // A single hidden row is shown at once: a button for it would hide no more than it costs.
  // It stays shown while a row it would have hidden has focus: removing that row, or the one beside it, takes the focus away.
  const heldInline = held !== null && !held.pinned && plan.hidden.some((entry) => entryId(entry) === held.id);
  const collapse = disclosureFocus || (hiddenCount > 1 && !heldInline);
  const base: RowContext = { task, roles: catalog.data?.roles, store, pullRequests, unavailableThreadIds, setRoleError, hold: null, release: (id) => setHeld((current) => (current?.id === id ? null : current)) };
  const priorityCtx: RowContext = { ...base, hold: (id, open) => setHeld({ id, pinned: true, open }) };
  const hiddenCtx: RowContext = { ...base, hold: (id, open) => setHeld({ id, pinned: false, open }) };
  // A group is open by default while it holds a session that needs attention, and opens when one newly does.
  const attentionKey = threads.filter(needsAttention).map((thread) => thread.threadId).join(",");
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    const now = new Set(attentionKey ? attentionKey.split(",") : []);
    const before = seen.current;
    seen.current = now;
    if (!before) return;
    const opened = [...plan.priority, ...plan.hidden].filter((entry) => entry.type === "group" && entry.members.some((member) => now.has(member.threadId) && !before.has(member.threadId)));
    if (opened.length) setGroupOpen((current) => ({ ...current, ...Object.fromEntries(opened.map((entry) => [(entry as { id: string }).id, true])) }));
  }, [attentionKey]);
  // A group opens by default while it holds a session that needs attention, and stays open while focus is in it after the last one stopped.
  const defaultOpen = (entry: Extract<SessionEntry<LinkedThread>, { type: "group" }>) => entry.members.some(needsAttention) || (held?.id === entry.id && held.open);
  const renderEntry = (entry: SessionEntry<LinkedThread>, rowCtx: RowContext) => entry.type === "group"
    ? <GroupRow key={entry.id} group={entry} ctx={rowCtx} open={groupOpen[entry.id] ?? defaultOpen(entry)} onToggle={() => setGroupOpen((current) => ({ ...current, [entry.id]: !(current[entry.id] ?? defaultOpen(entry)) }))} />
    : <SessionRow key={entry.thread.threadId} thread={entry.thread} ctx={rowCtx} />;
  const historyRows = history.map((lead) => (
    <div key={lead.threadId} data-retired-lead={lead.reason} className="flex min-w-0 items-center gap-1.5 rounded py-1.5 text-muted-foreground">
      <span className="w-[4.5rem] max-w-[30%] shrink-0 truncate">Former lead</span>
      <span title={lead.title} className="min-w-0 flex-auto truncate font-medium">{lead.title || lead.threadId}</span>
      <span className="min-w-0 shrink-[4] truncate">{lead.presetName} · retired ({lead.reason}) {formatRelativeTime(lead.retiredAt)}</span>
    </div>
  ));
  return (
    <TooltipProvider delayDuration={300}>
    <section aria-label="Sessions" className="mb-2 rounded-md border border-border px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-muted-foreground">Sessions</span>
        {/* The counts stay in the header when the list is collapsed; a leader's history is not counted. */}
        <span className="text-muted-foreground">{plan.total + oracle.length} total</span>
        {plan.working ? <span className={THREAD_STATUS_META.working.textClassName}>{plan.working} working</span> : null}
        {plan.failed ? <span className={THREAD_STATUS_META.failed.textClassName}>{plan.failed} failed</span> : null}
        {needsRole ? <span className="text-muted-foreground">{rolelessSummary(needsRole)}</span> : null}
        {/* The add icon sits on the header's right edge, as the pause card puts its end time. */}
        <span className="ml-auto flex items-center">
          {!task.archivedAt ? <IconButton label="Send to another thread" icon="Plus" onClick={() => setChoosing(true)} /> : null}
        </span>
      </div>
      <div className="flex flex-col gap-1">
        {plan.lead ? <SessionRow thread={plan.lead} ctx={base} current /> : null}
        {plan.priority.map((entry) => renderEntry(entry, priorityCtx))}
        {oracle.map((session) => <OracleRow key={session.threadId} session={session} taskKey={task.key} />)}
        {collapse ? (
          <div
            ref={disclosure}
            className="flex flex-col gap-1"
            onFocus={() => setDisclosureFocus(true)}
            onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDisclosureFocus(false); }}
          >
            <button type="button" aria-expanded={moreOpen} aria-controls={morePanel} onClick={() => setMoreOpen((open) => !open)} className={disclosureButton}>
              <Chevron open={moreOpen} />{hiddenCount} more {hiddenCount === 1 ? "session" : "sessions"}
            </button>
            <div id={morePanel} hidden={!moreOpen} className="flex flex-col gap-1">
              {moreOpen ? <>{plan.hidden.map((entry) => renderEntry(entry, hiddenCtx))}{historyRows}</> : null}
            </div>
          </div>
        ) : <>{plan.hidden.map((entry) => renderEntry(entry, hiddenCtx))}{historyRows}</>}
        {!threads.length && !history.length && !oracle.length ? <span className="inline-block py-1 text-muted-foreground">None</span> : null}
      </div>
      {roleError ? <p role="alert" className="py-1 text-destructive">{roleError}</p> : null}
      {choosing ? <ThreadChooserDialog kind="task" taskId={task.id} projectId={task.projectId} onClose={() => setChoosing(false)} /> : null}
    </section>
    </TooltipProvider>
  );
}
