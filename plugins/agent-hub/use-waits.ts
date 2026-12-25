import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import type { Row } from './activity';
import type { AgentHubRpcContract, QueuedRequest } from './contract';
import { waitOf, type Interaction, type Wait } from './wait';

/** A session to watch: `working` asks for its queue place and events, `pending` for its interactions. */
export type Watched = { id: string; providerId?: string; working?: boolean; pending?: boolean };
type Source = { current: { sdk: ReturnType<typeof useSdk>; rpc: ReturnType<typeof useRpc<AgentHubRpcContract>>; threads: readonly Watched[] } };
type Data = { at: number; queued: QueuedRequest[]; queuedAt?: number; events: Map<string, Row[]>; interactions: Map<string, Interaction[]> };
const READ_MS = 5000, NONE: Data = { at: 0, queued: [], events: new Map(), interactions: new Map() };

// One store for the chat list and every open chat, so they agree and share one poll.
const sources = new Set<Source>(), listeners = new Set<() => void>();
let waits: ReadonlyMap<string, Wait> = new Map(), data = NONE, started = 0, sequence = 0, applied = 0, timer: ReturnType<typeof setInterval> | undefined;

function watched() {
  const threads = new Map<string, Watched>();
  for (const source of sources) for (const t of source.current.threads) {
    const old = threads.get(t.id);
    threads.set(t.id, { ...t, working: t.working || old?.working, pending: t.pending || old?.pending });
  }
  return [...threads.values()];
}
// A wait is timed against the last read: between reads it may have ended, and must not show for the first time then.
function publish() {
  const next = new Map<string, Wait>();
  for (const t of watched()) {
    const wait = waitOf({ threadId: t.id, providerId: t.providerId, events: t.working ? data.events.get(t.id) ?? [] : [], queued: data.queued, queuedAt: data.queuedAt, interactions: t.pending ? data.interactions.get(t.id) ?? [] : [] }, data.at);
    if (wait) next.set(t.id, wait);
  }
  if (JSON.stringify([...next]) === JSON.stringify([...waits])) return;
  waits = next;
  for (const listener of listeners) listener();
}
async function read(threads: Watched[]) {
  const { sdk, rpc } = [...sources][0]!.current, mine = ++sequence;
  const none = { at: undefined, queued: [] };
  const { at: queuedAt, queued } = threads.some(t => t.working) ? await Promise.resolve().then(() => rpc.call('slotQueue', {})).catch(() => none) : none;
  const at = Date.now();
  // Events are read only where they can tell something: a queued request, or a local model that may be loading.
  const events = await Promise.all(threads.filter(t => t.working && (t.providerId === 'local-models' || queued.some(r => r.threadId === t.id))).map(async t =>
    [t.id, await Promise.resolve().then(() => sdk.threads.events.list({ threadId: t.id, order: 'desc', limit: '40', types: ['item/started', 'item/completed', 'turn/started', 'turn/completed'] })).then(rows => rows as Row[]).catch(() => [])] as const));
  const interactions = await Promise.all(threads.filter(t => t.pending).map(async t =>
    [t.id, await Promise.resolve().then(() => sdk.threads.interactions.list({ threadId: t.id })).catch(() => [])] as const));
  if (mine <= applied) return;
  applied = mine; data = { at, queued, queuedAt, events: new Map(events), interactions: new Map(interactions) };
  publish();
}
function tick() {
  const threads = watched();
  if (document.visibilityState === 'visible' && threads.some(t => t.working || t.pending) && Date.now() - started >= READ_MS) { started = Date.now(); void read(threads); }
  publish();
}
function watch(source: Source) {
  sources.add(source);
  timer ??= setInterval(tick, 1000);
  tick();
  return () => {
    sources.delete(source);
    if (sources.size) return publish();
    clearInterval(timer); timer = undefined; data = NONE; started = 0; applied = sequence;
    publish();
  };
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** The waits of the watched sessions by thread id (see waitOf). */
export function useWaits(threads: readonly Watched[]): ReadonlyMap<string, Wait> {
  const sdk = useSdk(), rpc = useRpc<AgentHubRpcContract>(), source = useRef({ sdk, rpc, threads });
  source.current = { sdk, rpc, threads };
  const any = threads.length > 0;
  useEffect(() => any ? watch(source) : undefined, [any]);
  return useSyncExternalStore(subscribe, () => waits);
}
