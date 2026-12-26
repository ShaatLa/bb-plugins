import { useState, type ReactNode } from "react";
import { experimental_ProviderIcon as ProviderIcon, experimental_useProviders as useProviders } from "@get-bb/plugin-sdk/app";
import { useOpenThread } from "../../components/open-thread";
import { useThreadName } from "../../components/queue-chip";
import { BLANK_START, StartLaterForm, hasLaunch, launchOf, type StartLaterValue } from "../../components/start-later-form";
import type { CardScheduledStart, ScheduledStartInfo } from "../../shared/contract";
import { errorMessage } from "../../shared/errors";
import { useTasksQuery } from "../../shell/data";
import { Button } from "@/components/ui/button";
import { IconButton } from "./icon-button";
import { useStartNow } from "./over-limit";

const local = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

/** A thread by its name, like the queue block shows one; the id stays in the tooltip. */
function ThreadName({ id }: { id: string }) {
  const name = useThreadName(id);
  return <span title={id}>{name}</span>;
}
/** The row's tooltip: who started it, then the first line of its brief. */
const tip = (who: string, brief?: string) => [`set by ${who}`, brief?.split("\n")[0]?.trim()].filter(Boolean).join(" · ");
function ThreadTip({ start, children }: { start: ScheduledStartInfo; children: (title: string) => ReactNode }) {
  return <>{children(tip(useThreadName(start.setter), start.brief))}</>;
}
const Tip = ({ start, children }: { start: ScheduledStartInfo; children: (title: string) => ReactNode }) => (start.setter === "owner" ? <>{children(tip("the owner", start.brief))}</> : <ThreadTip start={start}>{children}</ThreadTip>);

/** The second line: the agent as its provider icon and `model · reasoning`; `Spawn Gate` where the gate chooses. */
function agentLine(start: ScheduledStartInfo, providers: ReturnType<typeof useProviders>["providers"]) {
  if (!start.agent) return "Spawn Gate";
  const { providerId, model, reasoningLevel } = start.agent;
  return <>
    <ProviderIcon providerKind="agent" provider={providers.find((item) => item.id === providerId) ?? { id: providerId }} fallback="Bot" className="size-3.5 shrink-0" aria-hidden="true" />
    <span className="min-w-0 truncate">{[model, reasoningLevel].filter(Boolean).join(" · ")}</span>
  </>;
}

/**
 * The card's start as its own section, built like Sessions: the title with its icon on one line, then at most two lines (the state, the
 * agent) and, while starting one, the form at full width. After a launch the body shows the session, or why the start did not happen.
 */
export function ScheduleBlock({ taskId, projectId, taskKey, start, queuedForExecutor = false }: { taskId: string; projectId: string; taskKey: string; start?: CardScheduledStart; queuedForExecutor?: boolean }) {
  const open = useOpenThread();
  const { providers } = useProviders();
  const detail = useTasksQuery(async (client) => (await client.call("getScheduledStart", { taskId })).scheduledStart, ["tasks:changed"], [taskId, start?.state, start?.at], { relevantTaskIds: [taskId] });
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState<StartLaterValue>(BLANK_START);
  const [mode, setMode] = useState<"spawn_gate" | "preset" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = detail.data ?? null;
  const launching = current?.state === "launching";
  // One request that validates and launches; the server refuses a start the builder rejects, so nothing is stored until it passes.
  const act = async (action: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await action(); } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  const startNow = useStartNow({ taskId, projectId, taskKey, run: (call) => void act(call), onStarted: () => { detail.refresh(); setEditing(false); } });
  const canStart = !busy && !startNow.asking && mode !== null && hasLaunch(value, mode);
  const canAdd = !editing && !launching && current?.state !== "unknown";
  return (
    <section aria-label="Start" className="mb-2 rounded-md border border-border px-3 py-2 text-xs" data-schedule-block>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">Start</span>
        <span className="ml-auto flex items-center gap-2">
          {canAdd && !queuedForExecutor ? <IconButton label="Start now" icon="Play" onClick={() => { setValue(BLANK_START); setEditing(true); }} /> : null}
        </span>
      </div>
      <div className="min-w-0 py-1">
        {current && launching ? (
          <Tip start={current}>{(title) => (
            <div title={title}>
              <div><span className="font-medium">Launching now</span></div>
              <div className="flex min-w-0 items-center gap-1 text-muted-foreground">{agentLine(current, providers)}</div>
            </div>
          )}</Tip>
        ) : current?.state === "launched" && current.threadId ? (
          <div className="[overflow-wrap:anywhere]">{current.manual ? <>Started now by {current.setter === "owner" ? "the owner" : <ThreadName id={current.setter} />}: </> : null}Launched <button type="button" className="hover:underline" title={current.threadId} onClick={() => open(current.threadId!)}><ThreadName id={current.threadId} /></button> at {local(current.at)}</div>
        ) : current && (current.state === "refused" || current.state === "unknown") ? (
          <>
            <div role="status" className="text-warning [overflow-wrap:anywhere]">{current.state === "refused" ? "Start refused" : "Start outcome unknown"}{current.reasonCode ? ` (${current.reasonCode})` : ""}: {current.error}</div>
            {current.state === "unknown" ? <div className="text-muted-foreground [overflow-wrap:anywhere]">Check the project's threads, then run <code>bb work-board start {taskKey} --launched thr_… | --not-launched</code>.</div> : null}
          </>
        ) : <span className="text-muted-foreground">None</span>}
        {error ? <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
      </div>
      {editing ? (
        <div className="grid gap-2 pb-1 pt-1">
          <StartLaterForm projectId={projectId} taskId={taskId} value={value} onChange={setValue} onReady={setMode} disabled={busy} />
          <div className="flex gap-2">
            <Button size="sm" className="h-6 px-2 text-xs" disabled={!canStart} onClick={() => startNow.start(launchOf(value, mode!))}>Start now</Button>
            <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" disabled={busy} onClick={() => { setEditing(false); setError(null); }}>Cancel</Button>
          </div>
        </div>
      ) : null}
      {startNow.dialog}
    </section>
  );
}
