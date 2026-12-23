import { useState, type ReactNode } from "react";
import { useTasksQuery } from "../../shell/data";
import { diffPacks, isOutside, type ContextPack } from "../../context-pack/contract";
import { ActorLabel, ThreadChip } from "../../components/thread-chip";
import { parseThreadRef } from "../../shared/thread-ref";
import { formatRelativeTime } from "../activity/time";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type PackFile = ContextPack["files"][number];
type Consumers = PackFile["contracts"][number]["consumers"];

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
// The second column starts at the same place in a section header and in the indented rows below it.
const columns = "grid grid-cols-[minmax(0,1fr)_50cqw] gap-x-4 @max-[30rem]:grid-cols-[minmax(0,1fr)]";
const mono = "font-mono text-[11.5px] [overflow-wrap:anywhere]";

/** Paths are written from the pack's plugin folder; without a plugin, from its only scope folder. */
function displayBase(pack: ContextPack) {
  const named = pack.scope.length ? pack.scope.map(path => `${path}/`) : pack.files.map(file => file.path);
  const plugins = new Set(named.flatMap(path => path.match(/^plugins\/[^/]+\//)?.[0] ?? []));
  if (plugins.size === 1) return [...plugins][0]!;
  const [folder] = pack.scope;
  return pack.scope.length === 1 && pack.files.some(file => file.path.startsWith(`${folder}/`)) ? `${folder}/` : "";
}

/** The path as seen from that folder, so a repository file never reads like one in the folder. */
function fromBase(path: string, base: string) {
  if (!base) return path;
  const from = base.slice(0, -1).split("/");
  const to = path.split("/");
  let same = 0;
  while (same < from.length && same < to.length - 1 && from[same] === to[same]) same++;
  return "../".repeat(from.length - same) + to.slice(same).join("/");
}

/** One line from the base folder, with the folder muted; the full path is in the tooltip. */
function Path({ path, base }: { path: string; base: string }) {
  const short = fromBase(path, base);
  const cut = short.lastIndexOf("/") + 1;
  return <span title={path}><span className="text-subtle-foreground">{short.slice(0, cut)}</span>{short.slice(cut)}</span>;
}

/** Where a contract is used: the lines of one file together. */
function Uses({ consumers, pack, base }: { consumers: Consumers; pack: ContextPack; base: string }) {
  const lines = new Map<string, number[]>();
  for (const consumer of consumers) lines.set(consumer.path, [...(lines.get(consumer.path) ?? []), consumer.line]);
  return <div className={cn(mono, "text-muted-foreground @max-[30rem]:pl-3")}>
    <span className="hidden font-sans text-xs @max-[30rem]:inline">used in </span>
    {[...lines].map(([path, at], index) => {
      const outside = isOutside(pack, path);
      return <span key={path}>{index > 0 && <br />}<span title={outside ? `${path} (outside scope)` : path} className={outside ? "text-warning" : undefined}>{fromBase(path, base)}:{at.sort((a, b) => a - b).join(", ")}{outside && <span className="sr-only"> (outside scope)</span>}</span></span>;
    })}
  </div>;
}

function FileRows({ file, pack, base }: { file: PackFile; pack: ContextPack; base: string }) {
  return <div className="py-1 first:pt-0 last:pb-0">
    <div className={mono}><Path path={file.path} base={base} /></div>
    {file.contracts.map(contract => <div key={contract.name} className={cn(columns, "pl-3.5")}>
      <div className={cn("[overflow-wrap:anywhere]", !contract.consumers.length && "col-span-full")}>{contract.name}</div>
      {contract.consumers.length > 0 && <Uses consumers={contract.consumers} pack={pack} base={base} />}
    </div>)}
  </div>;
}

function Section({ title, note, usedIn = false, children }: { title: string; note?: string; usedIn?: boolean; children: ReactNode }) {
  return <div className="mt-4 first:mt-0">
    <div className={cn("mb-1.5 text-muted-foreground", usedIn && columns)}>
      <h4><span className="font-medium text-foreground">{title}</span>{note}</h4>
      {usedIn && <span className="@max-[30rem]:hidden">Used in</span>}
    </div>
    <div className="ml-1.5 border-l border-foreground/20 pl-4 @max-[30rem]:ml-1 @max-[30rem]:pl-3">{children}</div>
  </div>;
}

export function PackBody({ pack }: { pack: ContextPack }) {
  const base = displayBase(pack);
  const sorted = [...pack.files].sort((a, b) => a.path.localeCompare(b.path));
  const change = sorted.filter(file => file.mode === "change");
  const read = sorted.filter(file => file.mode === "read");
  const bare = read.filter(file => !file.contracts.length);
  const used = (files: PackFile[]) => files.some(file => file.contracts.some(contract => contract.consumers.length));
  // The first file section names the base, also when some of its files lie elsewhere.
  const from = (files: PackFile[]) => base ? `${files.every(file => file.path.startsWith(base)) ? " in " : ", paths from "}${base}` : "";
  return <>
    {change.length > 0 && <Section title="To change" usedIn={used(change)} note={` · ${plural(change.length, "file")}${from(change)}`}>
      {change.map(file => <FileRows key={file.path} file={file} pack={pack} base={base} />)}
    </Section>}
    {read.length > 0 && <Section title="To read" usedIn={used(read)} note={` · ${plural(read.length, "file")}${change.length ? "" : from(read)}`}>
      {read.filter(file => file.contracts.length).map(file => <FileRows key={file.path} file={file} pack={pack} base={base} />)}
      {bare.length > 0 && <div className="flex flex-wrap gap-x-3.5 py-1 text-muted-foreground first:pt-0 last:pb-0">{bare.map(file => <span key={file.path} className={mono}><Path path={file.path} base={base} /></span>)}</div>}
    </Section>}
    {pack.uiComponents.length > 0 && <Section title="UI components"><ul>{pack.uiComponents.map(x => <li key={x} className="[overflow-wrap:anywhere]">{x}</li>)}</ul></Section>}
    {pack.sources.length > 0 && <Section title="Sources"><ul>{pack.sources.map(x => <li key={x} className="[overflow-wrap:anywhere]">{x}</li>)}</ul></Section>}
  </>;
}

export function ContextPackSection({ taskId }: { taskId: string }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const query = useTasksQuery(async rpc => rpc.call("listContextPacks", { taskId }), ["tasks:changed"], [taskId], { relevantTaskIds: [taskId] });
  const versions = query.data?.versions ?? [];
  const selectedMeta = versions.find(v => v.version === selected) ?? versions.at(-1);
  const version = selectedMeta?.version;
  const detail = useTasksQuery(async rpc => {
    if (version === undefined) return null;
    const [current, previous] = await Promise.all([
      rpc.call("getContextPack", { taskId, version }),
      version > 1 ? rpc.call("getContextPack", { taskId, version: version - 1 }) : Promise.resolve({ contextPack: null }),
    ]);
    return { current: current.contextPack, previous: previous.contextPack };
  }, ["tasks:changed"], [taskId, version], { enabled: version !== undefined, relevantTaskIds: [taskId] });
  const candidate = detail.data?.current ?? null;
  const item = candidate?.version === version ? candidate : null;
  const diff = item && diffPacks(detail.data?.previous?.pack ?? null, item.pack);
  // A card with no saved pack shows no section.
  if (query.data && !selectedMeta && !query.error) return null;
  const error = query.error || detail.error;
  const changes = item?.pack.files.filter(file => file.mode === "change").length ?? 0;
  const reads = (item?.pack.files.length ?? 0) - changes;
  const summary = item && `${plural(changes, "file")} to change, ${reads} to read`;
  const outside = selectedMeta?.counts.outsideConsumers ?? 0;
  // An archived or deleted thread has no title to show; the label saved with the pack stands in for it.
  const stored = selectedMeta && parseThreadRef(selectedMeta.author.name);
  const storedName = (stored ? stored.label : selectedMeta?.author.name) || undefined;
  return <section aria-label="Context Pack" className="my-4 rounded-lg border border-border bg-card p-3 shadow-2xs">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!selectedMeta ? !error && <p role="status" className="text-sm text-muted-foreground">Loading Context Pack…</p> : <>
      <div className="flex min-h-5 items-center gap-2">
        <Icon name="Layers" aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <h3 className="text-sm font-medium">Context Pack</h3>
        <div className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
          {/* The version list stays anchored under its button on a narrow screen too, not in a bottom drawer. */}
          {open && versions.length > 1 ? <CompactViewportOverrideProvider isCompactViewport={false}><DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="Context Pack version" className="flex h-5 items-center gap-1 rounded border border-border pl-1.5 pr-1 text-foreground hover:bg-state-hover aria-expanded:bg-state-hover">v{selectedMeta.version}<Icon name="ChevronDown" aria-hidden="true" className="size-3" /></button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" collisionPadding={8} className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height,24rem))] min-w-[200px] overflow-x-hidden overflow-y-auto">
              {[...versions].reverse().map(v => <DropdownMenuItem key={v.version} aria-current={v.version === version || undefined} className={cn("gap-3", v.version === version && "bg-state-hover")} onSelect={() => setSelected(v.version === versions.at(-1)!.version ? null : v.version)}>
                <span>v{v.version}</span><span className="ml-auto text-muted-foreground">{formatRelativeTime(v.createdAt, Date.now())}</span>
              </DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu></CompactViewportOverrideProvider> : <span>v{selectedMeta.version}</span>}
          <button type="button" aria-label="Context Pack details" aria-expanded={open} className="inline-flex rounded p-[3px] hover:bg-state-hover hover:text-foreground" onClick={() => setOpen(value => !value)}>
            <Icon name="ChevronDown" aria-hidden="true" className={cn("size-3.5 transition-transform", open && "rotate-180")} />
          </button>
        </div>
      </div>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">
        Updated by {selectedMeta.author.threadId ? <ThreadChip threadId={selectedMeta.author.threadId} fallbackTitle={storedName} /> : <ActorLabel name={selectedMeta.author.name} />} · <time dateTime={selectedMeta.createdAt} title={new Date(selectedMeta.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}>{formatRelativeTime(selectedMeta.createdAt, Date.now())}</time>
        {summary && ` · ${summary}`}
        {versions.length > 1 && diff && ` · +${diff.added} −${diff.removed}${diff.changed ? ` ~${diff.changed}` : ""} since v${selectedMeta.version - 1}`}
        {outside > 0 && <> · <span className="text-warning">{plural(outside, "use")} outside scope</span></>}
      </p>
      {open && <div className="@container -mx-3 mt-2.5 border-t border-border px-3 pt-2.5 text-xs leading-[18px]">
        {item ? <PackBody pack={item.pack} /> : !detail.error && <p role="status">Loading Context Pack version…</p>}
      </div>}
    </>}
  </section>;
}
