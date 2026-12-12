// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { WorkLog, ThreadPlan, groupRows, summarize, type Row } from './work-log';
import { ActivityLabelContext } from './robot-loader';
import { useAgentActivity } from './activity';
import { useState } from 'react';

const work = (id: string, workKind = 'command', extra = {}): Row => ({ id, kind: 'work', workKind, threadId: 'thread', turnId: 'turn', sourceSeqStart: 1, sourceSeqEnd: 2, startedAt: 0, createdAt: 0, completedAt: 1000, status: 'completed', command: 'pwd', activityIntents: [], ...extra } as unknown as Row);
const conversation = (id: string, messageSeq: number): Row => ({ id, kind: 'conversation', role: 'assistant', messageSeq, text: id } as Row);
afterEach(() => { cleanup(); vi.useRealTimers(); });
function setup(id: string, props = {}, details = vi.fn(async () => ({ rows: [work('command')], olderCursor: null }))) {
  const subscribe = vi.fn((_args: any) => vi.fn());
  const slot = renderSlot({ component: () => <WorkLog threadId={id} turnId="turn" sourceSeqStart={1} sourceSeqEnd={20} startedAt={0} completedAt={811000} {...props} /> }, {}, { sdk: { threads: { timelineTurnSummaryDetails: details }, subscribe } } as any);
  return { slot, details, subscribe };
}
it('groups consecutive work through nested turns and omits the final answer', () => {
  const groups = groupRows([work('a'), { kind: 'turn', children: [work('b'), conversation('progress', 10), work('c'), conversation('answer', 20)] } as Row], 20);
  expect(groups.map(g => Array.isArray(g) ? g.map(r => r.id) : g.id)).toEqual([['a', 'b'], 'progress', ['c']]);
});
it('hides the messages written in a row before the answer when their text is in the answer, and no other message', () => {
  const ids = (rows: Row[], answer: string) => groupRows(rows, 30, answer).map(g => Array.isArray(g) ? g.map(r => r.id) : g.id);
  const system = (id: string, operationKind = 'reasoning') => ({ id, kind: 'system', operationKind } as unknown as Row);
  expect(ids([work('a'), conversation('part one', 10), conversation('part two', 20), conversation('part three', 30)], 'part one\n\npart two\n\npart three')).toEqual([['a']]);
  // A work row, a reasoning system row or another system row between two messages ends the run, so the earlier message stays in the log.
  for (const between of [work('b'), system('b'), system('b', 'compaction')]) expect(ids([conversation('part one', 10), between, conversation('part two', 20), conversation('part three', 30)], 'part one\n\npart two\n\npart three')).toContain('part one');
  // A message whose text is not in the answer (for example one cut by the length cap) stays in the log.
  expect(ids([conversation('part one', 10), conversation('part two', 30)], 'part two')).toEqual(['part one']);
  // Without the answer text only the answer row is hidden, as before.
  expect(groupRows([conversation('part one', 10), conversation('part two', 30)], 30).map(g => (g as { id: string }).id)).toEqual(['part one']);
});
it('summarizes bb action categories and counts failures without treating interruption as an error', () => {
  const groups = groupRows([work('a'), work('b', 'command', { status: 'error' }), work('c', 'file-read', { path: 'a' }), work('d', 'file-change', { change: { path: 'b' } }), work('e', 'web-search', { queries: ['a', 'b'], status: 'interrupted' })]);
  expect(summarize(groups[0] as any)).toEqual({ text: 'Ran 2 commands, explored 1 file, edited 1 file, researched 2 search queries', errors: 1 });
});
it('fetches only on expand and caches a finished turn across collapse and remount', async () => {
  const { slot, details, subscribe } = setup('cache');
  const toggle = slot.getByRole('button', { name: /Worked for 13m 31s/ });
  expect(details).not.toHaveBeenCalled(); expect(subscribe).not.toHaveBeenCalled();
  fireEvent.click(toggle); await slot.findByText('Ran 1 command');
  expect(details).toHaveBeenCalledExactlyOnceWith({ threadId: 'cache', turnId: 'turn', sourceSeqStart: '1', sourceSeqEnd: '20', deferContent: 'true' });
  fireEvent.click(toggle); fireEvent.click(toggle); await slot.findByText('Ran 1 command');
  expect(details).toHaveBeenCalledOnce(); slot.unmount();
  const again = setup('cache', {}, details); fireEvent.click(again.slot.getByRole('button', { name: /Worked for/ }));
  await again.slot.findByText('Ran 1 command'); expect(details).toHaveBeenCalledOnce();
});
it('ticks the live line while collapsed without fetching, in the words of the robot\'s scene', () => {
  vi.useFakeTimers(); vi.setSystemTime(72000);
  const { slot, details, subscribe } = setup('tick', { live: true });
  expect(slot.getByRole('button', { name: /Working for 1m 12s/ })).toBeTruthy();
  act(() => vi.advanceTimersByTime(1000));
  expect(slot.getByRole('button', { name: /Working for 1m 13s/ })).toBeTruthy();
  expect(details).not.toHaveBeenCalled(); expect(subscribe).not.toHaveBeenCalled(); slot.unmount();
  const said = renderSlot({ component: () => <ActivityLabelContext.Provider value="Running npm test"><WorkLog threadId="said" startedAt={0} live /></ActivityLabelContext.Provider> }, {}, { sdk: {} } as any);
  expect(said.getByRole('button', { name: /^Running npm test · 1m 13s$/ })).toBeTruthy();
});
it('uses top-level start events across turns and ignores nested events without requests on the tick', async () => {
  vi.useFakeTimers(); vi.setSystemTime(7200000);
  let events: any[] = [{ type: 'turn/started', scope: { turnId: 'a' }, createdAt: 0, data: {} }];
  const list = vi.fn(async () => events), timeline = vi.fn(async () => ({ rows: [] }));
  const Component = () => { const agent = useAgentActivity('event-clock', true, true); return <WorkLog threadId="event-clock" live activityStartedAt={agent.turnStartedAt} activityTurnId={agent.turnId} activityReady={agent.activityReady} />; };
  const slot = renderSlot({ component: Component }, {}, { sdk: { threads: { events: { list }, timeline } } } as any);
  expect(slot.getByRole('button', { name: 'Working…' })).toBeTruthy();
  await act(async () => {});
  expect(slot.getByRole('button', { name: 'Working for 2h 0m 0s' })).toBeTruthy();
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(list).toHaveBeenCalledOnce(); expect(timeline).not.toHaveBeenCalled();
  events = [
    { type: 'turn/completed', scope: { turnId: 'a' }, createdAt: 7200500, data: {} },
    { type: 'turn/completed', scope: { turnId: 'nested' }, createdAt: 7200400, data: { parentToolCallId: 'tool' } },
    { type: 'turn/completed', scope: { turnId: 'nested' }, createdAt: 7200300, data: { item: { parentToolCallId: 'tool' } } },
    { type: 'turn/started', scope: { turnId: 'nested' }, createdAt: 7200000, data: { parentToolCallId: 'tool' } },
    { type: 'turn/started', scope: { turnId: 'nested' }, createdAt: 7200000, data: { item: { parentToolCallId: 'tool' } } },
    { type: 'turn/started', scope: { turnId: 'a' }, createdAt: 0, data: {} },
  ];
  await act(async () => { vi.advanceTimersByTime(1500); });
  expect(slot.getByRole('button', { name: /Working for 2h 0m 2s/ })).toBeTruthy();
  events = [{ type: 'turn/started', scope: { turnId: 'b' }, createdAt: 7202000, data: {} }, ...events];
  await act(async () => { vi.advanceTimersByTime(2500); });
  expect(slot.getByRole('button', { name: 'Working for 3s' })).toBeTruthy();
  expect(timeline).not.toHaveBeenCalled();
});
it('uses one timeline fallback when no start event is in the window', async () => {
  vi.useFakeTimers(); vi.setSystemTime(7200000);
  const list = vi.fn(async () => []), timeline = vi.fn(async () => ({ rows: [work('live', 'command', { startedAt: 0 })] }));
  const Component = () => { const agent = useAgentActivity('fallback-clock', true, true); return <WorkLog threadId="fallback-clock" live activityStartedAt={agent.turnStartedAt} activityTurnId={agent.turnId} activityReady={agent.activityReady} />; };
  const slot = renderSlot({ component: Component }, {}, { sdk: { threads: { events: { list }, timeline } } } as any);
  await act(async () => {});
  expect(slot.getByRole('button', { name: 'Working for 2h 0m 0s' })).toBeTruthy();
  await act(async () => { vi.advanceTimersByTime(5000); });
  expect(timeline).toHaveBeenCalledOnce();
});
it.each(['completed', 'error'])('leaves the timer untimed when fallback is %s', async mode => {
  const timeline = mode === 'error' ? vi.fn().mockRejectedValue(new Error('Offline')) : vi.fn().mockResolvedValue({ rows: [{ kind: 'turn', turnId: 'old', sourceSeqStart: 1, sourceSeqEnd: 3, startedAt: 0, completedAt: 10 }] });
  const slot = renderSlot({ component: () => <WorkLog threadId={`fallback-${mode}`} live activityReady /> }, {}, { sdk: { threads: { timeline } } } as any);
  await act(async () => {});
  expect(slot.getByRole('button', { name: 'Working…' })).toBeTruthy();
  expect(timeline).toHaveBeenCalledOnce();
});
it('still loads expanded details after the timer fallback fails', async () => {
  const timeline = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ rows: [work('live')] });
  const details = vi.fn().mockResolvedValue({ rows: [work('live')], olderCursor: null });
  const slot = renderSlot({ component: () => <WorkLog threadId="fallback-expand" live activityReady /> }, {}, { sdk: { threads: { timeline, timelineTurnSummaryDetails: details }, subscribe: () => () => {} } } as any);
  await act(async () => {});
  fireEvent.click(slot.getByRole('button', { name: 'Working…' }));
  await slot.findByText('Ran 1 command');
  expect(timeline).toHaveBeenCalledTimes(2);
});
it('drops a hidden turn when the new event window contains no start and reads once per new turn', async () => {
  vi.useFakeTimers(); vi.setSystemTime(7200000);
  let visible!: (v: boolean) => void, resolve!: (value: any) => void;
  let events: any[] = [{ type: 'turn/started', scope: { turnId: 'a' }, createdAt: 0, data: {} }];
  const list = vi.fn(async () => events), timeline = vi.fn(() => new Promise<any>(done => { resolve = done; }));
  const Component = () => { const [shown, setShown] = useState(true); visible = setShown; const agent = useAgentActivity('hidden-clock', true, shown); return <WorkLog threadId="hidden-clock" live activityStartedAt={agent.turnStartedAt} activityTurnId={agent.turnId} activityReady={agent.activityReady} />; };
  const slot = renderSlot({ component: Component }, {}, { sdk: { threads: { events: { list }, timeline } } } as any);
  await act(async () => {}); expect(slot.getByRole('button', { name: 'Working for 2h 0m 0s' })).toBeTruthy();
  await act(async () => { visible(false); });
  events = Array.from({ length: 41 }, (_, i) => ({ type: 'item/completed', scope: { turnId: 'b' }, createdAt: 7200000 + i, data: {} })).slice(0, 40);
  await act(async () => { visible(true); });
  expect(slot.getByRole('button', { name: 'Working…' })).toBeTruthy();
  expect(timeline).toHaveBeenCalledOnce();
  await act(async () => resolve({ rows: [work('new', 'command', { turnId: 'b', startedAt: 7200000 })] }));
  expect(slot.getByRole('button', { name: 'Working for 0s' })).toBeTruthy();
  await act(async () => { vi.advanceTimersByTime(7500); });
  expect(timeline).toHaveBeenCalledOnce();
  events = [{ type: 'item/completed', scope: { turnId: 'c' }, data: {} }];
  await act(async () => { vi.advanceTimersByTime(2500); });
  expect(slot.getByRole('button', { name: 'Working…' })).toBeTruthy();
  expect(timeline).toHaveBeenCalledTimes(2);
  await act(async () => resolve({ rows: [work('old', 'command', { turnId: 'b', startedAt: 0 })] }));
  expect(slot.getByRole('button', { name: 'Working…' })).toBeTruthy();
  await act(async () => { vi.advanceTimersByTime(5000); });
  expect(timeline).toHaveBeenCalledTimes(2);
});
it('throttles live events, keeps previous rows, and unsubscribes on collapse', async () => {
  vi.useFakeTimers(); vi.setSystemTime(10000);
  const details = vi.fn(async () => ({ rows: [work('a')], olderCursor: null }));
  const { slot, subscribe } = setup('live', { live: true }, details);
  fireEvent.click(slot.getByRole('button', { name: /Working for/ }));
  await act(async () => {});
  const listener = subscribe.mock.calls[0]![0] as any;
  act(() => { listener.callback(); listener.callback(); vi.advanceTimersByTime(1999); });
  expect(details).toHaveBeenCalledOnce(); expect(slot.getByText('Ran 1 command')).toBeTruthy();
  await act(async () => { vi.advanceTimersByTime(1); }); expect(details).toHaveBeenCalledTimes(2);
  fireEvent.click(slot.getByRole('button', { name: /Working for/ }));
  expect(subscribe.mock.results[0]!.value).toHaveBeenCalledOnce();
});
it('loads earlier rows and preserves the final answer exclusion', async () => {
  const details = vi.fn().mockResolvedValueOnce({ rows: [work('b'), conversation('final', 20)], olderCursor: 'older' }).mockResolvedValueOnce({ rows: [conversation('progress', 5)], olderCursor: null });
  const { slot } = setup('pages', { answerSeq: 20 }, details);
  fireEvent.click(slot.getByRole('button', { name: /Worked for/ }));
  fireEvent.click(await slot.findByRole('button', { name: 'Earlier' }));
  await slot.findByText('progress'); expect(slot.queryByText('final')).toBeNull();
  expect(details.mock.calls[1]![0]).toMatchObject({ beforeCursor: 'older', sourceSeqStart: '1', sourceSeqEnd: '20', deferContent: 'true' });
});
it('discovers a live turn and uses its range for earlier pages', async () => {
  const details = vi.fn().mockResolvedValueOnce({ rows: [work('new')], olderCursor: 'cursor' }).mockResolvedValueOnce({ rows: [work('old')], olderCursor: null });
  const timeline = vi.fn(async () => ({ rows: [{ kind: 'turn', turnId: 'discovered', sourceSeqStart: 7, sourceSeqEnd: 42, startedAt: 0 }] }));
  const slot = renderSlot({ component: () => <WorkLog threadId="discovery" live /> }, {}, { sdk: { threads: { timeline, timelineTurnSummaryDetails: details }, subscribe: () => () => {} } } as any);
  expect(timeline).not.toHaveBeenCalled(); fireEvent.click(slot.getByRole('button', { name: /Working/ }));
  fireEvent.click(await slot.findByRole('button', { name: 'Earlier' })); await slot.findByText('Ran 2 commands');
  expect(details.mock.calls[1]![0]).toEqual({ threadId: 'discovery', turnId: 'discovered', sourceSeqStart: '7', sourceSeqEnd: '42', beforeCursor: 'cursor', deferContent: 'true' });
});
it('reads a running turn from its own steps: it has no turn row yet', async () => {
  const details = vi.fn().mockResolvedValue({ rows: [work('live')], olderCursor: null });
  const timeline = vi.fn(async () => ({ rows: [{ kind: 'turn', turnId: 'done-before', sourceSeqStart: 1, sourceSeqEnd: 5, startedAt: 0 }, { kind: 'conversation', turnId: 'running', sourceSeqStart: 9, sourceSeqEnd: 9, startedAt: 100 }, { kind: 'work', turnId: 'running', sourceSeqStart: 10, sourceSeqEnd: 11, startedAt: 200 }] }));
  const slot = renderSlot({ component: () => <WorkLog threadId="running-turn" live /> }, {}, { sdk: { threads: { timeline, timelineTurnSummaryDetails: details }, subscribe: () => () => {} } } as any);
  fireEvent.click(slot.getByRole('button', { name: /Working/ }));
  await waitFor(() => expect(details).toHaveBeenCalled());
  expect((timeline.mock.calls as unknown as [Record<string, unknown>][])[0]![0]).not.toHaveProperty('summaryOnly');
  expect(details.mock.calls[0]![0]).toEqual({ threadId: 'running-turn', turnId: 'running', sourceSeqStart: '9', sourceSeqEnd: String(Number.MAX_SAFE_INTEGER), deferContent: 'true' });
  expect(slot.queryByText('Turn details are not available yet')).toBeNull();
});
it('shows the skeleton only before the first response and reports errors', async () => {
  let resolve!: (value: any) => void;
  const details = vi.fn(() => new Promise<any>(done => { resolve = done; }));
  const { slot } = setup('skeleton', {}, details);
  fireEvent.click(slot.getByRole('button', { name: /Worked for/ }));
  expect(slot.getByLabelText('Loading work log').children).toHaveLength(2);
  await act(async () => resolve({ rows: [work('loaded')], olderCursor: null }));
  expect(slot.queryByLabelText('Loading work log')).toBeNull(); slot.unmount();
  const failed = setup('failure', {}, vi.fn().mockRejectedValue(new Error('Offline')));
  fireEvent.click(failed.slot.getByRole('button', { name: /Worked for/ }));
  expect((await failed.slot.findByRole('alert')).textContent).toBe('Offline');
});

it('ticks an expanded log without traversing its work rows', async () => {
  let reads = 0;
  const row = work('measured');
  Object.defineProperty(row, 'kind', { get: () => { reads++; return 'work'; } });
  const { slot } = setup('isolated-clock', { live: true }, vi.fn(async () => ({ rows: [row], olderCursor: null })));
  fireEvent.click(slot.getByRole('button', { name: /Working for/ }));
  await slot.findByText('Ran 1 command');
  vi.useFakeTimers();
  const before = reads;
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(reads).toBe(before);
});

it('fetches a work step only when opened and shows command output and errors', async () => {
  const details = vi.fn(async (args?: any) => ({rows: [work('step', 'command', {output: args?.itemId ? 'Permission denied' : '', status:'error', exitCode:1})], olderCursor:null}));
  const {slot} = setup('step-detail', {}, details);
  fireEvent.click(slot.getByRole('button', {name:/Worked for/}));
  fireEvent.click(await slot.findByRole('button', {name:/Ran 1 command/}));
  expect(details).toHaveBeenCalledTimes(1);
  fireEvent.click(slot.getByRole('button', {name:/Ran pwd/}));
  await slot.findByText(/Permission denied/);
  expect(details.mock.calls[1][0]).toMatchObject({itemId:'step', deferContent:'false'});
  expect(slot.getByText(/Exit code: 1/)).toBeTruthy();
});
it('renders completed and pending plan entries from SDK status', async () => {
  const get = vi.fn(async () => ({pendingTodos:{items:[{id:'a',text:'Read files',status:'completed'},{id:'b',text:'Implement change',status:'pending'}]}}));
  const slot = renderSlot({component:() => <ThreadPlan threadId="thr_example" />}, {}, {sdk:{status:{get},subscribe:()=>()=>{}}} as any);
  await slot.findByRole('list', {name:'Agent plan'});
  expect(slot.getByText('Read files').className).toContain('line-through');
  expect(slot.getByText('Implement change').className).not.toContain('line-through');
});
