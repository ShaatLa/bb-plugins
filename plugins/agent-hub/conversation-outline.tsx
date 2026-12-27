import { useEffect, useRef, useState } from 'react';
import { experimental_Icon as Icon, experimental_useSidebarThreads, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import { echoLine } from './app';
import { Button } from './components/ui/button';
import type { AgentHubRpcContract } from './contract';

const FILTERS = [['all', 'All'], ['mine', 'Mine'], ['own', 'Mine, excl. answers']] as const;
const FILTER_KEY = 'answers:outline-filter';
// Read on every open, so an outline already on screen in another split picks up the latest choice.
const storedFilter = () => { try { const value = localStorage.getItem(FILTER_KEY); return FILTERS.find(([id]) => id === value)?.[0] ?? 'all'; } catch { return 'all'; } };
const seqOf = (id: string) => Number(id.replace(/^.*:/, ''));

export function ConversationOutline({ threadId, onJump }: { threadId: string; onJump: (seq: number) => void }) {
  const { threads } = experimental_useSidebarThreads();
  // One plain line per entry, as bb's outline reads; another agent's message names its sender instead of the raw header.
  const line = (preview: string) => { const from = /^\[bb message from thread:(thr_[A-Za-z0-9_-]+)\]\s*/.exec(preview), sender = from && (threads.find(t => t.id === from[1])?.title ?? 'Another thread'); const rest = (from ? preview.slice(from[0].length) : preview).replace(/^\[bb system\]\s*/, 'bb: ').replace(/^\[bb message from plugin:([\w.-]+)\]\s*/, '$1: ').replace(/@thread:(thr_[A-Za-z0-9_-]+)(?:#msg=\d+)?/g, (_, id: string) => threads.find(t => t.id === id)?.title ?? 'a thread'); return (sender ? `${sender}: ` : '') + echoLine(rest); };
  const sdk = useSdk(), rpc = useRpc<AgentHubRpcContract>(), root = useRef<HTMLDivElement>(null), [open, setOpen] = useState(false), [error, setError] = useState(''), [filter, setFilter] = useState(storedFilter);
  // The outline and the owner's messages load apart, so All does not depend on the second. `own` maps the seq of each of
  // them to whether it answers an agent's question, or holds why that could not be read.
  const [items, setItems] = useState<Awaited<ReturnType<typeof sdk.threads.conversationOutline>>['items'] | null>(null), [own, setOwn] = useState<Map<number, boolean> | string | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true; setError(''); setItems(null);
    void sdk.threads.conversationOutline({threadId,role:'user'}).then(result => { if (live) setItems(result.items); }).catch(e => { if (live) setError(String(e)); });
    const close = (event: Event) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    return () => { live = false; document.removeEventListener('pointerdown', close); };
  }, [sdk, threadId, open]);
  // The owner's messages are read only once a Mine filter shows, then serve both until the outline closes or the chat changes.
  const asked = useRef(''); if (!open) asked.current = ''; else if (filter !== 'all') asked.current = threadId;
  const needsOwn = open && asked.current === threadId;
  useEffect(() => {
    setOwn(null);
    if (!needsOwn) return;
    let live = true;
    void rpc.call('ownMessages',{threadId}).then(result => { if (live) setOwn(new Map(result.messages.map(m => [m.seq, m.answer]))); }).catch(e => { if (live) setOwn(String(e)); });
    return () => { live = false; };
  }, [rpc, threadId, needsOwn]);
  // Fixed under the button (above it when there is more room there), right-aligned to it, always inside the viewport; recomputed on resize and rotation.
  const [place, setPlace] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    const measure = () => { const r = root.current?.getBoundingClientRect(); if (!r) return; const width = Math.min(288, window.innerWidth - 16); const h = window.innerHeight, below = h - r.bottom - 12, above = r.top - 12, left = Math.min(Math.max(8, r.right - width), window.innerWidth - width - 8); setPlace(below >= 200 || below >= above ? { top: r.bottom + 4, left, width, maxHeight: Math.min(288, below) } : { bottom: h - r.top + 4, left, width, maxHeight: Math.min(288, above) }); };
    measure(); window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);
  // Newest first: bb's outline comes oldest first.
  const mine = own instanceof Map ? own : null, loaded = items !== null && (filter === 'all' || mine !== null), failure = error || (filter !== 'all' && typeof own === 'string' ? own : '');
  const shown = loaded ? [...items].reverse().filter(item => { if (filter === 'all') return true; const answer = mine!.get(seqOf(item.id)); return answer !== undefined && (filter === 'mine' || !answer); }) : [];
  const pick = (next: typeof filter) => { setFilter(next); try { localStorage.setItem(FILTER_KEY, next); } catch { /* storage unavailable */ } };
  return <div ref={root} className="relative" onKeyDown={e => { if (e.key === 'Escape' && open) setOpen(false); }}><Button size="sm" variant="ghost" aria-label="Thread table of contents" {...{ title: "Table of contents" }} aria-expanded={open} onClick={() => { if (!open) setFilter(storedFilter()); setOpen(!open); }}><Icon name="AlignLeft" aria-hidden /></Button>{open && <div role="dialog" aria-label="Thread table of contents" className="fixed z-20 flex flex-col rounded-md border border-border-seam bg-popover p-1 shadow-md" style={place ?? { visibility: 'hidden' }}>
    <div className="px-2 py-1 text-xs text-muted-foreground">Messages</div>
    <div role="group" aria-label="Filter messages" className="mx-1 mb-1.5 flex shrink-0 gap-0.5 rounded-[7px] bg-muted p-0.5">{FILTERS.map(([id, label]) => <button type="button" key={id} aria-pressed={filter === id} className="answers-hit h-6 flex-auto whitespace-nowrap rounded-[5px] px-2 text-xs text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm [&:is(.dark_*)]:aria-pressed:bg-state-active" onClick={() => pick(id)}>{label}</button>)}</div>
    {failure && <p role="alert">{failure}</p>}
    {/* Keyed by the filter, so another filter starts at the top. An entry is one line until the pointer or keyboard focus opens it in full: the native title tooltip does not show in the panel. */}
    <div key={filter} className="min-h-0 overflow-auto">{!loaded && !failure && filter !== 'all' && <p role="status" className="px-2 py-1.5 text-xs text-muted-foreground">Loading messages…</p>}{loaded && !shown.length && <p className="px-2 py-1.5 text-xs text-muted-foreground">No messages match this filter.</p>}{shown.map(item => { const seq = seqOf(item.id), text = line(item.preview) || 'Attachments'; return <button type="button" key={item.id} title={text} className="block w-full truncate rounded px-2 py-1.5 text-left text-xs hover:bg-state-hover hover:whitespace-normal hover:break-words focus-visible:whitespace-normal focus-visible:break-words" onClick={() => { if (Number.isSafeInteger(seq)) onJump(seq); setOpen(false); }}>{text}</button>; })}</div>
  </div>}</div>;
}
