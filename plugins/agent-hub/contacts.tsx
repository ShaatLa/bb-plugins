import { usePreferences } from './use-preferences';
import { threadTarget } from './thread-target';
import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type PointerEvent } from 'react';
import { useFlip } from './flip';
import { useDraftThreads } from './drafts';
import { useRpc, useBbNavigate, experimental_useSidebarNavigation, experimental_useSidebarNavigationSplit, experimental_useSidebarThreadSplit, experimental_useSidebarThreads, experimental_useProviders, experimental_useRpcQuery as useQuery, experimental_Icon as Icon, experimental_ProviderIcon as ProviderIcon, experimental_ThreadActionsContextMenu as ThreadActionsContextMenu, experimental_THREAD_ACTION_GROUPS as THREAD_ACTION_GROUPS, experimental_copyToClipboard as copyToClipboard, experimental_ThreadStatusGlyph as ThreadStatusGlyph, experimental_resolveThreadStatus as resolveThreadStatus, type PluginThreadListProps } from '@get-bb/plugin-sdk/app';
import { rpcContract, type AgentHubRpcContract, type Recipient } from './contract';
import { useStoredState } from './lib/stored-state';
import { Avatar, ago } from './inbox';
import { SlackContactPreview } from './slack-question';
import { useSteadyError } from './app';
import { EmptyState } from './empty';
import { beginContactDrag, mountSidebarContacts, selectContact, useChatPageOpen, useSelectedContact } from './open-chat';
import { byPin, pinnedTree, useReparent } from './reparent';
import { useWaits } from './use-waits';
import { createPortal } from 'react-dom';
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
function FailedThreadIcon() {
  return <span role="img" aria-label="Failed" className="inline-flex size-4 shrink-0 text-destructive"><Icon name="CircleX" aria-hidden className="size-4" /></span>;
}
// bb refetches plugin queries on focus only while its realtime socket is down, so the list polls itself; one clock per key is shared by all mounts.
const POLL_MS = 3000, HUNG_MS = 15000, readClock = new Map<string, { settledAt: number; startedAt: number | null; mounts: number }>();
export function useContacts(selected: string | undefined) {
  const rpc = useRpc<AgentHubRpcContract>(), sidebar = experimental_useSidebarThreads(), sidebarThreads = sidebar.threads;
  const providers = experimental_useProviders().providers;
  const bbReadKey = sidebarThreads.filter(t => !t.isUnread).map(t => t.id).join(' '), firstBbRead = useRef(true);
  const [error, setError] = useState('');
  const pins = pinnedTree(sidebarThreads), pinRoots = new Set(pins.roots.map(t => t.id)), children = new Map<string, typeof sidebarThreads[number][]>();
  for (const t of sidebarThreads) if (t.parentThreadId) children.set(t.parentThreadId, [...(children.get(t.parentThreadId) ?? []), t]);
  // Pinned sub-sessions come first among their siblings, in bb's pin order; the rest keep their order.
  for (const kids of children.values()) kids.sort((a, b) => a.isPinned !== b.isPinned ? (a.isPinned ? -1 : 1) : a.isPinned ? byPin(a, b) : 0);
  const descendants = (id: string): typeof sidebarThreads[number][] => (children.get(id) ?? []).flatMap(t => [t, ...descendants(t.id)]);
  const drafts = useDraftThreads();
  const statusOf = (thread: typeof sidebarThreads[number]) => resolveThreadStatus({ thread, hiddenThreads: [], hasUnsubmittedDraft: drafts.has(thread.id), rowStatus: null });
  const ownWorking = (thread: typeof sidebarThreads[number]) => statusOf(thread).isWorking;
  // A contact with sub-sessions previews their tally instead of the last message: direct and deeper ones, working, waiting and idle.
  const subTally = (id: string, waits: (id: string) => boolean) => {
    const direct = children.get(id)?.length ?? 0, all = descendants(id);
    if (!all.length) return null;
    const active = all.filter(ownWorking), waiting = active.filter(t => waits(t.id)).length, working = active.length - waiting, idle = all.length - active.length;
    return [`${direct} sub${all.length > direct ? ` + ${all.length - direct} nested` : ''}`, working && `${working} working`, waiting && `${waiting} waiting`, idle && `${idle} idle`].filter(Boolean).join(' · ');
  };
  type SidebarThread = typeof sidebarThreads[number];
  // rails[k]: whether the node on this row's path at depth k+1 has a later sibling, so the guide line of that level runs on.
  // With keep, a collapsed tree lists only matching rows and the rows on the path to them, at their real depth.
  // Below a collapsed sub-session only rows matching surface (and the path to them) stay listed, as under a collapsed contact.
  const [closedSubs, setClosedSubs] = useStoredState<string[]>('bb-plugin-answers:page:closed-subs', []);
  // limited: the row's own children are filtered (it is closed, or sits under a collapsed row without being opened itself).
  const subTree = (id: string, keep: ((t: SidebarThread) => boolean) | undefined, surface: (t: SidebarThread) => boolean, depth = 1, rails: boolean[] = []): [SidebarThread, number, boolean[], boolean][] => { const kids = (children.get(id) ?? []).filter(t => !keep || keep(t) || descendants(t.id).some(keep)); return kids.flatMap((t, i) => { const own = [...rails, i < kids.length - 1], inner = openSubs.includes(t.id) ? undefined : closedSubs.includes(t.id) ? surface : keep; return [[t, depth, own, inner !== undefined] as [SidebarThread, number, boolean[], boolean], ...subTree(t.id, inner, surface, depth + 1, own)]; }); };
  const [openSubs, setOpenSubs] = useStoredState<string[]>('bb-plugin-answers:page:open-subs', []);
  // A nested pin stays under its parent, so its top-level ancestor must be listed even without a conversation of its own.
  const byId = new Map(sidebarThreads.map(t => [t.id, t])), topOf = (t: SidebarThread) => { for (let i = 0; t.parentThreadId && byId.has(t.parentThreadId) && i < 64; i++) t = byId.get(t.parentThreadId)!; return t; };
  const nestedPins = sidebarThreads.filter(t => t.isPinned && t.parentThreadId && !t.isHidden && t.archivedAt === null);
  const pinAncestors = [...new Map(nestedPins.map(topOf).filter(t => !t.parentThreadId && !t.isHidden && t.archivedAt === null && !pins.members.has(t.id)).map(t => [t.id, t])).values()];
  // Rows with their own counts for every pin and those ancestors; sorted, so a reorder of the pins reuses the read.
  const pinnedIds = [...new Set([...pinRoots, ...nestedPins.map(t => t.id), ...pinAncestors.map(t => t.id)])].sort();
  const result = useQuery({ contract: rpcContract, method: 'recipients', input: { ...(selected ? { selected } : {}), ...(pinnedIds.length ? { pinned: pinnedIds } : {}) } }), recipientsError = useSteadyError(result.error);
  // A thread read in bb drops its unread mark there; refetching recipients lets the server mark the same answers read here,
  // and the server's invalidation refreshes the rest when that changed something.
  useEffect(() => { if (firstBbRead.current) { firstBbRead.current = false; return; } void result.refetch(); }, [bbReadKey]);
  const refetchRef = useRef(result.refetch); refetchRef.current = result.refetch;
  const clockKey = selected ?? '';
  // Poll when the data is older than POLL_MS, and restart a read that has run for HUNG_MS; the reissue resets the shared start so other mounts leave it alone.
  useEffect(() => {
    const clock = readClock.get(clockKey) ?? { settledAt: Date.now(), startedAt: null, mounts: 0 }; readClock.set(clockKey, clock); clock.mounts++;
    const tick = () => {
      const now = Date.now();
      if (document.visibilityState !== 'visible' || now - clock.settledAt <= POLL_MS || (clock.startedAt !== null && now - clock.startedAt <= HUNG_MS)) return;
      const mine = clock.startedAt = now;
      void refetchRef.current().catch(() => {}).finally(() => { if (clock.startedAt === mine) { clock.startedAt = null; clock.settledAt = Date.now(); } });
    };
    const timer = setInterval(tick, POLL_MS); document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); if (--clock.mounts === 0) readClock.delete(clockKey); };
  }, [clockKey]);
  // The clock moves only when a read starts or ends, never on re-renders, so streaming sidebar updates cannot hold the poll off.
  useEffect(() => { const clock = readClock.get(clockKey); if (!clock) return; if (result.isFetching) clock.startedAt ??= Date.now(); else { clock.startedAt = null; clock.settledAt = Date.now(); } }, [result.isFetching, clockKey]);
  // Each selection has its own cache entry, and a revisited one holds old unread counts until its refetch lands.
  // Show the last settled list instead, so switching neither blanks the list nor flashes stale unread badges.
  const lastRecipients = useRef(result.data); if (result.data && !result.isFetching) lastRecipients.current = result.data; const settledRecipients = lastRecipients.current ?? result.data;
  // bb's sidebar threads are live, so a rename shows at once instead of on the next recipients refetch.
  const liveTitles = new Map(sidebarThreads.flatMap(t => t.title ? [[t.id, t.title] as const] : []));
  // A contact moved under a parent stays in the server's list until its parent change is ingested; the live tree already nests it.
  const parented = new Set(sidebarThreads.filter(t => t.parentThreadId).map(t => t.id));
  // Until the server's row arrives (just after a pin) a pinned root's or an ancestor's row is built from the live thread.
  const serverPinned = new Map((settledRecipients?.pinned ?? []).map(r => [r.threadId, r]));
  const pinRow = (t: SidebarThread): Recipient => ({ ...(serverPinned.get(t.id) ?? { threadId: t.id, projectId: t.projectId, projectName: sidebar.projects.find(p => p.id === t.projectId)?.name ?? null, unread: 0, questions: 0, lastAt: 0, preview: '' }), threadTitle: t.title ?? serverPinned.get(t.id)?.threadTitle ?? null });
  const listed = settledRecipients?.recipients.filter(r => !parented.has(r.threadId) && !pins.members.has(r.threadId)).map(r => ({ ...r, threadTitle: liveTitles.get(r.threadId) ?? r.threadTitle }));
  // A nested pin's badge comes from its own row (subUnread stops at 200); its questions show as the asking glyph instead.
  const pinUnread = Object.fromEntries(nestedPins.flatMap(t => { const r = serverPinned.get(t.id); return r ? [[t.id, Math.max(0, r.unread - (r.questions ?? 0))]] : []; }));
  const recipients = settledRecipients && listed && { ...settledRecipients, subUnread: { ...settledRecipients.subUnread, ...pinUnread }, recipients: [...listed, ...pinAncestors.filter(t => !listed.some(r => r.threadId === t.id)).map(pinRow)] };
  // Optional project headers. bb's sidebar keeps its own (client-local) project order in Custom mode and offers no way
  // to read it, so Agent Hub keeps its order in plugin settings; projects missing from it follow in bb's project order.
  const prefs = usePreferences().data, byProject = prefs?.groupByProject === true, grouped = new Map<string | null, NonNullable<typeof recipients>['recipients']>();
  for (const r of recipients?.recipients ?? []) { const key = byProject ? r.projectId ?? '' : null; grouped.set(key, [...(grouped.get(key) ?? []), r]); }
  const saved = String(prefs?.projectOrder ?? ''), [projectOrder, setProjectOrder] = useState<string[] | null>(null);
  useEffect(() => setProjectOrder(null), [saved]);
  const known = sidebar.projects.filter(p => !p.isPersonal).map(p => p.id), stored = saved.split(',').filter(id => known.includes(id));
  const order = projectOrder ?? [...stored, ...known.filter(id => !stored.includes(id))];
  const rank = (key: string | null) => { const i = key ? order.indexOf(key) : -1; return i < 0 ? Infinity : i; };
  const pinned = pins.roots.map(pinRow);
  const groups = [...(pinned.length ? [[PINNED, pinned] as [string, typeof pinned]] : []), ...[...grouped].sort((a, b) => rank(a[0]) - rank(b[0]))];
  const [drag, setDrag] = useState<{ id: string; over?: string; after?: boolean } | null>(null);
  function moveProject(id: string, target: string, after: boolean) {
    const next = order.filter(x => x !== id); let at = next.indexOf(target); if (at < 0 || !order.includes(id)) return; if (after) at++;
    next.splice(at, 0, id); setProjectOrder(next);
    void rpc.call('setPreferences', { projectOrder: next.join(',') }).catch(e => { setProjectOrder(null); setError(errorText(e)); });
  }

  return { sidebar, sidebarThreads, providers, recipients, recipientsError, descendants, statusOf, ownWorking, subTally, subTree, openSubs, setOpenSubs, closedSubs, setClosedSubs, groups, byProject, order, drag, setDrag, moveProject, error, setError };
}
function ContactRow({ threadId, split, onSplitDrag, ...props }: ComponentProps<'button'> & { threadId: string; split: boolean; onSplitDrag?: () => void }) {
  const item = experimental_useSidebarNavigation().items.find(item => item.action.kind === 'open-plugin-panel' && item.action.pluginId === 'agent-hub' && item.action.panelId === 'agent-hub');
  const navigation = experimental_useSidebarNavigationSplit(item?.id ?? '', { onDragStart: () => { onSplitDrag?.(); beginContactDrag(threadId); } });
  // With an Agent Hub page open, bb would only focus it, so the drag splits the session's bb thread beside the chat instead.
  const pageOpen = useChatPageOpen(), thread = experimental_useSidebarThreadSplit(threadId), splitProps = item && navigation.isAvailable && !pageOpen ? navigation.splitProps : thread.splitProps;
  return <button {...props} {...(split ? { ...splitProps, onPointerDown: (event: PointerEvent<HTMLButtonElement>) => { props.onPointerDown?.(event); splitProps.onPointerDown?.(event); } } : {})} />;
}
// Pointing at a contact starts reading its chat, so the click finds the first page already loaded; the chat page listens
// for this from bb's sidebar list too, which renders apart from it.
export const WARM_CHAT = 'agent-hub:warm-chat';
// The Pinned group's key among the project keys (project ids, '' for no project, null without grouping).
const PINNED = '\u0000pinned';
// Collapsed groups are one state for every mounted list (bb's sidebar and the Chats page): separate copies would overwrite each other.
const CLOSED_GROUPS = 'bb-plugin-answers:page:closed-groups', groupListeners = new Set<() => void>();
const readClosedGroups = () => { try { return localStorage.getItem(CLOSED_GROUPS) ?? '[]'; } catch { return '[]'; } };
const watchClosedGroups = (listener: () => void) => { groupListeners.add(listener); return () => { groupListeners.delete(listener); }; };
function toggleGroup(group: string) {
  const closed: string[] = JSON.parse(readClosedGroups());
  try { localStorage.setItem(CLOSED_GROUPS, JSON.stringify(closed.includes(group) ? closed.filter(key => key !== group) : [...closed, group])); } catch { /* storage unavailable */ }
  groupListeners.forEach(listener => listener());
}
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const onWarm = (threadId: string, unread: number) => window.dispatchEvent(new CustomEvent(WARM_CHAT, { detail: { threadId, unread } }));
export function ContactsList({ model, selected, activeThreadId, hidden, onSelect, onBulkRead, onNavigate }: { model: ReturnType<typeof useContacts>; selected?: string; activeThreadId?: string | null; hidden?: boolean; onSelect: (id: string) => void; onBulkRead?: (result: { batch: string | null; count: number }) => void; onNavigate?: () => void }) {
  const hover = useRef(0); useEffect(() => () => clearTimeout(hover.current), []);
  const [focusedMarkGroup, setFocusedMarkGroup] = useState<string | null>(null);
  const [groupUndo, setGroupUndo] = useState<Record<string, {batch: string; until: number}>>({});
  useEffect(() => { const entries = Object.values(groupUndo); if (!entries.length) return; const timer = setTimeout(() => setGroupUndo(current => Object.fromEntries(Object.entries(current).filter(([, value]) => value.until > Date.now()))), Math.max(0, Math.min(...entries.map(value => value.until)) - Date.now())); return () => clearTimeout(timer); }, [groupUndo]);
  const rpc = useRpc<AgentHubRpcContract>(), navigate = useBbNavigate();
  const { sidebarThreads, providers, recipients, recipientsError, statusOf, ownWorking, subTally, subTree, descendants, openSubs, setOpenSubs, closedSubs, setClosedSubs, groups, byProject, order, drag, setDrag, moveProject, error, setError } = model;
  const reparent = useReparent(sidebarThreads, byProject, setError), draggedProject = reparent.dragged && model.sidebar.projects.find(p => p.id === reparent.dragged!.projectId)?.name;
  const topText = (unpin: boolean) => `${unpin ? 'Unpin and move' : 'Move'} to top level${byProject ? ` in ${draggedProject ?? 'its project'}` : ''}`;
  // What the drop under the pointer would do, shown on the drag ghost.
  const { over } = reparent, dropText = !over?.drop ? 'Drop on a session or the top level' : !over.drop.ok ? "Can't drop here" : over.drop.reorder ? (over.target.kind === 'pin' && sidebarThreads.find(t => t.id === (over.target as { threadId: string }).threadId)?.parentThreadId ? 'Move among pinned sub-sessions' : 'Move within Pinned') : over.target.kind === 'nest' ? `Nest under ${(id => sidebarThreads.find(t => t.id === id)?.title ?? 'Untitled thread')(over.target.threadId)}` : topText(over.drop.unpin);
  // Near the bottom (where the move-up row sits) the ghost goes above the pointer, and it never leaves the window sideways.
  const ghostPlace = ({ x, y }: { x: number; y: number }) => { const up = y > window.innerHeight - 72; return { left: Math.max(4, Math.min(x + 12, window.innerWidth - 264)), top: up ? y - 8 : y + 8, transform: up ? 'translateY(-100%)' : undefined, zIndex: 2147483647 }; };
  const ghostProvider = reparent.dragged?.providerId ? providers.find(p => p.id === reparent.dragged!.providerId) ?? { id: reparent.dragged.providerId } : null;
  const list = useRef<HTMLDivElement>(null); useFlip(list);
  const closedGroups: string[] = JSON.parse(useSyncExternalStore(watchClosedGroups, readClosedGroups));
  // A clock replaces the working glyph of a session that waits for a slot or a model; an approval keeps "Asking you".
  // Watched are the listed contacts and their sub-sessions (rows, or counted in the tally); a hidden list watches nothing.
  const shown = new Set((hidden ? [] : groups).flatMap(([, list]) => list.flatMap(r => [r.threadId, ...descendants(r.threadId).map(t => t.id)])));
  const waits = useWaits(sidebarThreads.filter(t => shown.has(t.id) && ownWorking(t)).map(t => ({ id: t.id, providerId: t.providerId, working: true })));
  const waitingFor = (id: string) => { const wait = waits.get(id); return wait && wait.reason !== 'approval' ? wait.title : undefined; };
  // A sub-session asking the owner (an Agent Hub question or bb's own question or approval) stays visible under a collapsed parent.
  // Unread replies to the owner in sub-sessions: each on its own row, and all of a contact's under it on the contact's badge.
  const subUnread = recipients?.subUnread ?? {}, unreadOf = (id: string) => subUnread[id] ?? 0, treeUnread = (id: string) => descendants(id).reduce((n, t) => n + unreadOf(t.id), 0);
  const asking = new Set(recipients?.asking ?? []), asks = (t: typeof sidebarThreads[number]) => asking.has(t.id) || statusOf(t).indicator === 'waiting-for-input';
  // What a row's avatar counts: its messages without questions, and the unread replies in its sub-sessions.
  const badge = (r: { threadId: string; unread: number; questions?: number }) => r.unread - (r.questions ?? 0) + treeUnread(r.threadId);
  // Open Agent Hub questions of a session, plus one for bb's own question or approval.
  const questionsOf = (id: string) => { const t = sidebarThreads.find(t => t.id === id); return (recipients?.openQuestions?.[id] ?? 0) + (t && (t.hasPendingInteraction || statusOf(t).indicator === 'waiting-for-input') ? 1 : 0); };
  return (    <div ref={list} role="listbox" aria-label="Recipients" className="relative flex min-h-0 flex-1 flex-col space-y-0.5 overflow-auto p-2 [&>*]:shrink-0">
      {/* With a list already shown, a failed refresh (e.g. while the plugin restarts) floats over it instead of pushing the rows down. */}
      {error && <p role="alert" className="px-2 py-1 text-xs text-destructive">{error}</p>}
      {recipientsError && <p role="alert" className={recipients ? 'absolute inset-x-2 top-2 z-10 rounded-md border border-border bg-background px-2 py-1 text-xs text-destructive shadow-lift' : 'px-2 py-1 text-xs text-destructive'}>{recipientsError.message}</p>}
      {recipients?.recipients.length === 0 && !groups.length && <EmptyState icon="MailOpen" title="All caught up">New answers from your threads will show up here.</EmptyState>}
      {groups.map(([group, list], index) => { const movable = !!group && order.includes(group), over = drag?.over === group && drag.id !== group, name = group === PINNED ? 'Pinned' : list[0]?.projectName ?? 'No project', shut = group !== null && closedGroups.includes(group);
        const ids = [...new Set(list.flatMap(r => [r.threadId, ...descendants(r.threadId).filter(t => t.archivedAt === null).map(t => t.id)]))];
        const unread = ids.reduce((n, id) => n + (recipients?.readableMessages?.[id] ?? 0), 0), messages = shut ? unread : 0, questions = shut ? ids.reduce((n, id) => n + questionsOf(id), 0) : 0;
        const failures = shut ? sidebarThreads.filter(t => ids.includes(t.id) && t.archivedAt === null && t.status === 'error').length : 0, undo = group === null ? undefined : groupUndo[group];
        return <div key={group ?? ''} role={group !== null ? 'group' : undefined} aria-label={group !== null ? name : undefined}
        // A gap above each project after the first sets the groups apart; rows inside a group keep their spacing.
        className={`space-y-0.5 ${index ? 'mt-4 pointer-coarse:mt-3.5' : ''} ${over ? (drag!.after ? 'shadow-[0_2px_0_0_var(--color-ring,currentColor)]' : 'shadow-[0_-2px_0_0_var(--color-ring,currentColor)]') : ''} ${drag?.id === group ? 'opacity-50' : ''}`}
        onDragOver={event => { if (!drag || !movable || drag.id === group) return; event.preventDefault(); const r = event.currentTarget.getBoundingClientRect(), after = event.clientY > r.top + r.height / 2; if (drag.over !== group || drag.after !== after) setDrag({ ...drag, over: group!, after }); }}
        onDrop={event => { if (!drag || !movable || drag.id === group) return; event.preventDefault(); moveProject(drag.id, group!, !!drag.after); setDrag(null); }}>
        {group !== null && <div {...(group === PINNED ? {} : { 'data-flip': `group:${group}`, 'data-reparent-key': `group:${group}`, 'data-reparent-top': group })} className={`group/project flex items-center rounded-md pr-1 hover:bg-state-hover ${group === PINNED ? '' : reparent.mark(`group:${group}`)}`}>
          <button type="button" aria-expanded={!shut} draggable={movable} title={movable ? 'Drag to reorder projects' : undefined} className={`group/toggle flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-1 text-left text-xs font-medium text-muted-foreground pointer-coarse:min-h-10 ${movable ? 'cursor-grab active:cursor-grabbing' : ''}`}
            onClick={() => toggleGroup(group)}
            onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', group); setDrag({ id: group }); }} onDragEnd={() => setDrag(null)}>
            <span className="min-w-0 truncate">{name}</span>
            <Icon name={shut ? 'ChevronRight' : 'ChevronDown'} aria-hidden className={`size-3.5 shrink-0 ${shut ? '' : 'opacity-0 group-hover/project:opacity-100 group-focus-visible/toggle:opacity-100 pointer-coarse:opacity-100'}`} />
            {(failures > 0 || questions > 0 || messages > 0) && <span title={[failures && plural(failures, 'failed thread'), questions && plural(questions, 'question'), messages && plural(messages, 'unread message')].filter(Boolean).join(', ')} className="ml-auto flex shrink-0 items-center gap-2 pl-1 text-[11px]">
              {failures > 0 && <span role="img" aria-label={plural(failures, 'failed thread')} className="flex items-center gap-0.5 text-destructive"><Icon name="CircleX" aria-hidden className="size-3.5" />{failures}</span>}
              {questions > 0 && <span role="img" aria-label={plural(questions, 'question')} className="flex items-center gap-0.5 text-foreground"><Icon name="CircleQuestion" aria-hidden className="size-3.5" />{questions}</span>}
              {messages > 0 && !undo && <span aria-label={plural(messages, 'unread message')} className={`min-w-4 rounded-full bg-foreground/85 px-1 text-center text-[10px] font-medium leading-4 text-background group-hover/project:opacity-0 pointer-coarse:!opacity-100 ${focusedMarkGroup === group ? 'opacity-0' : ''}`}>{messages}</span>}
            </span>}
          </button>
          {undo ? <button type="button" className="shrink-0 rounded px-1 text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-10" onClick={async () => { try { await rpc.call('undoRead', {batch: undo.batch}); setGroupUndo(current => { const next = {...current}; delete next[group]; return next; }); } catch (e) { setError(errorText(e)); } }}>Undo</button> : unread > 0 && <button type="button" aria-label={`Mark all read in ${name}`} title={`Mark all read in ${name}`} onFocus={event => setFocusedMarkGroup(event.currentTarget.matches(':focus-visible') ? group : null)} onBlur={() => setFocusedMarkGroup(null)} className={`${shut && messages > 0 ? '-ml-5 w-5 pointer-coarse:ml-0 pointer-coarse:w-10' : 'w-0 group-hover/project:w-6 focus-visible:w-6 pointer-coarse:w-10'} relative z-10 flex h-6 shrink-0 items-center justify-center overflow-hidden rounded-md text-muted-foreground opacity-0 hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 group-hover/project:opacity-100 pointer-coarse:h-10 pointer-coarse:opacity-100`} onClick={async () => { try { const result = await rpc.call('markThreadsRead', {threadIds: ids}); if (result.batch && result.count) { setFocusedMarkGroup(null); setGroupUndo(current => ({...current, [group]: {batch: result.batch!, until: Date.now() + 8000}})); } } catch (e) { setError(errorText(e)); } }}><Icon name="MailOpen" className="size-4 shrink-0" /></button>}
          {/* bb's sidebar project header action: hover-revealed, always shown on touch. */}
          {group && group !== PINNED ? <button type="button" aria-label={`New thread in ${list[0]?.projectName ?? 'project'}`} title={`New thread in ${list[0]?.projectName ?? 'project'}`} className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 group-hover/project:opacity-100 pointer-coarse:size-10 pointer-coarse:opacity-100" onClick={() => { onNavigate?.(); navigate.toCompose({ projectId: group, focusPrompt: true }); }}><Icon name="MessageSquarePlus" className="size-4" /></button> : <span aria-hidden className="size-6 shrink-0 pointer-coarse:size-10" />}</div>}{!shut && list.map(recipient => { const thread = sidebarThreads.find(t => t.id === recipient.threadId), status = thread ? statusOf(thread) : null, tally = subTally(recipient.threadId, id => !!waitingFor(id)), busy = !!status && (status.isWorking || status.indicator === 'waiting-for-input'); // Agent Hub shows unread counts on the avatar; use bb's activity priority without the success dot.
        const indicator = busy && status?.indicator === 'unread-success' && thread
          ? statusOf({ ...thread, isUnread: false }).indicator
          : status?.indicator;
        const subs = descendants(recipient.threadId), activeTree = busy || subs.some(t => statusOf(t).isWorking), failed = thread?.status === 'error', rowSelected = selected === recipient.threadId && !subs.some(sub => sub.id === activeThreadId), row = <ContactRow threadId={recipient.threadId} split={!!onNavigate} onSplitDrag={reparent.cancel} data-reparent-key={recipient.threadId} data-reparent-id={recipient.threadId} data-reparent-top={group === PINNED ? undefined : group ?? ''} data-reparent-pin={group === PINNED ? '' : undefined} role="option" aria-selected={rowSelected} className={`flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] leading-5 ${rowSelected ? 'bg-state-active' : 'hover:bg-state-hover'} transition-opacity duration-300 ${reparent.dragging === recipient.threadId ? 'opacity-40' : recipient.unread ? '' : activeTree ? 'opacity-80' : 'opacity-50'} ${reparent.mark(recipient.threadId)}`} onPointerEnter={() => { clearTimeout(hover.current); hover.current = window.setTimeout(() => onWarm(recipient.threadId, recipient.unread), 80); }} onPointerLeave={() => clearTimeout(hover.current)} onPointerDown={event => { onWarm(recipient.threadId, recipient.unread); reparent.onPointerDown(recipient.threadId, event); }} onFocus={() => onWarm(recipient.threadId, recipient.unread)} onKeyDown={event => { const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0; if (!step) return; const options = Array.from(event.currentTarget.closest('[role=listbox]')?.querySelectorAll<HTMLElement>('[role=option]') ?? []); options[options.indexOf(event.currentTarget) + step]?.focus(); }} onClick={async () => {
        if (selected === recipient.threadId) { try { const result = await rpc.call('markThreadRead', { threadId: recipient.threadId }); onBulkRead?.(result); } catch (e) { setError(errorText(e)); } }
        onSelect(recipient.threadId); onNavigate?.();
      }}><span className="relative shrink-0"><Avatar id={recipient.threadId} title={recipient.threadTitle} provider={(id => id ? providers.find(p => p.id === id) ?? { id } : undefined)(thread?.providerId)} />{thread?.hasPendingInteraction && <Icon name="CircleQuestion" aria-label="Needs input" className="absolute -top-1 -left-1 size-3.5 rounded-full bg-background text-attention" />}{badge(recipient) > 0 && <span aria-label={`${badge(recipient)} unread`} className="absolute -top-1.5 -right-1.5 min-w-4 rounded-full bg-foreground/85 px-1 text-center text-[10px] font-medium leading-4 text-background ring-2 ring-background">{badge(recipient)}</span>}</span><span className="min-w-0 flex-1"><span className="flex items-baseline gap-2"><span className={`min-w-0 flex-1 truncate ${recipient.unread ? 'font-medium' : 'font-normal text-muted-foreground'}`}>{recipient.threadTitle ?? 'Untitled thread'}</span>{thread?.isPinned && <span role="img" aria-label="Pinned" title="Pinned" className="flex size-4 shrink-0 items-center justify-center self-center text-muted-foreground"><Icon name="Pin" className="size-3" aria-hidden /></span>}<span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">{failed && <FailedThreadIcon />}{(recipient.questions ?? 0) > 0 || (thread && asks(thread)) ? <span role="img" aria-label="Asking you" className="inline-flex"><ThreadStatusGlyph indicator="waiting-for-input" size="compact" /></span> : waitingFor(recipient.threadId) ? <span role="img" aria-label={waitingFor(recipient.threadId)} title={waitingFor(recipient.threadId)} className="inline-flex"><Icon name="Clock" aria-hidden className="size-3.5" /></span> : indicator && (busy || indicator === 'draft') ? <ThreadStatusGlyph indicator={indicator} size="compact" /> : recipient.lastAt > 0 && ago(recipient.lastAt)}</span></span><span className={`flex items-center gap-2 ${tally ? 'pr-6' : ''}`}>{tally ? <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{tally}</span> : recipient.slackQuestionId ? <SlackContactPreview id={recipient.slackQuestionId} unread={recipient.unread > 0} /> : <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{recipient.preview || recipient.projectName || 'No project'}</span>}</span></span></ContactRow>
        // bb's own thread menu on right-click (Archive, Pin, Rename, Delete); threads bb does not list keep a plain row.
        const menu = thread ? <ThreadActionsContextMenu thread={threadTarget(thread)}>{row}</ThreadActionsContextMenu> : row;
        if (!tally) return <div key={recipient.threadId} data-flip={recipient.threadId}>{menu}</div>;
        const name = recipient.threadTitle ?? 'Untitled thread';
        // bb's sidebar child rows: 8px plus 24px a level, the provider icon, the title, the status glyph only while working.
        const attention = (sub: typeof sidebarThreads[number]) => asks(sub) || sub.status === 'error' || unreadOf(sub.id) > 0 || sub.isPinned, shownSubs = subTree(recipient.threadId, openSubs.includes(recipient.threadId) ? undefined : attention, attention), listed = new Set(shownSubs.map(([sub]) => sub.id));
        return <Fragment key={recipient.threadId}><div data-flip={recipient.threadId} className="relative">{menu}<button type="button" aria-label={openSubs.includes(recipient.threadId) ? 'Hide sub-sessions' : 'Show sub-sessions'} aria-expanded={openSubs.includes(recipient.threadId)} className="absolute bottom-1.5 right-[5px] flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-state-hover" onClick={() => setOpenSubs(openSubs.includes(recipient.threadId) ? openSubs.filter(id => id !== recipient.threadId) : [...openSubs, recipient.threadId])}><Icon name={openSubs.includes(recipient.threadId) ? 'ChevronDown' : 'ChevronRight'} className="size-3.5" /></button></div>{shownSubs.length > 0 && <ul data-flip={`${recipient.threadId}:subs`} aria-label={`Sub-sessions of ${name}`} className="pb-1">{shownSubs.map(([sub, depth, rails, limited]) => { const nested = descendants(sub.id).length > 0, closed = nested && limited, hidden = closed ? descendants(sub.id).filter(t => !listed.has(t.id)) : [], own = statusOf(sub), subActive = own.isWorking || descendants(sub.id).some(t => statusOf(t).isWorking), asking = asks(sub), unread = unreadOf(sub.id) + hidden.reduce((n, t) => n + unreadOf(t.id), 0), info = providers.find(p => p.id === sub.providerId), provider = sub.providerId ? info ?? { id: sub.providerId } : null, providerName = info?.displayName ?? sub.providerId;
          // bb's sidebar marks a sub-session that lives in another project than its parent.
          const parentThread = sidebarThreads.find(t => t.id === sub.parentThreadId), projectName = model.sidebar.projects.find(p => p.id === sub.projectId)?.name;
          const crossProject = parentThread && parentThread.projectId !== sub.projectId ? projectName ? `In project ${projectName}` : 'In another project' : null;
          return <li key={sub.id} className="relative"><ThreadActionsContextMenu thread={threadTarget(sub)} inline={[{ key: 'answers-copy-id', group: THREAD_ACTION_GROUPS.open, action: { label: 'Copy ID', icon: 'Copy', run: () => void copyToClipboard({ text: sub.id }) } }]}>
            <ContactRow split threadId={sub.id} onSplitDrag={reparent.cancel} onPointerDown={event => reparent.onPointerDown(sub.id, event)} data-reparent-key={sub.id} data-reparent-id={sub.id} data-reparent-pin={sub.isPinned ? '' : undefined} type="button" aria-current={(selected === sub.id || activeThreadId === sub.id) ? 'page' : undefined} onClick={() => { onSelect(sub.id); onNavigate?.(); }} className={`relative flex h-[var(--bb-sidebar-row-height,28px)] w-full items-center gap-2 rounded-md pr-2 text-left text-sm text-sidebar-foreground ${(selected === sub.id || activeThreadId === sub.id) ? 'bg-state-active' : 'hover:bg-state-hover'} has-[[data-state=open]]:bg-sidebar-accent data-[state=open]:bg-sidebar-accent transition-opacity duration-300 ${nested ? 'pr-8' : ''} ${reparent.dragging === sub.id ? 'opacity-40' : asking || sub.status === 'error' || unread > 0 ? '' : subActive ? 'opacity-80' : 'opacity-50'} ${reparent.mark(sub.id)}`} style={{ paddingLeft: 8 + depth * 24 }}>
              {/* bb's hairline guides, unbroken: each level's line runs under its parent's icon (the contact's avatar for the first)
                  down to its last child, ending at that row's middle. */}
              {rails.map((more, k) => (more || k === depth - 1) && <span key={k} data-guide={k + 1} aria-hidden className={`pointer-events-none absolute top-0 w-px bg-border-hairline opacity-70 ${more ? 'bottom-0' : 'h-1/2'}`} style={{ left: k ? 16 + k * 24 : 24 }} />)}
              <span className="flex min-w-0 flex-1 items-center">{provider && <span role="img" aria-label={providerName ?? undefined} className="mr-2 flex size-4 shrink-0 items-center justify-center text-muted-foreground"><ProviderIcon providerKind="agent" provider={provider} className="size-3.5" /></span>}<span className="min-w-0 truncate">{sub.title ?? 'Untitled thread'}</span>{sub.isPinned && <span role="img" aria-label="Pinned" title="Pinned" className="flex size-4 shrink-0 items-center justify-center ml-1 text-muted-foreground"><Icon name="Pin" className="size-3" aria-hidden /></span>}{crossProject && <span role="img" aria-label={crossProject} title={crossProject} className="flex size-5 shrink-0 items-center justify-center text-muted-foreground"><Icon name="FolderExport" fallback="Folder" className="size-3.5" aria-hidden /></span>}</span>
              {sub.status === 'error' && <FailedThreadIcon />}{asking ? <span role="img" aria-label="Asking you" className="inline-flex size-4 shrink-0 items-center justify-center text-subtle-foreground"><ThreadStatusGlyph indicator="waiting-for-input" /></span>
                : waitingFor(sub.id) ? <span role="img" aria-label={waitingFor(sub.id)} title={waitingFor(sub.id)} className="inline-flex size-4 shrink-0 items-center justify-center text-subtle-foreground"><Icon name="Clock" aria-hidden className="size-3.5" /></span>
                : sub.status !== 'error' && (own.isWorking || own.indicator === 'draft') && <span role="img" aria-label={own.isWorking ? 'Working' : 'Draft'} className="inline-flex size-4 shrink-0 items-center justify-center text-subtle-foreground"><ThreadStatusGlyph indicator={own.indicator} /></span>}
              {unread > 0 && <span aria-label={`${unread} unread`} className="ml-1 min-w-4 shrink-0 rounded-full bg-foreground/85 px-1 text-center text-[10px] font-medium leading-4 text-background">{unread}</span>}
            </ContactRow>
          </ThreadActionsContextMenu>{nested && <button type="button" aria-label={closed ? 'Show nested sub-sessions' : 'Hide nested sub-sessions'} aria-expanded={!closed} className="absolute top-1/2 right-[5px] flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-state-hover" onClick={() => { const kept = closedSubs.filter(id => id !== sub.id && sidebarThreads.some(t => t.id === id)), others = openSubs.filter(id => id !== sub.id); setClosedSubs(closed ? kept : [...kept, sub.id]); setOpenSubs(closed ? [...others, sub.id] : others); }}><Icon name={closed ? 'ChevronRight' : 'ChevronDown'} className="size-3.5" /></button>}</li>; })}</ul>}</Fragment>; })}</div>; })}
      {/* The session's own project group may be gone (its last contact nested elsewhere), so the top level always has this target. */}
      {(reparent.dragged?.parentThreadId || reparent.dragged?.isPinned) && <div data-reparent-key="end" data-reparent-top={byProject ? reparent.dragged.projectId ?? '' : ''} className={`mt-2 rounded-md border border-dashed border-border px-2 py-1.5 text-xs text-muted-foreground ${reparent.mark('end')}`}>{topText(reparent.dragged.isPinned)}</div>}
      {/* Inline z-index: a z-[…] class came out as auto in bb, and the sidebar covered the ghost. */}
      {reparent.dragged && reparent.pointer && createPortal(<div role="status" aria-label="Dragged session" className="pointer-events-none fixed max-w-64 rounded-md border border-border bg-background px-2 py-1.5 text-xs shadow-lift" style={ghostPlace(reparent.pointer)}>
        <span className="flex items-center gap-2 text-sm text-foreground">{ghostProvider && <ProviderIcon providerKind="agent" provider={ghostProvider} className="size-3.5 shrink-0" />}<span className="min-w-0 truncate">{reparent.dragged.title ?? 'Untitled thread'}</span></span>
        <span className={`mt-0.5 block truncate ${over?.drop && !over.drop.ok ? 'text-destructive' : 'text-muted-foreground'}`}>{dropText}</span>
      </div>, document.body)}
    </div> );
}
export function AgentHubContacts({ activeThreadId, onNavigate }: PluginThreadListProps) {
  const selected = useSelectedContact(), navigate = useBbNavigate(), model = useContacts(selected);
  useEffect(mountSidebarContacts, []);
  return <div className="flex h-full min-h-0 flex-col"><ContactsList model={model} activeThreadId={activeThreadId} selected={selected ?? activeThreadId ?? undefined} onNavigate={onNavigate} onSelect={id => { const mounted = selectContact(id); if (!mounted && window.location.pathname !== '/plugins/agent-hub/agent-hub') navigate.toPluginPanel('agent-hub', { subPath: `?thread=${encodeURIComponent(id)}` }); }} /></div>;
}
