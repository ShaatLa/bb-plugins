import { useEffect, useState } from "react";
import { UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import { configSchema, fallbackManager, type Config, type rpcContract } from "./contract";
import { reviewRunsPath } from "./paths";
import { scheduleInput, ScheduleSkillPicker, ScheduleThreadPicker, useScheduleCatalog } from "./schedule-pickers";

const message = (error: unknown) => error instanceof Error ? error.message : "The request failed";
type ScheduleKey = "scheduleTime" | "scheduleSkill" | "scheduleEnabled" | "scheduleManager";

function ScheduleSwitch({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
  const state = checked ? "checked" : "unchecked";
  return <button type="button" role="switch" aria-label={label} aria-checked={checked} data-state={state} disabled={disabled}
    className="inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full border border-transparent shadow-xs transition-colors duration-150 outline-none hover:duration-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-foreground data-[state=unchecked]:border-input data-[state=unchecked]:bg-muted"
    onClick={() => onChange(!checked)}>
    <span aria-hidden data-state={state}
      className="pointer-events-none block size-3 rounded-full bg-background transition-transform data-[state=checked]:translate-x-3 data-[state=unchecked]:bg-foreground" />
  </button>;
}

export function ScheduleSettings({ projectId, managers, boardManagerId }: {
  projectId: string; managers: { id: string; name: string }[]; boardManagerId?: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [config, setConfig] = useState<Config>();
  const [time, setTime] = useState("");
  const [skill, setSkill] = useState("");
  const [chooseSession, setChooseSession] = useState(false);
  const [busy, setBusy] = useState<ScheduleKey>();
  const [error, setError] = useState<{ key?: ScheduleKey; message: string }>();
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState(0);
  const runner = config ? (config.scheduleManager ?? fallbackManager(config, boardManagerId) ?? null) : null;
  const fromBoard = Boolean(config && !config.scheduleManager && boardManagerId && runner === boardManagerId
    && (config.boardProject || !config.defaultManager));
  const catalog = useScheduleCatalog(projectId, runner);
  const sessionName = catalog?.title ?? managers.find(candidate => candidate.id === runner)?.name ?? runner;
  const skills = catalog?.skills;
  const hasSavedSkill = skills?.some(candidate => candidate.name === config?.scheduleSkill) ?? false;
  useEffect(() => {
    let active = true;
    setError(undefined);
    rpc.call("config.get", { projectId }).then(raw => {
      if (!active) return;
      const current = raw as Config;
      if (typeof current?.scheduleEnabled !== "boolean") throw new Error("Schedule settings are unavailable.");
      setConfig(current);
      setTime(current.scheduleTime);
      setSkill(current.scheduleSkill ?? "");
    }).catch(cause => { if (active) setError({ message: message(cause) }); });
    return () => { active = false; };
  }, [rpc, projectId, attempt]);

  async function save<K extends ScheduleKey>(key: K, value: Config[K]) {
    if (busy || !config) return;
    if (config[key] === value) {
      setError(current => current?.key === key ? undefined : current);
      return;
    }
    setBusy(key);
    setError(undefined);
    setNotice("");
    try {
      await rpc.call("config.set", { projectId, key, value });
      setConfig(current => current && { ...current, [key]: value });
      if (key === "scheduleManager") setChooseSession(false);
      setNotice(key === "scheduleEnabled" ? (value ? "Self-compound enabled." : "Self-compound disabled.") : "Saved self-compound setting.");
    } catch (cause) {
      setError({ key, message: message(cause) });
    } finally {
      setBusy(undefined);
    }
  }

  function commitTime(value: string) {
    if (!configSchema.shape.scheduleTime.safeParse(value).success) {
      setError({ key: "scheduleTime", message: "Enter a valid time." });
      return;
    }
    void save("scheduleTime", value);
  }

  function commitSkill(value: string) {
    const name = value.trim();
    if (!name) {
      if (config?.scheduleEnabled) {
        setError({ key: "scheduleSkill", message: "Choose a skill while the schedule is enabled." });
      } else void save("scheduleSkill", null);
      return;
    }
    const matched = skills?.find(candidate => candidate.name === name);
    if (!matched) {
      setError({ key: "scheduleSkill", message: "Choose an available skill." });
      return;
    }
    setSkill(matched.name);
    void save("scheduleSkill", matched.name);
  }

  function fieldError(key?: ScheduleKey) {
    return error && error.key === key ? <p role="alert" className="text-xs text-destructive">{error.message}</p> : null;
  }

  const skillUnavailable = !!config?.scheduleSkill && !!skills && !hasSavedSkill;
  const canEnable = !!runner && hasSavedSkill && skill === config?.scheduleSkill && !chooseSession;
  return <section aria-label="Self-compound" className="space-y-3 rounded-lg border border-border bg-card p-4">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-sm font-semibold">Self-compound</h2>
      {config && <ScheduleSwitch label="Enable Self-compound" checked={config.scheduleEnabled}
        disabled={!!busy || !config.scheduleEnabled && !canEnable} onChange={value => void save("scheduleEnabled", value)} />}
    </div>
    {fieldError()}
    {!config && (error
      ? <button className={`${scheduleInput} hover:bg-state-hover`} type="button" onClick={() => setAttempt(value => value + 1)}>Reload schedule</button>
      : <p className="text-sm text-muted-foreground">Loading schedule…</p>)}
    {config && <>
      {fieldError("scheduleEnabled")}
      <div className="space-y-1">
        <label className="flex w-fit flex-col gap-1 text-xs">Daily local time
          <input className={scheduleInput} type="time" disabled={!!busy} value={time}
            onChange={event => setTime(event.target.value)} onBlur={event => commitTime(event.currentTarget.value)}
            onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
        </label>
        {fieldError("scheduleTime")}
      </div>
      <div className="space-y-1">
        <ScheduleSkillPicker value={skill} skills={skills} disabled={!!busy || !skills}
          invalid={error?.key === "scheduleSkill" || skillUnavailable}
          onChange={value => { setSkill(value); setError(current => current?.key === "scheduleSkill" ? undefined : current); }}
          onCommit={commitSkill} />
        {fieldError("scheduleSkill") ?? (skillUnavailable || catalog?.error
          ? <p role="alert" className="text-xs text-destructive">{catalog?.error ?? "The saved skill is unavailable in this session."}</p>
          : <p className="text-xs text-muted-foreground">The named project skill supplies the launch instructions.</p>)}
      </div>
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm">Use project’s manager</span>
          <ScheduleSwitch label="Use project's manager" checked={!config.scheduleManager && !chooseSession} disabled={!!busy}
            onChange={useDefault => {
              if (!useDefault) setChooseSession(true);
              else if (config.scheduleManager) void save("scheduleManager", null);
              else setChooseSession(false);
            }} />
        </div>
        {config.scheduleManager || chooseSession
          ? <ScheduleThreadPicker projectId={projectId} label={config.scheduleManager ? sessionName ?? "Choose a session" : "Choose a session"}
              disabled={!!busy} onPick={id => void save("scheduleManager", id)} />
          : <p className="text-xs text-muted-foreground">{sessionName ?? "No project manager configured."}{fromBoard ? " · from Work Board" : ""}</p>}
        {chooseSession && !config.scheduleManager && <p className="text-xs text-muted-foreground">The project manager stays assigned until you choose a session.</p>}
        {fieldError("scheduleManager")}
      </div>
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
    </>}
    <div className="border-t border-border-hairline pt-3">
      <UrlLink href={reviewRunsPath(projectId)} className="text-sm underline">Review runs</UrlLink>
    </div>
  </section>;
}
