import { useEffect, useId, useRef, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { ManagerChangeDialog, NO_MANAGER } from "../components/manager-change-dialog.js";
import { DisclosureSummary } from "../components/disclosure.js";
import { formatRelativeTime } from "./activity/time.js";
import { useThreadNames } from "../components/thread-names.js";
import { useOrderClock, useTasksQuery, useTasksRpc } from "../shell/data.js";
import { InfoButton, SelectRow, SettingsCard, SwitchRow, useSaveStatus } from "./settings-card.js";

const SUMMARY = "Work Board watches for tasks that look stuck. Only a PR closed without merging reaches the manager; the other stale states show on the board:";
const CONDITIONS = [
  ["In progress", "no working session"],
  ["In review", "no open pull request, and none merged in the last 2 hours"],
  ["In testing", "no open or merged pull request"],
  ["In review or In testing", "Work Board cannot read the pull request from GitHub"],
  ["Any of these or Bugfix", "a pull request closed without merging"],
] as const;
const DETAILS = [
  "Tasks waiting on an unfinished blocker and ongoing epics are skipped.",
  "A task is reported after it has been stuck for 10 minutes, then again only if it recovers and gets stuck again.",
  "Turning notices off and on again starts over.",
  "With Automatic pause on, these states also remind the card's executor session. A card with a lead gets the stopped-lead reminder instead of the no-working-session one.",
];
const STATE_TEXT = {
  off: "Off: no notices are sent.",
  live: "On: notices go to the manager thread.",
  switching: "Switching off: a notice is still being sent.",
};

type ManagerThread = Awaited<ReturnType<ReturnType<typeof useSdk>["threads"]["list"]>>[number];
const threadTitle = (thread: ManagerThread) => thread.title || thread.titleFallback || "Untitled thread";
const noManager = NO_MANAGER;
const selectable = (thread: ManagerThread) => thread.archivedAt == null && thread.deletedAt == null
  && thread.visibility !== "hidden" && thread.status !== "stopping";

function ManagerPicker({ projectId, value, disabled, onChange, labelPrefix = "Manager thread", emptyLabel = noManager }: {
  projectId: string | null; value: string; disabled: boolean; onChange: (value: string, title: string) => void; labelPrefix?: string; emptyLabel?: string;
}) {
  const sdk = useSdk();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [threads, setThreads] = useState<ManagerThread[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [byId, setById] = useState<ManagerThread>();
  const names = useThreadNames(value ? [value] : []);
  const selected = threads?.find((thread) => thread.id === value) ?? (byId?.id === value ? byId : undefined);
  const label = selected ? threadTitle(selected) : value ? names.get(value) ?? value : emptyLabel;
  const exactId = search.trim();

  useEffect(() => {
    if (!open || !projectId) return;
    const abort = new AbortController();
    const load = async () => {
      const found = new Map<string, ManagerThread>();
      const limit = 100;
      for (let offset = 0; !abort.signal.aborted; offset += limit) {
        const page = await sdk.threads.list({ projectId, archived: false, limit, offset, signal: abort.signal });
        for (const thread of page.filter(selectable)) found.set(thread.id, thread);
        if (page.length < limit) return [...found.values()];
      }
    };
    void load().then((result) => {
      if (!abort.signal.aborted) setThreads(result);
    }, () => {
      if (!abort.signal.aborted) setLoadFailed(true);
    });
    return () => abort.abort();
  }, [open, projectId, sdk]);

  useEffect(() => {
    if (!open || !/^thr_[A-Za-z0-9_-]+$/.test(exactId) || threads?.some((thread) => thread.id === exactId)) return;
    const abort = new AbortController();
    void sdk.threads.list({ threadIds: [exactId], archived: false, limit: 1, signal: abort.signal }).then((result) => {
      if (!abort.signal.aborted) setById(result.find(thread => (!projectId || thread.projectId === projectId) && selectable(thread)));
    }, () => {
      if (!abort.signal.aborted) setById(undefined);
    });
    return () => abort.abort();
  }, [exactId, open, projectId, sdk, threads]);

  const choose = (next: string, title: string) => { onChange(next, title); setOpen(false); };
  const options = threads ?? [];
  const exactMatch = byId?.id === exactId && !options.some((thread) => thread.id === exactId) ? byId : undefined;
  const filter = exactId.toLocaleLowerCase();
  const matches = options.filter((thread) => thread.id === exactId || threadTitle(thread).toLocaleLowerCase().includes(filter));
  return (
    <Popover open={open} onOpenChange={(next) => {
      setOpen(next);
      if (next) { setSearch(""); setLoadFailed(false); setThreads(undefined); }
    }}>
      <PopoverTrigger asChild>
        <Button type="button" size="sm" variant="outline" aria-label={`${labelPrefix}: ${label}`} disabled={disabled}
          className="h-8 min-w-0 flex-1 justify-between gap-2 border-input px-2.5 font-normal sm:w-64">
          <span className="truncate" title={label}>{label}</span>
          <Icon name="ChevronDown" className="size-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[var(--radix-popover-trigger-width)] min-w-52 max-w-[var(--radix-popover-content-available-width)] p-0">
        <Command label="Search threads" shouldFilter={false}>
          <CommandInput placeholder="Search by thread name" value={search} onValueChange={setSearch} />
          <CommandList>
            {!filter ? <CommandItem value={emptyLabel} onSelect={() => choose("", emptyLabel)}>{emptyLabel}</CommandItem> : null}
            {(exactMatch ? [...matches, exactMatch] : matches).map((thread) => (
              <CommandItem key={thread.id} value={thread.id} onSelect={() => choose(thread.id, threadTitle(thread))}>
                <span className="truncate" title={threadTitle(thread)}>{threadTitle(thread)}</span>
              </CommandItem>
            ))}
            {loadFailed ? <p role="alert" className="px-2 py-2 text-xs text-destructive">Couldn't load threads. Reopen the picker to try again.</p>
              : projectId && !threads ? <p role="status" className="px-2 py-2 text-xs text-muted-foreground">Loading project threads…</p>
              : <CommandEmpty>No matching threads.</CommandEmpty>}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** Automatic pause and the work queue: two per-project settings read together through `config.get`. */
function ManagerControls({ projectId, save }: { projectId: string; save: ReturnType<typeof useSaveStatus> }) {
  const stamp = useOrderClock();
  const query = useTasksQuery((client) => { const readAt = stamp(); return client.call("config.get", { projectId }).then((data) => ({ ...data, readAt })); }, ["projects:changed"], [projectId]);
  return (
    <div className="space-y-3">
      <OracleControls projectId={projectId} />
      <StoppedLeads projectId={projectId} save={save} value={query.data?.values.leadIdleNotices} minutes={query.data?.values.leadIdleMinutes} refresh={query.refresh} />
      <AutomaticPause projectId={projectId} save={save} value={query.data?.values.autoPause} refresh={query.refresh} />
      <WorkQueueMode projectId={projectId} save={save} value={query.data?.values.queueMode} refresh={query.refresh} />
      <QueueDispatchMode projectId={projectId} value={query.data?.values.queueDispatchMode} refresh={query.refresh} />
      <PlanScopeNotice projectId={projectId} save={save} value={query.data?.values.notifyManagerOnPlanScopeChange} refresh={query.refresh} />
      <SteerVerdicts projectId={projectId} save={save} value={query.data?.values.steerReviewerVerdicts} refresh={query.refresh} />
      <QueueReminders projectId={projectId} save={save} repeat={query.data?.values.queueReminderRepeat} minutes={query.data?.values.queueReminderIntervalMinutes} refresh={query.refresh} />
      <WorkingNotStarted projectId={projectId} save={save} value={query.data?.values.workingNotStartedMode} refresh={query.refresh} />
      {query.error && !query.data ? <p role="alert" className="text-xs text-destructive">{query.error}</p> : null}
    </div>
  );
}

function OracleControls({ projectId }: { projectId: string }) {
  const sdk = useSdk();
  const rpc = useTasksRpc();
  const query = useTasksQuery(client => client.call("getOracleSettings", { projectId }), ["projects:changed"], [projectId]);
  const [projects, setProjects] = useState<Awaited<ReturnType<typeof sdk.projects.list>>>([]);
  const [draftProject, setDraftProject] = useState<string>();
  const bindingEdited = useRef(false);
  const [draftThread, setDraftThread] = useState("");
  const [error, setError] = useState("");
  const pending = useRef<string | null>(null);
  const acknowledged = useRef<string | null>(null);
  useEffect(() => {
    if (query.data && acknowledged.current === JSON.stringify([query.data.bbProjectId, query.data.threadId])) acknowledged.current = null;
  }, [query.data]);
  useEffect(() => { if (!bindingEdited.current && draftProject === undefined && query.data) { setDraftProject(query.data.bbProjectId ?? ""); setDraftThread(query.data.threadId ?? ""); } }, [draftProject, query.data]);
  const save = async (bbProjectId: string | null, threadId: string | null) => {
    const key = JSON.stringify([bbProjectId, threadId]);
    const stored = JSON.stringify([query.data?.bbProjectId ?? null, query.data?.threadId ?? null]);
    if (pending.current === key || acknowledged.current === key || (!pending.current && stored === key)) return;
    pending.current = key;
    try { setError(""); await rpc.call("updateOracleBinding", { projectId, bbProjectId, threadId }); if (pending.current === key) acknowledged.current = key; await query.refresh(); }
    catch (e) { if (pending.current === key) setError(e instanceof Error ? e.message : "Could not save Oracle session"); }
    finally { if (pending.current === key) pending.current = null; }
  };
  const commit = () => { if (draftProject && draftThread) void save(draftProject, draftThread.trim()); };
  return <div className="space-y-2 rounded-lg border border-border p-3 text-sm">
    <div className="flex items-center justify-between gap-3"><div><div className="font-medium">Oracle session</div><div className="text-xs text-muted-foreground">Test: receives a copy of each decision question; you still decide. Autonomous: decision questions go to this session instead of you; it answers with the work_board_answer_oracle_question tool (not the CLI). Checks, permissions and approvals stay with you. A silent session stays assigned until you answer or take over.</div></div>
      <div className="flex flex-wrap gap-2"><select aria-label="Oracle BB project" value={draftProject ?? ""} onFocus={() => { void Promise.resolve().then(() => sdk.projects.list({ includePersonal: true })).then(setProjects, () => setError("Could not load BB projects")); }} onChange={event => { bindingEdited.current = true; setDraftProject(event.target.value); setDraftThread(""); }}>
        <option value="">Choose project</option>{draftProject && !projects.some(project => project.id === draftProject) ? <option value={draftProject}>{draftProject}</option> : null}{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
      <ManagerPicker labelPrefix="Oracle thread" emptyLabel="No Oracle session" key={draftProject} projectId={draftProject || null} value={draftThread} disabled={!draftProject} onChange={id => { bindingEdited.current = true; setDraftThread(id); if (id && draftProject) void save(draftProject, id); }} />
      <input aria-label="Oracle thread ID" value={draftThread} placeholder="thr_…" onChange={event => { bindingEdited.current = true; setDraftThread(event.target.value); }} onBlur={commit} onKeyDown={event => { if (event.key === "Enter") commit(); }} />
      <Button size="sm" variant="outline" onClick={() => { bindingEdited.current = true; setDraftThread(""); void save(null, null); }}>Clear</Button></div></div>
    <label className="flex justify-between gap-3">Oracle mode <select aria-label="Oracle mode" value={query.data?.mode ?? "test"} onChange={event => { const mode = event.target.value === "autonomous" ? "autonomous" : "test"; setError(""); void rpc.call("updateOracleMode", { projectId, mode }).then(() => query.refresh()).catch(e => setError(e instanceof Error ? e.message : "Could not save Oracle mode")); }}><option value="test">Test</option><option value="autonomous">Autonomous</option></select></label>
    {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
  </div>;
}

const WORKING_NOT_STARTED_MODES = [["off", "Off"], ["measure", "Measure only"], ["remind", "Remind"]] as const;

/** Whether the session that works on a card still in Backlog or Todo is reminded to set its status; Measure only records the figures without sending. */
function WorkingNotStarted({ projectId, save, value, refresh }: { projectId: string; save: ReturnType<typeof useSaveStatus>; value: unknown; refresh: () => Promise<unknown> }) {
  const rpc = useTasksRpc();
  const mode = typeof value === "string" ? value : "off";
  return <label className="flex items-center justify-between gap-3 text-sm">Remind a session working on a not-started card
    <select aria-label="Working on a not-started card" value={mode} disabled={value === undefined} onChange={event => {
      void save.track(async () => { await rpc.call("config.set", { projectId, key: "workingNotStartedMode", value: event.target.value }); await refresh(); }, undefined, "workingNotStartedMode");
    }} className="rounded border border-border bg-background px-2 py-1">
      {WORKING_NOT_STARTED_MODES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
  </label>;
}

function AutomaticPause({ projectId, save, value, refresh }: { projectId: string; save: ReturnType<typeof useSaveStatus>; value: unknown; refresh: () => Promise<unknown> }) {
  const rpc = useTasksRpc();
  const checked = value === "on" || value === "ab"; // a stored A/B trial reads as On
  return <label className="flex items-center justify-between gap-3 text-sm">Automatic pause
    <Switch aria-label="Automatic pause" checked={checked} disabled={value === undefined} onCheckedChange={checked => {
      const mode = checked ? "on" : "off";
      void save.track(async () => { await rpc.call("updatePauseMode", { projectId, mode }); await refresh(); }, undefined, "autoPause");
    }} />
  </label>;
}

function WorkQueueMode({ projectId, save, value, refresh }: { projectId: string; save: ReturnType<typeof useSaveStatus>; value: unknown; refresh: () => Promise<unknown> }) {
  const rpc = useTasksRpc();
  return <label className="flex items-center justify-between gap-3 text-sm">Work queue
    <Switch aria-label="Work queue" checked={(value ?? "on") === "on"} disabled={value === undefined} onCheckedChange={checked => {
      const mode = checked ? "on" : "off";
      void save.track(async () => { await rpc.call("updateQueueMode", { projectId, mode }); await refresh(); }, undefined, "queueMode");
    }} />
  </label>;
}

/** The stopped-lead reminder's own switch and grace, saved on change and on leaving the field. */
function StoppedLeads({ projectId, save, value, minutes, refresh }: { projectId: string; save: ReturnType<typeof useSaveStatus>; value: unknown; minutes: unknown; refresh: () => Promise<unknown> }) {
  const rpc = useTasksRpc();
  const errorId = useId();
  const [draft, setDraft] = useState<string>();
  const stored = typeof minutes === "number" ? String(minutes) : "";
  const shown = draft ?? stored;
  const valid = /^\d+$/.test(shown) && Number(shown) >= 1 && Number(shown) <= 1440;
  const write = (key: "leadIdleNotices" | "leadIdleMinutes", next: string | number) => save.track(async () => { await rpc.call("config.set", { projectId, key, value: next }); await refresh(); }, undefined, key);
  const commit = () => {
    if (draft === undefined || !valid) return;
    if (draft === stored) return setDraft(undefined);
    void write("leadIdleMinutes", Number(draft)).then((saved) => { if (saved) setDraft((current) => current === draft ? undefined : current); });
  };
  return <SwitchRow label="Remind stopped leads" checked={(value ?? "on") === "on"} disabled={value === undefined}
    onChange={checked => void write("leadIdleNotices", checked ? "on" : "off")}
    hint="Reminds a stopped card's lead, then tells the manager."
    details="Applies to every open card outside Backlog. A working child session, a queued message, background work, a Slots run, an owner question, an unfinished predecessor, a pause, a plan in your review or a blocked or ready report all count as something to wait for.">
    {(value ?? "on") === "on" ? <div className="space-y-1">
      <label className="flex flex-wrap items-center justify-between gap-2 text-sm">Minutes stopped before the reminder, and again before the manager
        <Input type="number" min={1} max={1440} aria-label="Stopped-lead minutes" aria-invalid={draft !== undefined && !valid} aria-describedby={draft !== undefined && !valid ? errorId : undefined}
          className="h-8 w-20 px-2" value={shown} disabled={minutes === undefined} onChange={event => setDraft(event.target.value)} onBlur={commit} onKeyDown={event => { if (event.key === "Enter") commit(); }} />
      </label>
      {draft !== undefined && !valid ? <p id={errorId} role="alert" className="text-xs text-destructive">Not saved: enter a whole number from 1 to 1440.</p> : null}
    </div> : null}
  </SwitchRow>;
}

const QUEUE_DISPATCH_MODES = [["remind", "Remind the manager"], ["auto", "Start automatically"]] as const;

/** The per-project queue dispatch mode: remind the manager for ready cards, or automatically dispatch existing-lead and unassigned heads. Saved on change; a failed write is shown in the row and the select keeps the stored value. */
function QueueDispatchMode({ projectId, value, refresh }: { projectId: string; value: unknown; refresh: () => Promise<unknown> }) {
  const rpc = useTasksRpc();
  const own = useSaveStatus();
  const failure = own.status.failures.queueDispatchMode;
  const mode = value === "auto" ? "auto" : "remind";
  return <SelectRow label="Queue dispatch mode" value={mode} options={QUEUE_DISPATCH_MODES} disabled={value === undefined || own.busy}
    hint="Choose whether ready queued cards remind the manager or start automatically."
    details="Remind the manager keeps manual Start and sends reminders for ready heads. Start automatically sends a lead's next card or launches the first eligible card with no lead in a new lead session."
    onChange={next => { void own.track(async () => { await rpc.call("config.set", { projectId, key: "queueDispatchMode", value: next }); await refresh(); }, undefined, "queueDispatchMode"); }}>
    {failure ? <p role="alert" className="text-xs text-destructive">Failed: {failure.error}</p> : null}
  </SelectRow>;
}

/** Whether the manager is told when a scope change of an approved plan is saved; the change is logged on the card either way. */
function PlanScopeNotice({ projectId, save, value, refresh }: { projectId: string; save: ReturnType<typeof useSaveStatus>; value: unknown; refresh: () => Promise<unknown> }) {
  const rpc = useTasksRpc();
  return <label className="flex items-center justify-between gap-3 text-sm">Tell the manager about plan scope changes
    <Switch aria-label="Tell the manager about plan scope changes" checked={(value ?? "on") === "on"} disabled={value === undefined} onCheckedChange={checked => {
      void save.track(async () => { await rpc.call("config.set", { projectId, key: "notifyManagerOnPlanScopeChange", value: checked ? "on" : "off" }); await refresh(); }, undefined, "notifyManagerOnPlanScopeChange");
    }} />
  </label>;
}

/** Whether a reviewer's verdict reaches its lead during a running turn instead of waiting in the queue. */
function SteerVerdicts({ projectId, save, value, refresh }: { projectId: string; save: ReturnType<typeof useSaveStatus>; value: unknown; refresh: () => Promise<unknown> }) {
  const rpc = useTasksRpc();
  return <label className="flex items-center justify-between gap-3 text-sm">Steer plan reviewer verdicts into the recipient's running turn
    <Switch aria-label="Steer plan reviewer verdicts into the recipient's running turn" checked={(value ?? "off") === "on"} disabled={value === undefined} onCheckedChange={checked => {
      void save.track(async () => { await rpc.call("config.set", { projectId, key: "steerReviewerVerdicts", value: checked ? "on" : "off" }); await refresh(); }, undefined, "steerReviewerVerdicts");
    }} />
  </label>;
}

/** Whether the manager is reminded again, and how often, while ready cards wait and no work is going on. */
function QueueReminders({ projectId, save, repeat, minutes, refresh }: { projectId: string; save: ReturnType<typeof useSaveStatus>; repeat: unknown; minutes: unknown; refresh: () => Promise<unknown> }) {
  const rpc = useTasksRpc();
  const write = (key: "queueReminderRepeat" | "queueReminderIntervalMinutes", value: boolean | number) => void save.track(async () => { await rpc.call("config.set", { projectId, key, value }); await refresh(); }, undefined, key);
  const options = [30, 60, 120, 240, 480, 1440];
  const current = typeof minutes === "number" ? minutes : 120;
  return <div className="space-y-2">
    <label className="flex items-center justify-between gap-3 text-sm">Repeat queue reminders while idle
      <Switch aria-label="Repeat queue reminders" checked={repeat === true} disabled={repeat === undefined} onCheckedChange={checked => write("queueReminderRepeat", checked)} />
    </label>
    {repeat === true ? <label className="flex items-center justify-between gap-3 text-sm">Remind every
      <select aria-label="Queue reminder interval" value={current} onChange={event => write("queueReminderIntervalMinutes", Number(event.target.value))} className="rounded border border-border bg-background px-2 py-1">
        {(options.includes(current) ? options : [...options, current].sort((a, b) => a - b)).map(value => <option key={value} value={value}>{value >= 60 ? `${value / 60} h` : `${value} min`}</option>)}
      </select>
    </label> : null}
  </div>;
}

/** Owner-only setting: the platform cannot tell the app from an agent, so a change is only recorded and shown here. */
export function AttentionSettings({ projectId }: { projectId: string }) {
  const rpc = useTasksRpc();
  const stamp = useOrderClock();
  const query = useTasksQuery((client) => { const readAt = stamp(); return client.call("getAttentionSettings", { projectId }).then((data) => ({ ...data, readAt })); }, ["projects:changed", "settings:changed"], [projectId]);
  // The manager the last write stored; it wins over every read that started before that write, including a failed one.
  const [managerAck, setManagerAck] = useState<{ manager: string | null; at: number }>();
  const saving = useSaveStatus();
  const { status: save, busy, track } = saving;
  const switchHint = useId();
  // A replacement or removal of a set manager waits here for the owner's confirmation.
  const [confirming, setConfirming] = useState<{ id: string; title: string; claimId?: string } | null>(null);
  const settings = query.data;
  // The controls stay locked until the refreshed settings land, so a second pick sees the manager just set.
  const run = (key: string, action: () => Promise<unknown>) => track(async () => { await action(); await query.refresh(); }, undefined, key);
  const setMode = (mode: "off" | "live") => run("mode", () => rpc.call("updateAttentionMode", { projectId, mode }));
  const mode = settings?.state.effective.mode ?? "off";
  const switching = settings?.state.switchingOff ?? false;
  const shown = switching ? "switching" : mode;
  const previousManager = settings?.managerPrevious;
  const previousNames = useThreadNames(previousManager ? [previousManager] : []);
  const current = (managerAck && managerAck.at > (settings?.readAt ?? 0) ? managerAck.manager : settings?.manager) ?? "";
  const currentNames = useThreadNames(current ? [current] : []);
  const unresolved = settings?.unresolvedAttempts.length ?? 0;
  const saveManager = (id: string) => run("manager", async () => {
    const result = await rpc.call("updateAttentionManager", { projectId, manager: id || null });
    setManagerAck({ manager: result.manager, at: stamp() });
  });
  // Picking is the commit gesture; picking the current manager again does nothing.
  const pick = (id: string, title: string) => {
    if (id === current) return;
    if (current) setConfirming({ id, title });
    else void saveManager(id);
  };
  const claimId = current === settings?.manager ? settings.managerClaimId : null;
  const revertClaim = (id: string) => run("manager", async () => {
    const result = await rpc.call("revertAttentionManagerClaim", { projectId, claimId: id });
    setManagerAck({ manager: result.manager, at: stamp() });
  });
  const retryOffered = settings?.unresolvedAttempts.some((attempt) => attempt.canRetry) ?? false;
  // One hint at a time: the link first, then the manager; a second project on the link is the server's refusal on turning on.
  const onHint = mode !== "off" || switching || !settings ? null
    : !settings.linkedBbProjectId ? "Link this project to a BB project to turn notices on."
    : !current ? "Choose a manager thread to turn notices on." : null;
  return (
    <SettingsCard title="Manager" description="Manager thread, stale-status notices, automatic pause and work queue." save={save}>
      {query.error && !settings ? <p className="text-xs text-destructive" data-testid="attention-load-error">{query.error}</p> : null}
      {settings ? (
        <>
          <div className="flex flex-col gap-3 rounded-lg border border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 space-y-1">
              <h4 className="text-sm font-medium">Manager thread</h4>
              <p className="flex items-center gap-1 text-xs text-muted-foreground">Receives a notice when a linked PR closes without merging.
                <InfoButton label="the manager thread">
                  <p>Receives, for this project, a notice when a linked PR was closed without merging, and when a stopped lead did not continue after a reminder. Other stale states show on the board; with Automatic pause on they also reach the card's own session.</p>
                  <p>You or the project manager, with a one-use authorization, make changes; they are logged.</p>
                </InfoButton></p>
              {settings.managerChangedAt ? <p className="text-xs text-muted-foreground">
                Changed <time dateTime={settings.managerChangedAt}>{formatRelativeTime(settings.managerChangedAt, Date.now())}</time>
                {previousManager ? <> from {previousNames.get(previousManager) ?? previousManager}</> : " from no manager"}.
              </p> : null}
            </div>
            <div className="flex min-w-0 items-center gap-2">
              {claimId ? (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirming({
                  id: previousManager ?? "",
                  title: previousManager ? previousNames.get(previousManager) ?? previousManager : NO_MANAGER,
                  claimId,
                })}>Restore previous manager</Button>
              ) : null}
              <ManagerPicker key={settings.linkedBbProjectId} projectId={settings.linkedBbProjectId} value={current} disabled={busy} onChange={pick} />
            </div>
          </div>
          <ManagerChangeDialog change={confirming} from={currentNames.get(current) ?? current} onCancel={() => setConfirming(null)}
            onConfirm={(next) => {
              setConfirming(null);
              if (confirming?.claimId) void revertClaim(confirming.claimId);
              else void saveManager(next);
            }} />
          {/* The switch sits on the summary row but outside the summary, so it never toggles the disclosure and is not
              nested in the summary's button. */}
          <div className="relative">
          <details className="rounded-md border border-border text-sm">
            <DisclosureSummary className="py-2.5 pl-3 pr-20">
              <span className="min-w-0 space-y-0.5">
                <span className="block"><span className="font-medium">Stale-status notices</span> · <span data-testid="attention-sender">{switching ? "Switching off" : mode === "live" ? "On" : "Off"}</span></span>
                <span className="block text-xs text-muted-foreground" data-testid="attention-scope">Only a PR closed without merging is sent.</span>
                {onHint ? <span id={switchHint} className="block text-xs text-muted-foreground" data-testid="attention-hint">{onHint}</span> : null}
                {settings.managerWarning ? <span className="block text-xs text-amber-600 dark:text-amber-400" data-testid="attention-manager-warning">{settings.managerWarning}</span> : null}
                {unresolved ? <span className="block text-xs text-amber-600 dark:text-amber-400" data-testid="attention-unknown-count">{unresolved} {unresolved === 1 ? "notice" : "notices"} with an unknown outcome need your decision</span> : null}
              </span>
            </DisclosureSummary>
            <div className="space-y-3 border-t border-border p-3">
              <p className="text-sm font-medium" data-testid="attention-mode">{STATE_TEXT[shown]}</p>
              {unresolved ? (
                <div className="space-y-2" data-testid="attention-unknown">
                  <h5 className="text-sm font-medium">Notices with an unknown outcome</h5>
                  <p className="text-xs text-muted-foreground">Work Board could not confirm that these reached the manager thread and never resends them by itself. {retryOffered ? "Send again or accept that they may be lost." : "Accept that they may be lost."}</p>
                  {settings.unresolvedAttempts.map((attempt) => (
                    <div key={attempt.attemptId} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span>{attempt.occurrenceIds.length} task{attempt.occurrenceIds.length === 1 ? "" : "s"} sent {formatRelativeTime(attempt.startedAt, Date.now())} to {attempt.recipientThreadId}</span>
                      <span className="flex gap-1">
                        {attempt.canRetry ? <Button size="sm" className="h-7 px-2.5" variant="outline" disabled={busy} onClick={() => void run(attempt.attemptId, () => rpc.call("resolveAttentionAttempt", { attemptId: attempt.attemptId, disposition: "retry" }))}>Send again</Button> : null}
                        <Button size="sm" className="h-7 px-2.5" variant="outline" disabled={busy} onClick={() => void run(attempt.attemptId, () => rpc.call("resolveAttentionAttempt", { attemptId: attempt.attemptId, disposition: "waived_loss" }))}>Accept the loss</Button>
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </details>
          <span className="absolute right-14 top-2.5">
            <InfoButton label="stale-status notices">
              <div className="space-y-1.5" data-testid="attention-explanation">
                <p>{SUMMARY}</p>
                <ul className="space-y-0.5">
                  {CONDITIONS.map(([status, condition]) => (
                    <li key={status}><span className="font-medium text-foreground">{status}</span> · {condition}</li>
                  ))}
                </ul>
                <ul className="list-disc space-y-0.5 pl-4">
                  {DETAILS.map((line) => <li key={line}>{line}</li>)}
                </ul>
              </div>
            </InfoButton>
          </span>
          <Switch className="absolute right-3 top-3" aria-label="Stale-status notices" aria-describedby={onHint ? switchHint : undefined}
            checked={mode === "live" && !switching} disabled={busy || switching || (mode === "off" && onHint !== null)}
            onCheckedChange={(on) => void setMode(on ? "live" : "off")} />
          </div>
          <ManagerControls projectId={projectId} save={saving} />
        </>
      ) : null}
    </SettingsCard>
  );
}
