import { useEffect, useState } from "react";
import { experimental_Icon as Icon, useSdk } from "@get-bb/plugin-sdk/app";
import * as Popover from "@radix-ui/react-popover";
import { Command } from "cmdk";
import { overlayScope } from "./controls";

export const scheduleInput = "min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";
const menu = "rounded-md border border-border bg-popover text-popover-foreground shadow-lift";
const item = "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm data-[selected=true]:bg-state-active";
const small = "px-2 py-1.5 text-xs text-muted-foreground";
type Thread = Awaited<ReturnType<ReturnType<typeof useSdk>["threads"]["list"]>>[number];
type Skill = { name: string; description: string };
type Catalog = { threadId: string; title?: string; skills?: Skill[]; error?: string };
const threadName = (thread: { title: string | null; titleFallback?: string | null }) =>
  thread.title || thread.titleFallback || "Untitled thread";
const matches = (value: string, search: string) => value.toLowerCase().includes(search.trim().toLowerCase());

export function useScheduleCatalog(projectId: string, threadId: string | null) {
  const sdk = useSdk();
  const [catalog, setCatalog] = useState<Catalog>();
  useEffect(() => {
    if (!threadId) return;
    let active = true;
    let title: string | undefined;
    async function load(id: string) {
      const thread = await sdk.threads.get({ threadId: id });
      if (thread.projectId !== projectId) throw new Error();
      title = threadName(thread);
      if (!thread.environmentId || !thread.providerId) {
        if (active) setCatalog({ threadId: id, title, error: "This session has no skill catalog." });
        return;
      }
      const { commands } = await sdk.projects.commands({
        projectId, environmentId: thread.environmentId, provider: thread.providerId,
      });
      const skills = new Map<string, Skill>();
      for (const command of commands) {
        if (command.source === "skill" && !skills.has(command.name)) {
          skills.set(command.name, { name: command.name, description: command.description ?? "" });
        }
      }
      if (active) setCatalog({ threadId: id, title, skills: [...skills.values()] });
    }
    void load(threadId).catch(() => {
      if (active) setCatalog({ threadId, title, error: "Couldn't load skills for this session." });
    });
    return () => { active = false; };
  }, [sdk, projectId, threadId]);
  return catalog?.threadId === threadId ? catalog : undefined;
}

export function ScheduleSkillPicker({ value, skills, disabled, onChange, onCommit, invalid }: {
  value: string; skills: Skill[] | undefined; disabled: boolean; invalid: boolean;
  onChange: (value: string) => void; onCommit: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  return <Command label="Project skill" className="relative w-full max-w-sm" shouldFilter={false}
    onKeyDown={event => { if (event.key === "Escape") setOpen(false); }}>
    <label className="flex flex-col gap-1 text-xs">Project skill
      <Command.Input asChild className={`${scheduleInput} w-full`} value={value} disabled={disabled} aria-invalid={invalid}
        onFocus={() => { setQuery(""); setOpen(true); }}
        onValueChange={value => { onChange(value); setQuery(value); setOpen(true); }}
        onBlur={() => { if (open) onCommit(value); setOpen(false); }}>
        <input aria-expanded={open} />
      </Command.Input>
    </label>
    <Command.List hidden={!open} className={`${menu} absolute inset-x-0 top-full z-10 mt-1 max-h-60 overflow-y-auto p-1`}>
      {open && skills?.filter(skill => matches(skill.name, query)).map(skill => <Command.Item key={skill.name} value={skill.name}
        className={item} onMouseDown={event => event.preventDefault()} onSelect={() => { setOpen(false); onCommit(skill.name); }}>
        <Icon name="Zap" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span>{skill.name}</span>
        {skill.description && <span className="min-w-0 truncate text-muted-foreground">{skill.description}</span>}
      </Command.Item>)}
      {!skills ? <p className={small}>Skill suggestions unavailable.</p>
        : <Command.Empty className={small}>No matching skills.</Command.Empty>}
    </Command.List>
  </Command>;
}

export function ScheduleThreadPicker({ projectId, label, disabled, onPick }: {
  projectId: string; label: string; disabled: boolean; onPick: (id: string) => void;
}) {
  const sdk = useSdk();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [threads, setThreads] = useState<Thread[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    async function load() {
      const options = new Map<string, Thread>();
      const limit = 100;
      for (let offset = 0; !abort.signal.aborted; offset += limit) {
        const page = await sdk.threads.list({ projectId, archived: false, limit, offset, signal: abort.signal });
        for (const thread of page) {
          if (thread.projectId === projectId && !thread.archivedAt && !thread.deletedAt
              && thread.visibility !== "hidden" && thread.status !== "stopping") options.set(thread.id, thread);
        }
        if (page.length < limit) return [...options.values()];
      }
    }
    void load().then(result => { if (!abort.signal.aborted) setThreads(result); },
      () => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [open, projectId, sdk]);

  return <Popover.Root open={open} onOpenChange={next => {
    if (next) { setQuery(""); setThreads(undefined); setFailed(false); }
    setOpen(next);
  }}>
    <Popover.Trigger type="button" disabled={disabled} aria-label="Run session"
      className={`${scheduleInput} flex w-full max-w-sm items-center justify-between gap-2 hover:bg-state-hover disabled:opacity-50`}>
      <span className="truncate" title={label}>{label}</span>
      <Icon name="ChevronDown" aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content align="start" sideOffset={4} collisionPadding={8} {...overlayScope}
        className={`${menu} z-50 w-[var(--radix-popover-trigger-width)] max-w-[var(--radix-popover-content-available-width)]`}>
        <Command label="Search sessions" shouldFilter={false}>
          <Command.Input aria-label="Search sessions" placeholder="Search by session name" value={query} onValueChange={setQuery}
            className="w-full border-b border-border bg-transparent px-2.5 py-2 text-sm outline-none" />
          <Command.List className="max-h-64 overflow-y-auto p-1">
            {threads?.filter(thread => thread.id === query.trim() || matches(threadName(thread), query)).map(thread =>
              <Command.Item key={thread.id} value={thread.id} className={item}
                onSelect={() => { setOpen(false); onPick(thread.id); }}>
                <span className="truncate" title={threadName(thread)}>{threadName(thread)}</span>
              </Command.Item>)}
            {failed ? <p role="alert" className="px-2 py-1.5 text-xs text-destructive">Couldn't load sessions.</p>
              : !threads ? <p role="status" className={small}>Loading project sessions…</p>
                : <Command.Empty className={small}>No matching sessions.</Command.Empty>}
          </Command.List>
        </Command>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
