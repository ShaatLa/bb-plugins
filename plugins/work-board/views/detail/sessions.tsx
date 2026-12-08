import { useState } from "react";
import { IconButton } from "./icon-button.js";
import { cn } from "@/lib/utils";
import { THREAD_STATUS_META, formatRelativeTime } from "./meta.js";
import { ThreadPullRequestPill } from "./threads.js";
import { ThreadChooserDialog } from "./thread-chooser-dialog.js";
import type { Task, TaskPullRequest, TaskThread } from "../../shared/contract.js";
import { useOpenThread } from "../../components/open-thread";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { DelegationRpcContract } from "../../delegate/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { useTasksQuery } from "../../shell/data.js";

import { rolelessLabel, rolelessSummary, type RoleAvailability } from "../../session-roles/guidance";

const REACTIVATE = "__reactivate-lead";
const roleLabel = (thread: TaskThread, label: string) => (thread.role === "lead" ? (thread.historicalLead ? "Former lead" : "Active lead") : label);
const noRoleLabel = (availability?: RoleAvailability) => availability ? rolelessLabel(availability) : "No role";

/** The role of one attached session, set from the project's roles; a role removed from them stays visible, marked, until corrected. */
function RolePicker({ task, thread, roles, onError }: { task: Task; thread: TaskThread & { roleAvailability?: RoleAvailability }; roles: { key: string; label: string }[]; onError: (message: string | null) => void }) {
  const rpc = useRpc<DelegationRpcContract>();
  const [busy, setBusy] = useState(false);
  const retired = thread.role !== null && !roles.some((role) => role.key === thread.role);
  const change = async (value: string) => {
    setBusy(true);
    onError(null);
    try { await rpc.call("updateTaskThreadRole", { taskId: task.id, threadId: thread.threadId, role: value === "" ? null : value === REACTIVATE ? "lead" : value, expected: { role: thread.role, historicalLead: thread.historicalLead } }); }
    catch (error) { onError(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return (
    <select aria-label={`Role of ${thread.title || thread.threadId}`} value={thread.role ?? ""} disabled={busy || Boolean(task.archivedAt)} onChange={(event) => void change(event.target.value)}
      className="block h-6 max-w-full rounded bg-transparent pr-1 text-xs text-muted-foreground enabled:cursor-pointer enabled:hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
      <option value="">{noRoleLabel(thread.roleAvailability)}</option>
      {retired ? <option value={thread.role!}>{roleLabel(thread, thread.role!)} (removed)</option> : null}
      {/* The slot's holder reads Active lead and a replaced lead Former lead, from the stored fact: there is no second, plain Lead badge. */}
      {roles.map((role) => <option key={role.key} value={role.key}>{role.key === thread.role ? roleLabel(thread, role.label) : role.label}</option>)}
      {thread.role === "lead" && thread.historicalLead ? <option value={REACTIVATE}>Make active lead</option> : null}
    </select>
  );
}

/** The task's linked sessions in their own card, between the status card and the pause. */
export function TaskSessions({ task, threads, pullRequests, unavailableThreadIds }: { task: Task; threads: (TaskThread & { roleAvailability?: RoleAvailability })[]; pullRequests?: TaskPullRequest[]; unavailableThreadIds: string[] }) {
  const openThread = useOpenThread();
  const [choosing, setChoosing] = useState(false);
  const [roleError, setRoleError] = useState<string | null>(null);
  const catalog = useTasksQuery((client) => client.call("getSessionRoles", { projectId: task.projectId }), ["projects:changed"], [task.projectId]);
  // History of leads whose link cleanup removed (archived, deleted, missing, released): a stored read, since the thread list above already reconciled.
  const retired = useTasksQuery(async (client) => (await client.call("listTaskThreads", { taskId: task.id, reconcile: false })).retiredLeads ?? [], ["threads:changed"], [task.id], { relevantTaskIds: [task.id] });
  const needsRole = threads.filter((thread) => thread.role === null && thread.roleAvailability === "live").length;
  const currentLead = threads.find((thread) => thread.role === "lead" && !thread.historicalLead);
  const orderedThreads = currentLead ? [currentLead, ...threads.filter((thread) => thread !== currentLead)] : threads;
  return (
    <section aria-label="Sessions" className="mb-2 rounded-md border border-border px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-muted-foreground">Sessions</span>
        {needsRole ? <span className="text-muted-foreground">{rolelessSummary(needsRole)}</span> : null}
        {/* The add icon sits on the header's right edge, as the pause card puts its end time. */}
        <span className="ml-auto flex items-center">
          {!task.archivedAt ? <IconButton label="Send to another thread" icon="Plus" onClick={() => setChoosing(true)} /> : null}
        </span>
      </div>
      {/* One gap between all session rows, whatever their state or border. */}
      <div className="flex flex-col gap-1">
      {orderedThreads.map((thread) => {
        const meta = THREAD_STATUS_META[thread.liveStatus];
        const title = thread.title || thread.threadId;
        const isCurrentLead = thread === currentLead;
        return (
          <div
            key={thread.threadId}
            role={isCurrentLead ? "group" : undefined}
            aria-label={isCurrentLead ? "Current lead" : undefined}
            data-thread-status={thread.liveStatus}
            className={cn(
              "min-w-0 py-2",
              isCurrentLead && "border-b border-border",
              thread.liveStatus === "failed" && "rounded border border-destructive/60 bg-destructive/5 px-1 text-destructive",
            )}
          >
            {catalog.data
              ? <RolePicker task={task} thread={thread} roles={catalog.data.roles} onError={setRoleError} />
              : <div className="text-muted-foreground [overflow-wrap:anywhere]">{thread.role ? roleLabel(thread, thread.role) : noRoleLabel(thread.roleAvailability)}</div>}
            <button type="button" title={title} aria-label={`Open thread ${title}`}
              className="block w-full whitespace-normal text-left font-medium hover:underline [overflow-wrap:anywhere]"
              onClick={() => openThread(thread.threadId)}>
              {title}
            </button>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
              <span className={cn("inline-flex items-center gap-1", meta.textClassName)}>
                <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", meta.dotClassName)} />{meta.label}
              </span>
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {thread.presetName} · attached {formatRelativeTime(thread.attachedAt)}
                {thread.liveStatus === "failed" ? <span className="text-destructive"> · failed {formatRelativeTime(thread.updatedAt)}</span> : null}
              </span>
              <ThreadPullRequestPill pullRequest={pullRequests?.find((pr) => pr.threadIds.includes(thread.threadId))} unavailable={unavailableThreadIds.includes(thread.threadId)} />
            </div>
          </div>
        );
      })}
      {!threads.length && !retired.data?.length ? <span className="inline-block py-1 text-muted-foreground">None</span> : null}
      {retired.data?.map((lead) => <div key={lead.threadId} data-retired-lead={lead.reason} className="rounded py-2 text-muted-foreground">
        <div>Former lead</div>
        <div title={lead.title} className="font-medium [overflow-wrap:anywhere]">{lead.title || lead.threadId}</div>
        <div className="[overflow-wrap:anywhere]">{lead.presetName} · retired ({lead.reason}) {formatRelativeTime(lead.retiredAt)}</div>
      </div>)}
      </div>
      {roleError ? <p role="alert" className="py-1 text-destructive">{roleError}</p> : null}
      {choosing ? <ThreadChooserDialog kind="task" taskId={task.id} projectId={task.projectId} onClose={() => setChoosing(false)} /> : null}
    </section>
  );
}
